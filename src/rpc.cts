import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

// ACP permits additional JSON fields and arbitrary provider payloads.
export type Json = Record<string, any>;
export type Callback = (value: any) => Promise<any>;
export const LIMIT = 16 * 1024 * 1024;

export class SdkError extends Error {
  constructor(message: string, readonly code: string, readonly details: unknown = code, cause?: unknown) {
    super(message, { cause });
    this.name = 'SdkError';
  }
}

export function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

export async function deadline<T>(operation: Promise<T>, ms: number, error: Error, signal?: AbortSignal): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const stop = deferred<never>();
  const cancel = () => stop.reject(error);
  if (signal?.aborted) cancel();
  signal?.addEventListener('abort', cancel, { once: true });
  try {
    return await Promise.race([operation, stop.promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(error), Math.min(ms, 2147483647));
    })]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

export function encode(value: unknown): string {
  return JSON.stringify(value, (_, field) => {
    if (typeof field === 'number' && !Number.isFinite(field)) throw new TypeError('non-finite value');
    return field;
  });
}

export function blocks(value: unknown): Json[] {
  if (typeof value === 'string') return [{ type: 'text', text: value }];
  if (!Array.isArray(value) || value.some(b => typeof b?.type !== 'string' ||
      (b.type === 'text' && typeof b.text !== 'string'))) {
    throw new SdkError('expected a string or ACP content blocks', 'InvalidConfig');
  }
  return JSON.parse(encode(value));
}

export class Stream {
  private queue: Json[] = [];
  private missed = 0;
  private wake = deferred<void>();
  closed = false;
  emit(value: Json) {
    if (this.closed) return;
    if (this.queue.length >= 256) { this.queue.shift(); this.missed++; }
    this.queue.push(value);
    this.wake.resolve();
  }
  close() { this.closed = true; this.wake.resolve(); }
  async read(count: number) {
    while (!this.queue.length && !this.closed) {
      const pending = this.wake;
      await pending.promise;
      if (this.wake === pending) this.wake = deferred<void>();
    }
    if (this.missed) {
      const missed = this.missed; this.missed = 0;
      throw new SdkError(`missed ${missed} events`, 'Lagged', { Lagged: missed });
    }
    return structuredClone(this.queue.splice(0, count));
  }
  async nextEvent() { return (await this.read(1))[0] ?? null; }
}

export class Rpc {
  private child: ChildProcessWithoutNullStreams;
  private seq = 0;
  private requests = new Map<number, ReturnType<typeof deferred<Json>>>();
  private exited = deferred<void>();
  private buffer = '';
  private size = 0;
  private decoder = new StringDecoder('utf8');
  private stopping?: Promise<number | null>;
  closed = false;
  tail = '';
  constructor(argv: string[], env: NodeJS.ProcessEnv, readonly codex: boolean,
              private receive: (v: Json) => void, private disconnect: (e: SdkError) => void) {
    const child = this.child = spawn(argv[0], argv.slice(1), { env, detached: process.platform !== 'win32', stdio: 'pipe' });
    child.stderr.setEncoding('utf8').on('data', chunk => { this.tail = (this.tail + chunk).slice(-65536); });
    child.stdout.on('data', (chunk: Buffer) => {
      try { this.parse(chunk); }
      catch (error) { this.fail(error instanceof SdkError ? error : new SdkError('invalid agent frame', 'Json')); }
    });
    child.stdout.on('end', () => this.fail(new SdkError('agent connection closed', 'Closed')));
    const onError = (error: Error) => this.fail(new SdkError(error.message, 'Io'));
    child.on('error', onError);
    child.stdin.on('error', onError);
    child.stdout.on('error', onError);
    child.stderr.on('error', onError);
    child.once('close', () => {
      this.exited.resolve();
      this.fail(new SdkError('agent exited', 'Closed'));
    });
    child.once('exit', () => this.signal('SIGTERM'));
  }
  private parse(chunk: Buffer) {
    for (let index = 0; index < chunk.length && !this.closed;) {
      const end = chunk.indexOf(10, index);
      const part = chunk.subarray(index, end === -1 ? chunk.length : end);
      this.size += part.length;
      if (this.size > LIMIT) throw new SdkError('frame exceeds 16 MiB', 'FrameTooLarge');
      this.buffer += this.decoder.write(part);
      if (end === -1) return;
      const line = this.buffer + this.decoder.end();
      index = end + 1;
      this.size = 0; this.buffer = '';
      if (!line.trim()) continue;
      const frame = JSON.parse(line);
      if (!this.codex && frame.jsonrpc !== '2.0') throw new SdkError('expected JSON-RPC 2.0', 'Json');
      if (frame.method) { this.receive(frame); continue; }
      const task = this.requests.get(frame.id);
      if (!task) continue;
      this.requests.delete(frame.id);
      if (frame.error) task.reject(new SdkError(frame.error.message ?? 'agent RPC error', 'Rpc', { Rpc: frame.error }));
      else if (!('result' in frame) || (frame.result != null && (typeof frame.result !== 'object' || Array.isArray(frame.result)))) {
        task.reject(new SdkError('expected a JSON-RPC result object', 'Json'));
      } else task.resolve(frame.result ?? {});
    }
  }
  private fail(error: SdkError) {
    if (this.closed) return;
    this.closed = true;
    for (const task of this.requests.values()) task.reject(error);
    this.requests.clear();
    this.disconnect(error);
    void this.stop().catch(() => {});
  }
  send(frame: Json): Promise<void> {
    if (this.closed) return Promise.reject(new SdkError('agent connection closed', 'Closed'));
    const line = encode(this.codex ? frame : { jsonrpc: '2.0', ...frame });
    if (Buffer.byteLength(line) > LIMIT) return Promise.reject(new SdkError('frame exceeds 16 MiB', 'FrameTooLarge'));
    return new Promise((resolve, reject) => this.child.stdin.write(line + '\n',
      error => error ? reject(new SdkError(error.message, 'Io')) : resolve()));
  }
  request(method: string, params: Json): Promise<Json> {
    const id = ++this.seq;
    const task = deferred<Json>();
    this.requests.set(id, task);
    try {
      this.send({ id, method, params }).catch(error => { this.requests.delete(id); task.reject(error); });
    } catch (error) { this.requests.delete(id); task.reject(error); }
    return task.promise;
  }
  private signal(signal: NodeJS.Signals) {
    try {
      if (!this.child.pid) return;
      if (process.platform === 'win32') this.child.kill(signal);
      else process.kill(-this.child.pid, signal);
    } catch { /* process has already exited */ }
  }
  stop() {
    // Assign the shared promise before notifying pending requests of shutdown.
    return this.stopping ??= Promise.resolve().then(async () => {
      this.fail(new SdkError('agent connection closed', 'Closed'));
      this.child.stdin.end();
      for (const [ms, signal] of [[1000, 'SIGTERM'], [2000, 'SIGKILL']] as const) {
        try { await deadline(this.exited.promise, ms, new Error()); break; }
        catch { this.signal(signal); }
      }
      await deadline(this.exited.promise, 5000, new SdkError('shutdown timed out', 'ShutdownTimeout'));
      return this.child.exitCode;
    });
  }
}
