'use strict';
const path = require('node:path');

let native;
function binding() {
  if (!native) {
    const target = `${process.platform}-${process.arch}`;
    try {
      native = require(path.join(__dirname, 'native', target, 'acp_rs.node'));
    } catch (cause) {
      throw new Error(`Cannot load the @jack4a/acp-ts native SDK for ${target}. Install a package containing this platform's addon, or run npm run build in a source checkout.`, { cause });
    }
  }
  return native;
}

class SdkError extends Error {
  constructor(message, code, details, cause) {
    super(message, { cause });
    this.name = 'SdkError';
    this.code = code;
    this.details = details;
  }
}
function normalize(error) {
  const marker = 'ACP_RS_ERROR:';
  const index = error.message?.indexOf(marker) ?? -1;
  if (index !== -1) {
    try {
      const info = JSON.parse(error.message.slice(index + marker.length));
      const code = typeof info.native === 'string' ? info.native : Object.keys(info.native)[0];
      return new SdkError(info.message, code, info.native, error);
    } catch { /* Preserve the actual native error if its payload cannot be read. */ }
  }
  return error;
}
function call(fn) {
  try {
    const result = fn();
    return typeof result?.then === 'function' ? Promise.resolve(result).catch(error => { throw normalize(error); }) : result;
  } catch (error) { throw normalize(error); }
}
function state(raw) {
  const name = typeof raw === 'string' ? raw : Object.keys(raw)[0];
  const data = typeof raw === 'string' ? {} : raw[name];
  const result = { status: name.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase() };
  if (data.turn_id != null) result.turnId = String(data.turn_id);
  if (data.interactions != null) result.interactions = data.interactions;
  if (data.method_id != null) result.methodId = data.method_id;
  if (name === 'Failed') result.error = data;
  return result;
}
function request(raw) {
  const permission = raw.kind.Permission;
  return {
    id: String(raw.id), sessionId: raw.session_id,
    turnId: raw.turn_id == null ? null : String(raw.turn_id), blocking: raw.blocking,
    type: permission ? 'permission' : 'question', request: permission ?? raw.kind.Elicitation,
  };
}
function interaction(raw) {
  if (raw.Requested) return { type: 'requested', interaction: request(raw.Requested) };
  if (raw.Resolved) return { type: 'resolved', interaction: request(raw.Resolved.interaction), resolution: raw.Resolved.resolution };
  return { type: 'complete', data: raw.ElicitationComplete };
}
function sessionOptions(input) {
  return typeof input === 'string' ? { cwd: input } : { cwd: process.cwd(), ...input };
}

const hasObservers = Symbol('hasObservers');
class ToolHooks {
  #handlers = new Set();
  get [hasObservers]() {
    return this.#handlers.size > 0 || this.toolStarted !== ToolHooks.prototype.toolStarted ||
      this.toolFinished !== ToolHooks.prototype.toolFinished;
  }
  on(phase, handler, { name } = {}) {
    if (!['started', 'finished'].includes(phase) || typeof handler !== 'function') {
      throw new TypeError('Expected a tool phase and callable handler');
    }
    const entry = { phase, name, handler };
    this.#handlers.add(entry);
    return () => { this.#handlers.delete(entry); };
  }
  async #emit(phase, tool) {
    const entries = [...this.#handlers].filter(e =>
      e.phase === phase && (e.name === undefined || e.name === tool.name));
    const errors = [];
    for (const entry of entries) {
      try { await entry.handler(entries.length > 1 ? structuredClone(tool) : tool); }
      catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Tool observer failed');
  }
  toolStarted(tool) { return this.#emit('started', tool); }
  toolFinished(tool) { return this.#emit('finished', tool); }
}

// Each invocation runs an explicitly supplied module, never a serialized closure.
function workerHook(moduleURL, { timeoutMs = 5000, concurrency = 4 } = {}) {
  const { Worker } = require('node:worker_threads');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647 ||
      !Number.isSafeInteger(concurrency) || concurrency < 1) throw new RangeError('Invalid worker limits');
  let active = 0;
  return async tool => {
    if (active >= concurrency) throw new Error('Tool worker limit reached');
    const worker = new Worker(path.join(__dirname, 'tool-worker.cjs'), {
      workerData: { moduleURL: String(moduleURL), tool },
    });
    active++;
    let timer;
    try {
      await new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Tool worker timed out')), timeoutMs);
        worker.once('error', reject);
        worker.once('exit', () => reject(new Error('Tool worker exited before completing')));
        worker.once('message', message => message === true ? resolve() : reject(new Error('Tool worker failed')));
      });
    } finally {
      clearTimeout(timer);
      try { await worker.terminate(); } finally { active--; }
    }
  };
}

class Agent {
  constructor(handle) { this._native = handle; }
  static async spawn(options) {
    const { onInteraction, onPermission, onQuestion, hooks, ...config } = options;
    if (hooks != null) {
      if (typeof hooks !== 'object' || Array.isArray(hooks)) {
        throw new TypeError('hooks must be an object');
      }
      const names = ['toolStarted', 'toolFinished', 'beforePrompt', 'beforeTool', 'afterTool'];
      // Hook instances can carry state alongside their prototype methods.
      const plain = [null, Object.prototype].includes(Object.getPrototypeOf(hooks));
      for (const key of Object.keys(hooks)) {
        if (!names.includes(key) && (plain || typeof hooks[key] === 'function')) {
          throw new TypeError(`Unknown tool hook: ${key}`);
        }
      }
      if (!plain && !names.some(name => name in hooks)) {
        throw new TypeError('Unknown tool hook: expected beforePrompt, beforeTool, afterTool, toolStarted or toolFinished');
      }
      for (const name of names) {
        if (hooks[name] !== undefined && typeof hooks[name] !== 'function') {
          throw new TypeError(`${name} must be a function`);
        }
      }
    }
    const observeTools = hooks?.[hasObservers] ?? (hooks?.toolStarted || hooks?.toolFinished);
    const observe = observeTools ? async ({ phase, tool }) => {
      if (phase === 'started') await hooks.toolStarted?.(tool);
      if (phase === 'finished') await hooks.toolFinished?.(tool);
      return null;
    } : undefined;
    for (const handler of [onInteraction, onPermission, onQuestion]) {
      if (handler != null && typeof handler !== 'function') throw new TypeError('Interaction handlers must be functions');
    }
    const callback = onInteraction || onPermission || onQuestion ? async item => {
      if (onInteraction) return await onInteraction(item);
      if (item.type === 'permission') return onPermission ? await onPermission(item.request, item) : 'reject-once';
      return onQuestion ? await onQuestion(item.request, item) : { action: 'cancel' };
    } : undefined;
    const filter = hooks?.beforePrompt ? async blocks => (await hooks.beforePrompt(blocks)) ?? null : undefined;
    const before = hooks?.beforeTool ? async request => (await hooks.beforeTool(request)) ?? null : undefined;
    const after = hooks?.afterTool ? async request => (await hooks.afterTool(request)) ?? null : undefined;
    return new Agent(await call(() => binding().spawnAgent(config, callback, observe, filter, before, after)));
  }
  static codex(options = {}) { return Agent.spawn({ ...options, agent: 'codex' }); }
  static claude(options = {}) { return Agent.spawn({ ...options, agent: 'claude' }); }
  static opencode(options = {}) { return Agent.spawn({ ...options, agent: 'opencode' }); }
  static gemini(options = {}) { return Agent.spawn({ ...options, agent: 'gemini' }); }
  static qwen(options = {}) { return Agent.spawn({ ...options, agent: 'qwen' }); }
  static kimi(options = {}) { return Agent.spawn({ ...options, agent: 'kimi' }); }
  static copilot(options = {}) { return Agent.spawn({ ...options, agent: 'copilot' }); }
  static cursor(options = {}) { return Agent.spawn({ ...options, agent: 'cursor' }); }
  static command(executable, options = {}) { return Agent.spawn({ ...options, executable, agent: undefined }); }
  static available() { return binding().agents(); }
  static install(agent, options = {}) { return call(() => binding().installAgent(agent, options.offline ?? false)); }
  get info() { return call(() => this._native.get('info')); }
  lifecycle() {
    const stream = this._native.lifecycle();
    return {
      [Symbol.asyncIterator]() { return this; },
      async next() {
        const value = await call(() => stream.nextEvent());
        return value == null ? { done: true, value: undefined } : { done: false, value };
      },
    };
  }
  get capabilities() { return call(() => this._native.get('capabilities')); }
  get authentication() { return state(call(() => this._native.get('authentication'))); }
  get authMethods() { return call(() => this._native.get('authMethods')); }
  get pendingInteractions() { return call(() => this._native.get('pendingInteractions')).map(request); }
  get closed() { return call(() => this._native.get('closed')); }
  get stderr() { return this._native.stderr(); }
  async session(options) { return new Session(await call(() => this._native.session(sessionOptions(options)))); }
  async resume(id, options) {
    if (typeof id !== 'string' || !id) throw new TypeError('resume requires the native session ID');
    return new Session(await call(() => this._native.resume(id, sessionOptions(options))));
  }
  listSessions(options = {}) { return call(() => this._native.listSessions(options.cwd, options.cursor)); }
  authenticate(methodId) { return call(() => this._native.authenticate(methodId)); }
  shutdown() { return call(() => this._native.shutdown()); }
  async [Symbol.asyncDispose]() { await this.shutdown(); }
}

class Session {
  constructor(handle) { this._native = handle; }
  get id() { return this._native.id(); }
  get state() { return state(call(() => this._native.get('state'))); }
  get settings() {
    const s = call(() => this._native.get('settings'));
    return { model: s.model, thinkingEffort: s.thinking_effort, mode: s.mode, approvalMode: s.approval_mode };
  }
  get models() { return call(() => this._native.models()); }
  get usage() { return call(() => this._native.get('usage')); }
  get plan() { return call(() => this._native.get('plan')); }
  get commands() { return call(() => this._native.get('commands')) ?? []; }
  get queue() { return call(() => this._native.get('queue')); }
  get pendingInteractions() { return call(() => this._native.get('pendingInteractions')).map(request); }
  async prompt(input, { collectTools = false } = {}) {
    if (typeof input === 'string') return call(() => this._native.prompt(input, collectTools));
    const turn = await this._start(input, false, collectTools);
    let text = '';
    try {
      // Only prompt owns this turn. Consume one native batch per await.
      for (;;) {
        const batch = await call(() => turn._native.nextEvents());
        if (!batch.length) break;
        for (const event of batch) {
          if (event.text) text += event.text;
        }
        if (batch.at(-1).type === 'finished') break;
      }
      const result = await turn.result();
      if (result.status === 'not_started') throw new SdkError(result.reason, 'NotStarted');
      const toolCalls = collectTools ? turn.toolCalls : [];
      return { text, stopReason: result.stopReason, response: result.response, toolCalls, hookStats: turn.hookStats };
    } catch (error) {
      await turn.cancel().catch(() => {});
      throw error;
    }
  }
  async _start(input, queue, collectTools = false) {
    const handle = await call(() => typeof input === 'string'
      ? this._native.start(input, queue, collectTools) : this._native.startBlocks(input, queue, collectTools));
    return new Turn(handle);
  }
  start(input, { collectTools = false } = {}) { return this._start(input, false, collectTools); }
  enqueue(input, { collectTools = false } = {}) { return this._start(input, true, collectTools); }
  async compact() { return new Turn(await call(() => this._native.compact())); }
  async command(name, args = '') { return new Turn(await call(() => this._native.command(name, args))); }
  setModel(model) { return call(() => this._native.setModel(model)); }
  setMode(mode) { return call(() => this._native.setMode(mode)); }
  setThinkingEffort(effort) { return call(() => this._native.setThinkingEffort(effort)); }
  setApprovalMode(mode) { return call(() => this._native.setApprovalMode(mode)); }
  setConfig(id, value) { return call(() => this._native.setConfig(id, value)); }
  cancel() { return call(() => this._native.cancel()); }
  cancelAll() { return call(() => this._native.cancelAll()); }
  clearQueue() { return call(() => this._native.clearQueue()); }
  close() { return call(() => this._native.close()); }
  async [Symbol.asyncDispose]() { await this.close(); }
}

class Turn {
  constructor(handle) {
    this._native = handle; this._done = false;
    this._events = []; this._index = 0; this._ended = false; this._reading = false;
  }
  get id() { return this._native.id(); }
  get state() { return state(call(() => this._native.state())); }
  get toolCalls() { return call(() => this._native.toolCalls()); }
  get hookStats() { return call(() => this._native.hookStats()); }
  result() { return call(() => this._native.result()); }
  steer(text) { return call(() => this._native.steer(text)); }
  cancel() { return call(() => this._native.cancel()); }
  async nextEvent() {
    if (this._reading) throw new SdkError('event reader is busy', 'Busy', 'Busy');
    this._reading = true;
    try {
      if (this._index === this._events.length) {
        if (this._ended) return null;
        this._events = await call(() => this._native.nextEvents());
        this._index = 0;
        if (!this._events.length) { this._ended = true; return null; }
      }
      const item = this._events[this._index];
      this._events[this._index++] = undefined;
      if (item.type === 'finished') this._ended = true;
      if (item.interaction) item.interaction = interaction(item.interaction);
      return item;
    } finally { this._reading = false; }
  }
  [Symbol.asyncIterator]() { return this; }
  async next() {
    if (this._done) return { done: true, value: undefined };
    const value = await this.nextEvent();
    this._done = value == null;
    return this._done ? { done: true, value: undefined } : { done: false, value };
  }
  // Leaving a for-await loop early cancels this turn, never a following turn.
  async return() {
    this._done = true;
    await this.cancel();
    await this.result();
    return { done: true, value: undefined };
  }
}

module.exports = { Agent, Session, Turn, SdkError, ToolHooks, workerHook };
