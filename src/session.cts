import { deadline, deferred, SdkError, Stream, type Json } from './rpc.cjs';
import type { Connection } from './runtime.cjs';
import { modelId } from './providers.cjs';
import { Tracker } from './tools.cjs';

function choices(option: Json, groups = false) {
  return (option.options ?? []).flatMap((group: Json) => (group.options ?? [group]).map((item: Json) =>
    ({ id: item.value, name: item.name ?? item.value, description: item.description ?? null,
      ...groups ? { group: group.group ?? null } : {} })));
}

export class Session {
  private config: Json[];
  private modes: Json;
  private revision = 0;
  private changed = deferred<void>();
  private metadata: Json = { usage: null, plan: null, commands: [] };
  private counter = 0;
  private closed = false;
  private closing?: Promise<void>;
  readonly queue: Turn[] = [];
  current?: Turn;
  controls = 0;
  sequence = 0;

  constructor(readonly agent: Connection, readonly sid: string, private capacity: number, data: Json) {
    this.config = data.configOptions ?? [];
    this.modes = data.modes ?? {};
  }
  id() { return this.sid; }
  signalChange() {
    this.revision++;
    this.changed.resolve();
    this.changed = deferred<void>();
  }
  update(data: Json) {
    const { sessionUpdate: kind, ...value } = data;
    const turn = this.current;
    if (kind === 'available_commands_update') this.metadata.commands = data.availableCommands;
    else if (kind === 'config_option_update') { this.config = data.configOptions; this.signalChange(); }
    else if (kind === 'current_mode_update') { this.modes.currentModeId = data.currentModeId; this.signalChange(); }
    else if (kind === 'plan') this.metadata.plan = value;
    else if (kind === 'usage_update') {
      this.metadata.usage = value;
      turn?.notify('usage_updated', { usage: value });
    }
    if (!turn || turn.finished) return;
    if (kind === 'tool_call' || kind === 'tool_call_update') turn.tracker.update(data);
    if (kind === 'compaction_update') turn.compactions.set(data.compactionId ?? '', data.status);
    if (['agent_message_chunk', 'agent_thought_chunk'].includes(kind) && data.content?.type === 'text') {
      const key = kind === 'agent_message_chunk' ? 'text' : 'thought';
      turn.emit(key, { update: data, [key]: data.content.text });
    } else turn.emit('update', { update: data });
  }
  pending() { return [...this.agent.interactions.values()].filter(i => i.sessionId === this.sid); }
  get(field: string) {
    switch (field) {
      case 'settings': return structuredClone(this.settings());
      case 'queue': return this.queue.map(t => t.uid);
      case 'pendingInteractions': return structuredClone(this.pending());
      case 'state': {
        if (this.closed || this.agent.rpc.closed) return { status: 'closed' };
        if (this.closing) return { status: 'closing' };
        if (this.current) {
          const state = this.current.state();
          const status = ['submitted', 'finished'].includes(state.status) ? 'running' : state.status;
          return { ...state, status, turnId: this.current.uid };
        }
        const interactions = this.pending().filter(i => i.blocking).length;
        if (interactions) return { status: 'waiting', interactions };
        return { status: this.controls ? 'updating' : 'idle' };
      }
      default: return structuredClone(this.metadata[field]);
    }
  }
  private settings(): Json {
    const available = this.config.filter(o => o.type === 'select');
    const find = (ids: string[], category?: string): Json | null => {
      const opt = ids.map(id => available.find(o => o.id === id)).find(Boolean)
        ?? (category && available.find(o => o.category === category));
      return opt ? { id: opt.id, current: opt.currentValue, options: choices(opt) } : null;
    };
    let mode = find(['collaboration_mode', 'mode'], 'mode');
    if (!mode && this.modes.availableModes) {
      mode = { id: 'mode', current: this.modes.currentModeId, options: this.modes.availableModes };
    }
    let approvalMode = find(['approval_mode', 'permission_mode', 'mode']) ?? mode;
    if (approvalMode && !['approval_mode', 'permission_mode'].includes(approvalMode.id) &&
        !approvalMode.options.some((o: Json) => ['agent-full-access', 'bypassPermissions', 'workspace-write', 'acceptEdits'].includes(o.id))) {
      approvalMode = null;
    }
    return { model: find(['model'], 'model'), mode, approvalMode,
      thinkingEffort: find(['reasoning_effort', 'effort', 'thinking_effort'], 'thought_level') };
  }
  models() {
    const model = this.settings().model;
    if (!model) throw new SdkError('agent has no model selector', 'Unsupported');
    const selector = this.config.find(o => o.id === model.id)!;
    return { current: model.current, models: choices(selector, true) };
  }
  private check() {
    if (this.closed || this.agent.rpc.closed) throw new SdkError('session closed', 'Closed');
    if (this.closing || (this.controls && !this.current)) throw new SdkError('session busy', 'Busy');
  }
  setModel(value: string) { return this.configure('model', '', value); }
  setMode(value: string) { return this.configure('mode', '', value); }
  setThinkingEffort(value: string) { return this.configure('thinkingEffort', '', value); }
  setApprovalMode(value: string) { return this.configure('approvalMode', '', value); }
  setConfig(key: string, value: string) { return this.configure('config', key, value); }
  private async configure(kind: string, key: string, value: string): Promise<Json> {
    this.check();
    if (this.current || this.controls) throw new SdkError('session busy', 'Busy');
    if (kind !== 'config') {
      const settings = this.settings();
      const aliases: Record<string, string[]> = { ask: ['read-only', 'default'], auto: ['agent'],
        yolo: ['agent-full-access', 'bypassPermissions'], 'accept-edits': ['acceptEdits', 'workspace-write'] };
      if (kind === 'mode' && Object.hasOwn(aliases, value)) kind = 'approvalMode';
      const setting = settings[kind];
      if (!setting) throw new SdkError('no ' + kind + ' selector', 'Unsupported');
      const ids = setting.options.map((o: Json) => o.id);
      if (kind === 'model') value = modelId(this.agent.config, value);
      if (kind === 'approvalMode' && Object.hasOwn(aliases, value)) value = aliases[value].find(v => ids.includes(v)) ?? value;
      if (kind === 'mode' && !ids.includes(value)) {
        if (value === 'build' && ids.includes('default')) {
          value = setting.id === settings.approvalMode?.id && setting.current !== 'plan' ? setting.current : 'default';
        } else if (settings.approvalMode) return this.setApprovalMode(value);
      }
      if (!ids.includes(value)) throw new SdkError('unknown ' + kind + ': ' + value, kind === 'model' ? 'UnknownModel' : 'Unsupported');
      key = setting.id;
    }
    const revision = this.revision;
    this.controls++;
    const legacy = key === 'mode' && this.modes.availableModes && !this.config.some(o => o.id === key);
    const matches = () => legacy ? this.modes.currentModeId === value
      : this.config.some(o => o.id === key && o.currentValue === value);
    try {
      const result = legacy
        ? await this.agent.call('session/set_mode', { sessionId: this.sid, modeId: value })
        : await this.agent.call('session/set_config_option', { sessionId: this.sid, configId: key, value });
      // A notification may precede a stale response or arrive after it.
      if (revision === this.revision || !matches()) {
        this.config = result.configOptions ?? this.config;
        this.modes = result.modes ?? this.modes;
      }
      if (kind !== 'config') {
        const until = performance.now() + 5000;
        while (!matches()) {
          if (this.agent.rpc.closed) throw new SdkError('agent disconnected', 'Closed');
          await deadline(this.changed.promise, until - performance.now(),
            new SdkError('agent did not confirm setting', 'Unsupported'));
        }
        if (!legacy) result.configOptions = this.config;
      }
      return structuredClone(result);
    } finally { this.controls--; }
  }
  startBlocks(input: Json[], queue: boolean, collect: boolean) { return this.start(input, queue, collect); }
  async start(input: string | Json[], queue: boolean, collect: boolean, compact = false) {
    const prompt = await this.agent.filter(input);
    this.check();
    if (this.current && !queue) throw new SdkError('session busy', 'Busy');
    if (this.current && this.queue.length >= this.capacity) throw new SdkError('input queue full', 'QueueFull');
    const turn = new Turn(this, String(++this.counter), prompt, collect, compact);
    if (this.current) {
      this.queue.push(turn);
      turn.emit('queued');
      turn.notify('turn_queued');
    } else turn.launch();
    return turn;
  }
  async command(name: string, args: string) {
    if (!this.metadata.commands.some((c: Json) => c.name === name)) throw new SdkError('unknown command', 'Unsupported');
    return this.start('/' + name + (args ? ' ' + args : ''), false, false, name === 'compact');
  }
  compact() { return this.command('compact', ''); }
  async clearQueue() { for (const turn of this.queue.splice(0)) turn.skip(); }
  async cancel() { await this.current?.cancel(); }
  async cancelAll() { void this.clearQueue(); await this.cancel(); }
  advance() {
    if (!this.current?.done || this.controls) return;
    const turn = this.current;
    this.current = undefined;
    if (turn.cancelled || turn.error || this.closing || this.agent.rpc.closed) void this.clearQueue();
    else this.queue.shift()?.launch();
  }
  async close() {
    if (this.closed) return;
    if (!this.agent.caps.close) throw new SdkError('session close unsupported', 'Unsupported');
    if (this.controls) throw new SdkError('session busy', 'Busy');
    return this.closing ??= this.detach().finally(() => { this.closing = undefined; });
  }
  private async detach() {
    void this.clearQueue();
    const turn = this.current;
    if (turn) { await turn.cancel(); await turn.completed.promise; }
    for (const [id, item] of this.agent.interactions) {
      if (item.sessionId === this.sid) this.agent.expire(id, 'Cancelled');
    }
    await this.agent.call('session/close', { sessionId: this.sid });
    this.closed = true;
    this.agent.sessions.delete(this.sid);
    this.agent.notify('session_closed', { sessionId: this.sid });
  }
}

export class Turn {
  readonly tracker: Tracker;
  readonly compactions = new Map<string, string>();
  readonly completed = deferred<void>();
  private agent: Connection;
  private stream = new Stream();
  private outcome: Json = {};
  error?: SdkError;
  cancelled = false;
  finished = false;
  done = false;
  constructor(private session: Session, readonly uid: string, private prompt: Json[], collect: boolean,
              private compact: boolean) {
    this.agent = session.agent;
    this.tracker = new Tracker(session.sid, uid, this.agent.config, collect, this.agent.observe);
  }
  id() { return this.uid; }
  nextEvents() { return this.stream.read(64); }
  hookStats() { return { ...this.tracker.stats }; }
  toolCalls() { return this.tracker.snapshot(); }
  emit(type: string, data: Json = {}) {
    if (!this.stream.closed) this.stream.emit({ type, sequence: ++this.session.sequence,
      sessionId: this.session.sid, turnId: this.uid, ...data });
  }
  notify(type: string, data: Json = {}) {
    this.agent.notify(type, { sessionId: this.session.sid, turnId: this.uid, ...data });
  }
  launch() {
    this.session.current = this;
    this.emit('submitted');
    this.notify('turn_started');
    void this.run();
  }
  private async run() {
    const params: Json = { sessionId: this.session.sid, prompt: this.prompt };
    this.prompt = [];
    if (this.agent.controls) params._meta = { toolTurnId: this.uid };
    try {
      const response = await this.agent.call('session/prompt', params);
      const { stopReason } = response;
      if (typeof stopReason !== 'string') throw new SdkError('missing stop reason', 'Json');
      this.cancelled ||= stopReason === 'cancelled';
      this.outcome = { status: stopReason === 'cancelled' ? 'cancelled' : 'completed', stopReason, response };
    } catch (error) {
      this.error = error instanceof SdkError ? error : new SdkError(String(error), 'Io');
    }
    this.finished = true;
    this.agent.expireTurn(this, this.cancelled);
    await this.tracker.drain();
    if (this.error) {
      this.notify('turn_error', { error: this.error.details });
      this.emit('finished', { error: { message: this.error.message, native: this.error.details } });
    } else {
      this.notify('turn_finished', { stopReason: this.outcome.stopReason });
      this.emit('finished', { outcome: this.outcome });
    }
    this.stream.close();
    this.done = true;
    this.session.advance();
    this.completed.resolve();
  }
  skip() {
    this.finished = this.done = true;
    this.outcome = { status: 'not_started', reason: 'cancelled before submission' };
    this.notify('turn_skipped', { reason: this.outcome.reason });
    this.emit('finished', { outcome: this.outcome });
    this.stream.close();
    this.completed.resolve();
  }
  async cancel() {
    if (this.finished || this.cancelled) return;
    const index = this.session.queue.indexOf(this);
    if (index !== -1) {
      this.session.queue.splice(index, 1);
      this.skip();
    } else if (this.session.current === this) {
      this.cancelled = true;
      this.agent.expireTurn(this, true);
      if (this.agent.codex) await this.agent.codex.cancel(this.session.sid);
      else await this.agent.rpc.send({ method: 'session/cancel', params: { sessionId: this.session.sid } });
    }
  }
  async steer(text: string) {
    if (!this.agent.caps.steer) throw new SdkError('steering unsupported', 'Unsupported');
    const prompt = await this.agent.filter(text);
    if (this.session.current !== this || this.finished || this.cancelled) throw new SdkError('no active turn', 'NoActiveTurn');
    this.session.controls++;
    try {
      const data = await this.agent.call('_session/steering', { sessionId: this.session.sid, prompt,
        _meta: { steering: { idleBehavior: 'promptRequired' } } });
      if (data.outcome === 'promptRequired') throw new SdkError('no active turn', 'NoActiveTurn');
      if (data.outcome !== 'injected') throw new SdkError('steer rejected', 'Rpc', { Rpc: data });
      this.emit('steer', { data });
      return data;
    } finally { this.session.controls--; this.session.advance(); }
  }
  state() {
    if (this.finished) return { status: 'finished' };
    if (this.agent.rpc.closed) return { status: 'disconnected' };
    if (this.session.current !== this) return { status: 'queued' };
    if (this.cancelled) return { status: 'cancelling' };
    const interactions = this.session.pending().filter(i => i.turnId === this.uid && i.blocking).length;
    if (interactions) return { status: 'waiting', interactions, turnId: this.uid };
    if (this.compact || [...this.compactions.values()].includes('in_progress')) return { status: 'compacting' };
    return { status: 'submitted' };
  }
  async result() {
    await this.completed.promise;
    if (this.error) throw this.error;
    return structuredClone(this.outcome);
  }
}
