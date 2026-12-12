'use strict';
const path = require('node:path');

const { SdkError } = require('./runtime/rpc.cjs');
const { spawnAgent } = require('./runtime/runtime.cjs');
const { agents, installAgent } = require('./runtime/providers.cjs');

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
  constructor(handle) { this._handle = handle; }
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
    return new Agent(await spawnAgent(config, callback, observe, filter, before, after));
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
  static available() { return agents(); }
  static install(agent, options = {}) { return installAgent(agent, options.offline ?? false); }
  get info() { return this._handle.get('info'); }
  lifecycle() {
    const stream = this._handle.lifecycle();
    return {
      [Symbol.asyncIterator]() { return this; },
      async next() {
        const value = await stream.nextEvent();
        return value == null ? { done: true, value: undefined } : { done: false, value };
      },
    };
  }
  get capabilities() { return this._handle.get('capabilities'); }
  get authentication() { return this._handle.get('authentication'); }
  get authMethods() { return this._handle.get('authMethods'); }
  get pendingInteractions() { return this._handle.get('pendingInteractions'); }
  get closed() { return this._handle.get('closed'); }
  get stderr() { return this._handle.stderr(); }
  async session(options) { return new Session(await this._handle.session(sessionOptions(options))); }
  async resume(id, options) {
    if (typeof id !== 'string' || !id) throw new TypeError('resume requires the native session ID');
    return new Session(await this._handle.resume(id, sessionOptions(options)));
  }
  listSessions(options = {}) { return this._handle.listSessions(options.cwd, options.cursor); }
  authenticate(methodId) { return this._handle.authenticate(methodId); }
  shutdown() { return this._handle.shutdown(); }
  async [Symbol.asyncDispose]() { await this.shutdown(); }
}

class Session {
  constructor(handle) { this._handle = handle; }
  get id() { return this._handle.id(); }
  get state() { return this._handle.get('state'); }
  get settings() { return this._handle.get('settings'); }
  get models() { return this._handle.models(); }
  get usage() { return this._handle.get('usage'); }
  get plan() { return this._handle.get('plan'); }
  get commands() { return this._handle.get('commands') ?? []; }
  get queue() { return this._handle.get('queue'); }
  get pendingInteractions() { return this._handle.get('pendingInteractions'); }
  async prompt(input, { collectTools = false } = {}) {
    const turn = await this._start(input, false, collectTools);
    let text = '';
    try {
      // Only prompt owns this turn. Consume one event batch per await.
      for (;;) {
        const batch = await turn._handle.nextEvents();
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
    const handle = await (typeof input === 'string'
      ? this._handle.start(input, queue, collectTools) : this._handle.startBlocks(input, queue, collectTools));
    return new Turn(handle);
  }
  start(input, { collectTools = false } = {}) { return this._start(input, false, collectTools); }
  enqueue(input, { collectTools = false } = {}) { return this._start(input, true, collectTools); }
  async compact() { return new Turn(await this._handle.compact()); }
  async command(name, args = '') { return new Turn(await this._handle.command(name, args)); }
  setModel(model) { return this._handle.setModel(model); }
  setMode(mode) { return this._handle.setMode(mode); }
  setThinkingEffort(effort) { return this._handle.setThinkingEffort(effort); }
  setApprovalMode(mode) { return this._handle.setApprovalMode(mode); }
  setConfig(id, value) { return this._handle.setConfig(id, value); }
  cancel() { return this._handle.cancel(); }
  cancelAll() { return this._handle.cancelAll(); }
  clearQueue() { return this._handle.clearQueue(); }
  close() { return this._handle.close(); }
  async [Symbol.asyncDispose]() { await this.close(); }
}

class Turn {
  constructor(handle) {
    this._handle = handle; this._done = false;
    this._events = []; this._index = 0; this._ended = false; this._reading = false;
  }
  get id() { return this._handle.id(); }
  get state() { return this._handle.state(); }
  get toolCalls() { return this._handle.toolCalls(); }
  get hookStats() { return this._handle.hookStats(); }
  result() { return this._handle.result(); }
  steer(text) { return this._handle.steer(text); }
  cancel() { return this._handle.cancel(); }
  async nextEvent() {
    if (this._reading) throw new SdkError('event reader is busy', 'Busy', 'Busy');
    this._reading = true;
    try {
      if (this._index === this._events.length) {
        if (this._ended) return null;
        this._events = await this._handle.nextEvents();
        this._index = 0;
        if (!this._events.length) { this._ended = true; return null; }
      }
      const item = this._events[this._index];
      this._events[this._index++] = undefined;
      if (item.type === 'finished') this._ended = true;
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
