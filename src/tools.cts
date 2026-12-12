import { deadline, encode, type Callback, type Json } from './rpc.cjs';

export function validDecision(value: Json, before: boolean): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const count = Object.keys(value).length;
  if (value.action === 'continue') return count === 1;
  if (count !== 2) return false;
  if (!before) return value.action === 'replace_output' && value.output !== undefined;
  if (value.action === 'deny') return typeof value.reason === 'string';
  return value.action === 'replace_input' && value.input != null && typeof value.input === 'object' && !Array.isArray(value.input);
}

export class Tracker {
  stats = { dropped: 0, failed: 0, timedOut: 0, skippedUpdates: 0 };
  private records = new Map<string, Json>();
  private explicit = new Set<string>();
  private started = new Map<string, number>();
  private finished = new Set<string>();
  private remaining: number;
  private queue: Json[] = [];
  private worker?: Promise<void>;
  private end = Infinity;
  constructor(private sessionId: string, private turnId: string, private options: Json,
              private collect: boolean, private observe?: Callback) {
    this.remaining = options.maxToolBytes;
  }
  snapshot() { return this.collect ? structuredClone([...this.records.values()]) : []; }

  update(data: Json) {
    if (!this.collect && !this.observe) return;
    const key = data.toolCallId;
    if (this.finished.has(key)) return;
    let record = this.records.get(key);
    if (!record) {
      if (this.records.size >= this.options.maxToolCalls) { this.stats.skippedUpdates++; return; }
      record = { sessionId: this.sessionId, turnId: this.turnId, toolCallId: key, name: null,
        kind: null, title: null, status: null, durationMs: null, input: null, output: null, content: [], truncated: false };
      this.records.set(key, record);
    }
    if (data.name != null) this.explicit.add(key);
    for (const [source, field] of [['title','title'], ['name','name'], ['rawInput','input'],
                                    ['rawOutput','output'], ['content','content']]) {
      const value = data[source];
      if (value == null || (this.options.redactTools && field !== 'name')) continue;
      const bytes = field === 'content' && value.length === 0 ? 0 : Buffer.byteLength(encode(value));
      if (bytes <= this.remaining) { this.remaining -= bytes; record[field] = value; }
      else { record.truncated = true; record[field] = field === 'content' ? [] : null; }
    }
    if (!this.explicit.has(key)) record.name = record.title;
    record.kind = data.kind ?? record.kind;
    record.status = data.status ?? record.status;
    const terminal = ['completed', 'failed'].includes(record.status);
    const now = performance.now();
    if (!this.started.has(key) && (!terminal || data.sessionUpdate === 'tool_call')) {
      this.started.set(key, now);
      this.emit('started', record);
    }
    if (terminal) {
      this.finished.add(key);
      const start = this.started.get(key);
      record.durationMs = start == null ? null : Math.floor(now - start);
      this.emit('finished', record);
      if (!this.collect) this.records.set(key, {});
    }
  }
  private emit(phase: string, tool: Json) {
    if (!this.observe) return;
    if (this.queue.length >= this.options.hookCapacity) { this.stats.dropped++; return; }
    this.queue.push({ phase, tool: structuredClone(tool) });
    this.worker ??= Promise.resolve().then(() => this.deliver());
  }
  private async deliver() {
    while (this.queue.length) {
      const budget = Math.min(this.options.hookTimeoutMs, this.end - performance.now());
      if (budget <= 0) { this.stats.dropped += this.queue.length; this.queue = []; break; }
      const timeout = new Error('tool observer timed out');
      try { await deadline(this.observe!(this.queue.shift()), budget, timeout); }
      catch (error) {
        if (error === timeout) this.stats.timedOut++;
        else this.stats.failed++;
      }
    }
    this.worker = undefined;
  }
  async drain() {
    this.end = performance.now() + this.options.hookTimeoutMs;
    await this.worker;
  }
}
