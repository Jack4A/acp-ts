import { resolve } from 'node:path';
import { blocks, deadline, encode, LIMIT, Rpc, SdkError, Stream, type Callback, type Json } from './rpc.cjs';
import { Launch } from './providers.cjs';
import { Session, type Turn } from './session.cjs';
import { Codex } from './codex.cjs';
import { validDecision } from './tools.cjs';

const limits = { hookTimeoutMs: 5000, hookCapacity: 256, maxToolCalls: 1024, maxToolBytes: 4194304 };
const fields = new Set([...Object.keys(limits), 'redactTools', 'agent', 'executable', 'args', 'env', 'offline',
  'model', 'models', 'provider', 'thinkingEffort', 'mode', 'approvalMode', 'allowUrlElicitation']);

export async function spawnAgent(options: Json, callback?: Callback, observe?: Callback,
                                 prompt?: Callback, before?: Callback, after?: Callback) {
  for (const [key, value] of Object.entries(options)) {
    if (!fields.has(key)) throw new SdkError('unknown option: ' + key, 'InvalidConfig');
    if (value === undefined) delete options[key];
  }
  const config: Json = { ...limits, ...options };
  for (const key of Object.keys(limits)) {
    if (!Number.isSafeInteger(config[key]) || config[key] > 0xffffffff || config[key] < (key.startsWith('max') ? 0 : 1)) {
      throw new SdkError(key + ' must be a positive integer or zero for history limits', 'InvalidConfig');
    }
  }
  for (const key of ['offline', 'allowUrlElicitation', 'redactTools']) {
    if (key in config && typeof config[key] !== 'boolean') throw new SdkError('expected boolean ' + key, 'InvalidConfig');
  }
  if (config.allowUrlElicitation && !callback) throw new SdkError('URL elicitation requires a handler', 'Unsupported');
  if (config.args && (!Array.isArray(config.args) || config.args.some((a: unknown) => typeof a !== 'string'))) {
    throw new SdkError('expected command arguments', 'InvalidConfig');
  }
  const agent = new Connection(config, callback, observe, prompt, before, after);
  return await agent.start();
}

type HostRequest = { turn?: Turn; abort: AbortController; decision: boolean };
export class Connection {
  private launch: Launch;
  private info: Json = {};
  private auth: Json = { status: 'unverified' };
  private live = new Set<WeakRef<Stream>>();
  private closing?: Promise<void>;
  private early: [string, Json][] = [];
  private decisions: Map<string, Callback | undefined>;
  private requests = new Map<string | number, HostRequest>();
  private hostId = 0;
  readonly sessions = new Map<string, Session>();
  readonly interactions = new Map<string | number, Json>();
  readonly caps: Json = { toolEvents: null, toolResults: null, usage: null };
  readonly controls: boolean;
  rpc!: Rpc;
  codex?: Codex;

  constructor(readonly config: Json, private callback?: Callback, readonly observe?: Callback,
              private prompt?: Callback, before?: Callback, after?: Callback) {
    this.launch = new Launch(config);
    this.controls = Boolean(before || after);
    this.decisions = new Map([['_session/before_tool', before], ['_session/after_tool', after]]);
  }
  async start() {
    try {
      await this.launch.prepare(this.controls);
      const native = this.config.agent === 'codex';
      this.rpc = new Rpc(this.launch.argv, this.launch.env, native, frame => this.receive(frame), e => this.disconnect(e));
      if (native) this.codex = new Codex(this.rpc, (id, data) => this.update(id, data));
      const clientCapabilities: Json = { session: { compaction: {}, notices: {} } };
      if (this.callback) {
        clientCapabilities.elicitation = { form: {} };
        if (this.config.allowUrlElicitation) clientCapabilities.elicitation.url = {};
      }
      const params: Json = { protocolVersion: 1, clientInfo: { name: 'acp-ts', version: '0.1.0' }, clientCapabilities };
      if (this.controls) params._meta = { toolHooks: { version: 1, timeoutMs: this.config.hookTimeoutMs,
        before: !!this.decisions.get('_session/before_tool'), after: !!this.decisions.get('_session/after_tool') } };
      this.info = await deadline(this.call('initialize', params), 60000,
        new SdkError('agent initialization exceeded 60 seconds', 'InitializeTimeout'));
      if (this.info.protocolVersion !== 1) throw new SdkError('unsupported ACP version', 'Unsupported');
      const meta = this.info._meta, hooks = meta?.toolHooks;
      for (const [phase, field] of [['before', 'toolInterception'], ['after', 'toolOutputReplacement']]) {
        this.caps[field] = hooks?.version === 1 && hooks[phase] === true;
        if (this.decisions.get('_session/' + phase + '_tool') && !this.caps[field]) {
          throw new SdkError(phase + 'Tool requires toolHooks v1', 'Unsupported');
        }
      }
      const agent = this.info.agentCapabilities;
      const history = agent?.loadSession === true, features = agent?.sessionCapabilities;
      Object.assign(this.caps, { history, resume: history || features?.resume != null,
        list: features?.list != null, close: features?.close != null, steer: meta?.steering?.supported === true });
      return this;
    } catch (error) {
      if (this.rpc) await this.rpc.stop().catch(() => {});
      await this.launch.cleanup();
      throw error;
    }
  }
  async call(method: string, params: Json): Promise<Json> {
    try { return await (this.codex ? this.codex.call(method, params) : this.rpc.request(method, params)); }
    catch (error) {
      if (error instanceof SdkError && (error.details as Json)?.Rpc?.code === -32000 && this.auth.status === 'unverified') {
        this.auth = { status: 'required' };
      }
      throw error;
    }
  }
  lifecycle() {
    const stream = new Stream();
    stream.emit({ type: this.rpc.closed ? 'agent_closed' : 'agent_ready' });
    if (this.rpc.closed) stream.close();
    else this.live.add(new WeakRef(stream));
    return stream;
  }
  notify(type: string, data: Json = {}) {
    for (const ref of this.live) {
      const stream = ref.deref();
      if (!stream) { this.live.delete(ref); continue; }
      stream.emit({ type, ...data });
      if (type === 'agent_closed') stream.close();
    }
  }
  private disconnect(error: SdkError) {
    this.auth = { status: 'closed' };
    this.codex?.disconnect(error);
    for (const session of this.sessions.values()) session.signalChange();
    for (const key of this.requests.keys()) this.expire(key, 'Disconnected');
    this.notify('agent_closed');
    void this.launch.cleanup().catch(() => {});
  }
  shutdown() {
    if (this.closing) return this.closing.catch(() => {});
    return this.closing = this.stop();
  }
  private async stop() {
    const unexpected = this.rpc.closed;
    if (!unexpected && this.config.agent === 'claude') {
      await deadline(this.call('_agent/close', {}), 5000, new Error()).catch(() => {});
    }
    const code = await this.rpc.stop();
    await this.launch.cleanup();
    if (unexpected && code) throw new SdkError('agent exited with ' + code, 'AgentExited');
  }
  get(field: string) {
    switch (field) {
      case 'closed': return this.rpc.closed;
      case 'info': return structuredClone(this.info);
      case 'capabilities': return structuredClone(this.caps);
      case 'authentication': return structuredClone(this.auth);
      case 'authMethods': return structuredClone(this.info.authMethods ?? []);
      case 'pendingInteractions': return structuredClone([...this.interactions.values()]);
    }
  }
  stderr() { return this.rpc.tail; }
  async authenticate(methodId: string) {
    if (!this.info.authMethods?.some((m: Json) => m.id === methodId)) throw new SdkError('unknown auth method', 'Unsupported');
    if (this.auth.status === 'authenticating') throw new SdkError('already authenticating', 'Busy');
    this.auth = { status: 'authenticating', methodId };
    try {
      const response = await this.call('authenticate', { methodId });
      this.auth = { status: 'authenticated' };
      return response;
    } catch (error) {
      if (!this.rpc.closed) this.auth = { status: 'failed', methodId, error: String(error) };
      throw error;
    }
  }
  async listSessions(cwd?: string, cursor?: string) {
    if (!this.caps.list) throw new SdkError('session/list', 'Unsupported');
    return this.call('session/list', { cwd: cwd == null ? undefined : resolve(cwd), cursor });
  }
  resume(id: string, options: Json) { return this.session(options, id); }
  async session(options: Json, id?: string) {
    const resumed = id != null;
    if (resumed && !this.caps.resume) throw new SdkError('resume', 'Unsupported');
    if (id && this.sessions.has(id)) throw new SdkError('session already attached', 'Busy');
    const capacity = options.queueCapacity ?? 32;
    if (!Number.isSafeInteger(capacity) || capacity < 0) throw new SdkError('invalid queue capacity', 'InvalidConfig');
    const method = !resumed ? 'session/new' : this.info.agentCapabilities.sessionCapabilities?.resume != null
      ? 'session/resume' : 'session/load';
    const data = await this.call(method, { cwd: resolve(options.cwd ?? '.'), sessionId: id,
      mcpServers: options.mcpServers ?? [], _meta: options.meta });
    const sid = id ?? data.sessionId;
    if (typeof sid !== 'string' || !sid) throw new SdkError('missing session ID', 'Json');
    if (this.sessions.has(sid)) throw new SdkError('session already attached', 'Busy');
    const session = new Session(this, sid, capacity, data);
    this.sessions.set(sid, session);
    for (const [key, update] of this.early) if (key === sid) session.update(update);
    this.early = this.early.filter(([key]) => key !== sid);
    const defaults = resumed ? {} : this.config;
    try {
      const model = options.model ?? defaults.model;
      if (model) await session.setModel(model);
      if (defaults.thinkingEffort) await session.setThinkingEffort(defaults.thinkingEffort);
      if (defaults.approvalMode && defaults.agent !== 'opencode') await session.setApprovalMode(defaults.approvalMode);
      if (defaults.mode) await session.setMode(defaults.mode);
    } catch (error) {
      await session.close().catch(() => this.sessions.delete(sid));
      throw error;
    }
    this.notify('session_started', { sessionId: sid, resumed });
    return session;
  }
  async filter(value: unknown) {
    if (this.rpc.closed) throw new SdkError('agent is closed', 'Closed');
    const input = blocks(value);
    if (!this.prompt) return input;
    try { return blocks(await deadline(this.prompt(input), this.config.hookTimeoutMs, new Error())); }
    catch (error) { throw new SdkError('prompt rejected by beforePrompt', 'PromptRejected', undefined, error); }
  }
  private update(sid: string, update: Json) {
    const kind = update.sessionUpdate;
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      this.caps.toolEvents = true;
      if (update.rawOutput != null || update.content?.length) this.caps.toolResults = true;
    }
    if (kind === 'usage_update') this.caps.usage = true;
    const session = this.sessions.get(sid);
    if (session) session.update(update);
    else {
      if (this.early.length >= 256) this.early.shift();
      this.early.push([sid, update]);
    }
  }
  private receive(frame: Json) {
    const message = this.codex ? this.codex.translate(frame) : frame;
    if (!message) return;
    const { id, method, params = {} } = message;
    if (method === 'session/update') this.update(params.sessionId, params.update);
    else if (method === '$/cancel_request') this.expire(params.requestId, 'Cancelled');
    else if (method === 'elicitation/complete') {
      for (const session of this.sessions.values()) {
        session.current?.emit('interaction', { interaction: { type: 'complete', data: params } });
      }
    } else if ('id' in message) this.host(id, method, params);
  }
  private host(id: string | number, method: string, params: Json) {
    const sessionId = params.sessionId ?? null;
    const turn = this.sessions.get(sessionId)?.current;
    const decision = this.decisions.has(method);
    if (this.requests.has(id) || (decision && [...this.requests.values()].filter(v => v.decision).length >= this.config.hookCapacity)) {
      void this.rpc.send({ id, error: { code: -32603, message: 'busy' } }).catch(() => {});
      return;
    }
    const request = { turn, decision, abort: new AbortController() };
    this.requests.set(id, request);
    const permission = method === 'session/request_permission';
    if (permission || method === 'elicitation/create') {
      const item = { id: String(++this.hostId), sessionId, turnId: turn?.uid ?? null,
        blocking: permission || params._meta?.codex?.delivery !== 'async',
        type: permission ? 'permission' : 'question', request: params };
      this.interactions.set(id, item);
      turn?.emit('interaction', { interaction: { type: 'requested', interaction: item } });
    }
    void this.respond(id, method, params, request).catch(() => {});
  }
  expire(id: string | number, resolution: unknown) {
    const request = this.requests.get(id);
    if (!request) return;
    this.requests.delete(id);
    request.abort.abort();
    const item = this.interactions.get(id);
    this.interactions.delete(id);
    if (item) request.turn?.emit('interaction', { interaction: { type: 'resolved', interaction: item, resolution } });
  }
  expireTurn(turn: Turn, cancelled: boolean) {
    for (const [id, owner] of this.requests) {
      if (owner.turn === turn && (owner.decision || cancelled || this.interactions.get(id)?.blocking)) {
        this.expire(id, cancelled ? 'Cancelled' : 'Expired');
      }
    }
  }
  private async respond(id: string | number, method: string, params: Json, request: HostRequest) {
    const { turn, abort } = request;
    let reply: Json, resolution: unknown = 'Answered';
    try {
      let result: Json;
      if (request.decision) {
        const hook = this.decisions.get(method), before = method === '_session/before_tool';
        if (!hook || !turn || turn.cancelled || turn.finished || params.turnId !== turn.uid ||
            !params.input || typeof params.input !== 'object' || Array.isArray(params.input) ||
            !params.name || !params.toolCallId || (!before && !('output' in params))) throw new Error();
        result = await deadline(hook(before ? { ...params, output: null } : params),
          this.config.hookTimeoutMs, new Error(), abort.signal);
        if (!validDecision(result, before) || turn.cancelled || turn.finished) throw new Error();
      } else {
        const item = this.interactions.get(id);
        if (!item) throw new SdkError('unknown request', 'Unsupported');
        if (params.mode === 'url' && !this.config.allowUrlElicitation) throw new Error();
        const answer = this.callback ? await this.callback(structuredClone(item)) : { action: 'cancel' };
        if (item.type === 'permission') {
          const kind = answer === true || answer === 'allow-once' ? 'allow_once' : 'reject_once';
          const option = params.options.find((o: Json) =>
            answer?.optionId != null ? o.optionId === answer.optionId : o.kind === kind);
          result = { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } };
        } else if (['accept', 'decline', 'cancel'].includes(answer?.action)) result = answer;
        else throw new Error();
      }
      if (this.codex) result = this.codex.answer(method, params, result);
      reply = { id, result };
      if (Buffer.byteLength(encode(reply)) > LIMIT - 64) throw new Error();
    } catch (error) {
      resolution = { Failed: 'host callback failed' };
      if (method === '_session/before_tool') {
        reply = { id, result: { action: 'deny', reason: 'Tool hook failed or was cancelled' } };
      } else if (this.codex) reply = { id, result: this.codex.answer(method, params, {}) };
      else reply = { id, error: { code: error instanceof SdkError ? -32601 : -32603, message: 'host request failed' } };
    }
    if (this.requests.get(id) === request) {
      this.expire(id, resolution);
      await this.rpc.send(reply);
    }
  }
}
