import { Rpc, SdkError, deferred, type Json } from './rpc.cjs';

// The Codex app-server has its own request names and signals completion via notifications.
export class Codex {
  private models: Json[] = [];
  private sessions = new Map<string, Json>();
  private active = new Map<string, ReturnType<typeof deferred<Json>>>();
  private ids = new Map<string, string>();
  private cancelling = new Set<string>();
  constructor(private rpc: Rpc, private update: (sid: string, data: Json) => void) {}
  disconnect(error: SdkError) {
    for (const task of this.active.values()) task.reject(error);
  }
  private config(sessionId: string) {
    const data = this.sessions.get(sessionId)!;
    const models = new Map(this.models.map(m => [m.id, m.displayName ?? m.id]));
    if (!models.has(data.model)) models.set(data.model, data.model);
    const model = this.models.find(m => m.id === data.model);
    const options: Record<string, string[]> = {
      model: [...models.keys()], mode: ['read-only', 'workspace-write', 'agent', 'agent-full-access'],
      collaboration_mode: ['default', 'plan'],
      reasoning_effort: model?.supportedReasoningEfforts?.map((e: Json) => e.reasoningEffort) ?? [],
    };
    return { sessionId, configOptions: Object.entries(options).filter(([, items]) => items.length).map(([id, items]) =>
      ({ id, type: 'select', name: id, currentValue: data[id], options: items.map(value =>
        ({ value, name: id === 'model' ? models.get(value) : value })) })) };
  }

  async call(method: string, p: Json): Promise<Json> {
    const request = this.rpc.request.bind(this.rpc);
    let sid = p.sessionId;
    switch (method) {
      case 'initialize':
        await request(method, { clientInfo: p.clientInfo, capabilities: { experimentalApi: true } });
        await this.rpc.send({ method: 'initialized' });
        this.models = (await request('model/list', {})).data;
        return { protocolVersion: 1, agentInfo: { name: 'codex-native', version: 'app-server' }, authMethods: [],
          agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, list: {}, close: {} } },
          _meta: { steering: { supported: true } } };
      case 'session/new':
      case 'session/resume': {
        if (p.mcpServers?.length || Object.keys(p._meta ?? {}).length) throw new SdkError('per-session Codex MCP or metadata unsupported', 'Unsupported');
        const args = { cwd: p.cwd, approvalPolicy: 'on-request', sandbox: 'read-only' };
        const response = sid ? await request('thread/resume', { ...args, threadId: sid, excludeTurns: true })
          : await request('thread/start', args);
        sid = response.thread.id;
        this.sessions.set(sid, { cwd: p.cwd, model: response.model, mode: 'read-only',
          reasoning_effort: response.reasoningEffort ?? 'low', collaboration_mode: response.collaborationMode?.mode ?? 'default' });
        this.update(sid, { sessionUpdate: 'available_commands_update',
          availableCommands: [{ name: 'compact', description: 'Native Codex context compaction' }] });
        return this.config(sid);
      }
      case 'session/set_config_option': {
        const data = this.sessions.get(sid)!;
        const { configId: key, value } = p;
        const args: Json = { threadId: sid };
        if (key === 'mode') {
          if (!['read-only', 'workspace-write', 'agent', 'agent-full-access'].includes(value)) {
            throw new SdkError('unknown Codex approval mode', 'Unsupported');
          }
          const full = value === 'agent-full-access';
          args.sandboxPolicy = full ? { type: 'dangerFullAccess' } : value === 'read-only' ? { type: 'readOnly' }
            : { type: 'workspaceWrite', writableRoots: [data.cwd], networkAccess: false };
          args.approvalPolicy = full ? 'never' : 'on-request';
          args.approvalsReviewer = value === 'agent' ? 'auto_review' : 'user';
        } else if (key === 'collaboration_mode') {
          args.collaborationMode = { mode: value, settings: { model: data.model,
            reasoning_effort: data.reasoning_effort, developer_instructions: null } };
        } else if (key === 'model' || key === 'reasoning_effort') {
          args[key === 'model' ? 'model' : 'effort'] = value;
        } else throw new SdkError('unknown Codex setting', 'Unsupported');
        await request('thread/settings/update', args);
        data[key] = value;
        return this.config(sid);
      }
      case 'session/prompt': {
        const done = deferred<Json>();
        // A disconnect can reject both turn/start and its completion signal.
        void done.promise.catch(() => {});
        this.active.set(sid, done);
        try {
          const response = p.prompt[0]?.text === '/compact'
            ? await request('thread/compact/start', { threadId: sid })
            : await request('turn/start', { threadId: sid, input: p.prompt });
          if (response.turn) this.ids.set(sid, response.turn.id);
          if (this.cancelling.has(sid) && this.ids.has(sid)) await this.cancel(sid);
          return await done.promise;
        } finally {
          this.active.delete(sid); this.ids.delete(sid); this.cancelling.delete(sid);
        }
      }
      case '_session/steering':
        if (!this.ids.has(sid)) throw new SdkError('no active turn', 'NoActiveTurn');
        await request('turn/steer', { threadId: sid, expectedTurnId: this.ids.get(sid), input: p.prompt });
        return { outcome: 'injected' };
      case 'session/list': {
        const result = await request('thread/list', { cursor: p.cursor ?? null });
        return { sessions: result.data.map((t: Json) => ({ sessionId: t.id, cwd: t.cwd, title: t.name })),
          nextCursor: result.nextCursor };
      }
      case 'session/close':
        await request('thread/unsubscribe', { threadId: sid });
        this.sessions.delete(sid);
        return {};
      default: throw new SdkError(method, 'Unsupported');
    }
  }
  async cancel(sid: string) {
    const turnId = this.ids.get(sid);
    if (!turnId) { this.cancelling.add(sid); return; }
    this.cancelling.delete(sid);
    await this.rpc.request('turn/interrupt', { threadId: sid, turnId });
  }
  translate(frame: Json): Json | undefined {
    const { id, method, params: p = {} } = frame;
    const sid = p.threadId;
    if ('id' in frame) {
      if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(method)) {
        return { id, method: 'session/request_permission', params: { sessionId: sid,
          toolCall: { toolCallId: p.itemId, title: p.command || p.reason || 'Codex approval',
            status: 'pending', kind: 'execute', rawInput: p },
          options: [{ optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject', name: 'Reject once', kind: 'reject_once' }] } };
      }
      if (method === 'item/tool/requestUserInput') {
        const properties = Object.fromEntries(p.questions.map((q: Json) => [q.id, { type: 'string', title: q.header,
          description: q.question, enum: q.options?.map((o: Json) => o.label) }]));
        return { id, method: 'elicitation/create', params: { sessionId: sid, mode: 'form',
          message: 'Codex requests input', requestedSchema: { type: 'object', properties },
          _meta: { codex: { delivery: p.isBlocking === false ? 'async' : 'blocking' } } } };
      }
      return frame;
    }
    if (!sid) return;
    if (method === 'turn/started') {
      this.ids.set(sid, p.turn.id);
      if (this.cancelling.has(sid)) void this.cancel(sid).catch(err => this.active.get(sid)?.reject(err));
    } else if (method === 'turn/completed' || method === 'thread/compacted') {
      if (method === 'thread/compacted') this.update(sid, { sessionUpdate: 'compaction_update',
        compactionId: p.turnId, status: 'completed', native: p });
      const done = this.active.get(sid);
      const status = p.turn?.status;
      if (status === 'failed') done?.reject(new SdkError(p.turn.error?.message ?? 'Codex failed', 'Io'));
      else done?.resolve({ stopReason: status === 'interrupted' ? 'cancelled' : 'end_turn' });
    } else if (['item/agentMessage/delta', 'item/reasoning/textDelta', 'item/reasoning/summaryTextDelta'].includes(method)) {
      this.update(sid, { sessionUpdate: method.includes('agentMessage') ? 'agent_message_chunk' : 'agent_thought_chunk',
        messageId: p.itemId, content: { type: 'text', text: p.delta } });
    } else if (['item/started', 'item/completed'].includes(method)) {
      const { item } = p, start = method === 'item/started';
      if (['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall'].includes(item.type)) {
        this.update(sid, { sessionUpdate: start ? 'tool_call' : 'tool_call_update', toolCallId: item.id,
          kind: item.type === 'fileChange' ? 'edit' : 'execute',
          status: start ? 'in_progress' : item.status === 'failed' ? 'failed' : 'completed',
          title: item.command ?? item.tool ?? (start ? item.type : null), name: item.tool,
          ...start ? { rawInput: item.arguments ?? item } : { rawOutput: item } });
      } else if (item.type === 'contextCompaction') {
        this.update(sid, { sessionUpdate: 'compaction_update', compactionId: item.id,
          status: start ? 'in_progress' : 'completed', native: p });
      }
    } else if (method === 'turn/plan/updated') {
      this.update(sid, { sessionUpdate: 'plan', entries: p.plan.map((i: Json) => ({ content: i.step, priority: 'medium',
        status: i.status === 'inProgress' ? 'in_progress' : i.status === 'completed' ? 'completed' : 'pending' })) });
    } else if (method === 'thread/tokenUsage/updated') {
      const usage = p.tokenUsage;
      if (usage.modelContextWindow != null) this.update(sid, { sessionUpdate: 'usage_update',
        used: usage.last.totalTokens, size: usage.modelContextWindow, native: p });
    } else this.update(sid, { sessionUpdate: 'native_event', native: frame });
  }
  answer(method: string, params: Json, result: Json) {
    if (method === 'elicitation/create') {
      return { answers: Object.fromEntries(Object.keys(params.requestedSchema.properties).map(key =>
        [key, { answers: [result.content?.[key] ?? ''] }])) };
    }
    return { decision: result.outcome?.optionId === 'allow' ? 'accept' : 'decline' };
  }
}
