const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Agent, Session, SdkError } = require('./index.cjs');
const fixture = path.resolve(__dirname, '../tests/support/agent.py');

async function agent(t, options = {}) {
  const a = await Agent.command('python3', { args: [fixture], ...options });
  t.after(() => a.shutdown());
  return a;
}
async function waitFor(turn, predicate) {
  for (;;) {
    const e = await turn.nextEvent();
    assert.ok(e, 'turn ended before expected event');
    if (predicate(e)) return e;
  }
}
async function waitForInteraction(promise) {
  await promise;
}
async function collect(turn) {
  let text = '';
  const events = [];
  for await (const e of turn) { if (e.text) text += e.text; events.push(e); }
  return { text, events, result: await turn.result() };
}

test('block prompt reads batches through finished and cancels on read failure', async () => {
  const batches = [
    [{ type: 'text', text: 'a' }, { type: 'thought', thought: 'private' }],
    [{ type: 'text', text: 'b' }, { type: 'finished' }],
  ];
  let cancelled = 0;
  const handle = {
    async nextEvents() {
      if (!batches.length) throw new Error('lagged');
      return batches.shift();
    },
    async result() { return { status: 'completed', stopReason: 'end_turn', response: {} }; },
    hookStats() { return { failed: 0, timedOut: 0, dropped: 0, skippedUpdates: 0 }; },
    async cancel() { cancelled++; },
  };
  const session = new Session({ startBlocks: async () => handle });
  const input = [{ type: 'text', text: 'hello' }];
  assert.equal((await session.prompt(input)).text, 'ab');
  assert.equal(cancelled, 0);
  await assert.rejects(session.prompt(input), /lagged/);
  assert.equal(cancelled, 1);
});

test('ESM and CommonJS expose the same SDK and reject invalid options explicitly', async () => {
  const esm = await import('./index.mjs');
  assert.equal(esm.Agent, Agent);
  assert.equal(Agent.available().length, 8);
  await assert.rejects(Agent.spawn({ agent: 'missing' }), e => e instanceof SdkError && e.code === 'InvalidConfig');
  await assert.rejects(Agent.command('python3', { unexpected: true }), e => e.code === 'InvalidConfig');
});
test('multi-turn, concurrent sessions, structured content and snapshots over stdio', async t => {
  const a = await agent(t);
  const [s, other] = await Promise.all([a.session(), a.session()]);
  assert.notEqual(s.id, other.id);
  await Promise.all([s.prompt('remember alpha'), other.prompt('remember beta')]);
  const replies = await Promise.all([s.prompt('recall'), other.prompt('recall')]);
  assert.deepEqual(replies.map(r => r.text), ['alpha', 'beta']);
  assert.equal((await s.prompt([{ type: 'text', text: 'blocks' }])).text, 'blocks');
  assert.equal(s.state.status, 'idle');
  const metadata = await collect(await s.start('metadata'));
  assert.ok(metadata.events.some(e => e.type === 'thought' && e.thought === 'Thinking'));
  assert.ok(metadata.events.some(e => e.update?.sessionUpdate === 'tool_call_update'));
  assert.equal(s.usage.used, 53);
  assert.equal(s.plan.entries[0].content, 'Inspect code');
  await other.close();
  assert.equal(other.state.status, 'closed');
});
test('batched reads preserve every event, order and EOF; overflow stays an error', async t => {
  const a = await agent(t);
  const s = await a.session();
  const turn = await s.start('burst');
  await turn.result(); // All events are queued, but fewer than the core ring capacity.
  let reads = 0;
  turn._handle = new Proxy(turn._handle, { get(target, key) {
    if (key === 'nextEvents') return () => { reads++; return target.nextEvents(); };
    const value = Reflect.get(target, key);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const { events } = await collect(turn);
  assert.deepEqual(events.filter(e => e.text != null).map(e => e.text),
    [...Array.from({ length: 120 }, (_, i) => String(i)), 'burst']);
  assert.ok(events.every((e, i) => i === 0 || e.sequence > events[i - 1].sequence));
  assert.equal(events.at(-1).type, 'finished');
  assert.equal(reads, 2, 'queued events should share batched reads, including EOF');
  assert.equal(await turn.nextEvent(), null);
  const flood = await s.start('flood');
  await flood.result();
  await assert.rejects(collect(flood), e => e.code === 'Lagged');
  assert.equal((await s.prompt('after overflow')).text, 'after overflow');
});
test('property getters request only their own session field', async t => {
  const a = await agent(t, { env: { ACP_TEST_SETTINGS: '1' } });
  const session = await a.session();
  const fields = [];
  session._handle = new Proxy(session._handle, { get(target, key) {
    if (key === 'snapshot') return () => { throw new Error('unexpected full snapshot'); };
    if (key === 'get') return field => { fields.push(field); return target.get(field); };
    const value = Reflect.get(target, key);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  assert.equal(session.state.status, 'idle');
  assert.deepEqual(fields, ['state']);
  assert.deepEqual(session.queue, []);
  assert.equal(session.usage, null);
  assert.equal(session.settings.model.current, 'one');
  assert.deepEqual(fields, ['state', 'queue', 'usage', 'settings']);
});
test('native IDs resume after a new Agent process and compact preserves memory', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-ts-resume-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const options = { env: { ACP_TEST_STORE: path.join(tmp, 'sessions.json') } };
  const a = await agent(t, options);
  const s = await a.session(tmp);
  await s.prompt('remember durable');
  const id = s.id;
  const compact = await collect(await s.compact());
  assert.equal(compact.text, 'NATIVE_COMPACT_DONE');
  assert.equal((await s.prompt('recall')).text, 'durable');
  await a.shutdown();
  const b = await agent(t, options);
  const restored = await b.resume(id, tmp);
  assert.equal(restored.id, id);
  assert.equal((await restored.prompt('recall')).text, 'durable');
  assert.ok((await b.listSessions()).sessions.some(row => row.sessionId === id));
  await assert.rejects(b.resume('missing', tmp), e => e.code === 'Rpc');
});
test('a blocked nextEvent does not block steer, FIFO or independent result()', async t => {
  const a = await agent(t);
  const s = await a.session({ queueCapacity: 2 });
  const turn = await s.start('wait');
  await waitFor(turn, e => e.update?.sessionUpdate === 'tool_call');
  const nextEvent = turn.nextEvent();
  const queued = await s.enqueue('second');
  assert.deepEqual(s.queue, [queued.id]);
  await turn.steer('steered');
  const first = await nextEvent;
  assert.ok(first);
  assert.equal((await turn.result()).status, 'completed');
  assert.equal((await collect(queued)).text, 'second');
  await turn.cancel(); // Stale handle must not cancel the next turn.
  assert.equal((await s.prompt('after')).text, 'after');
});
test('permissions and questions are async, default deny, errors and waiting are observable', async t => {
  const defaultAgent = await agent(t);
  assert.equal((await (await defaultAgent.session()).prompt('permission')).text, 'denied');
  const deny = await agent(t, { onPermission: async () => false });
  assert.equal((await (await deny.session()).prompt('permission')).text, 'denied');
  let release;
  let entered;
  const pending = new Promise(r => { entered = r; });
  const a = await agent(t, {
    onPermission: async request => {
      assert.equal(request.toolCall.toolCallId, 'permission');
      entered();
      return await new Promise(resolve => { release = resolve; });
    },
    onQuestion: () => ({ action: 'accept', content: { color: 'blue' } }),
  });
  const s = await a.session();
  const turn = await s.start('permission');
  await waitForInteraction(pending);
  assert.equal(s.state.status, 'waiting');
  assert.equal(s.pendingInteractions.length, 1);
  const collected = collect(turn);
  release(true);
  assert.equal((await collected).text, 'allowed');
  assert.equal(s.pendingInteractions.length, 0);
  assert.equal((await s.prompt('question')).text, 'answered:blue');
  const broken = await agent(t, { onPermission: () => { throw new Error('host decision failed'); } });
  const report = await collect(await (await broken.session()).start('permission'));
  assert.ok(report.events.some(e => e.interaction?.resolution?.Failed), 'callback failure must be observable');
});
test('cancel while permission is pending expires the answer, aborts FIFO and allows continuation', async t => {
  let entered;
  let release;
  const pending = new Promise(r => { entered = r; });
  const a = await agent(t, { onPermission: async () => { entered(); return new Promise(r => { release = r; }); } });
  const s = await a.session();
  const turn = await s.start('permission');
  await waitForInteraction(pending);
  const queued = await s.enqueue('must-not-run');
  const blocked = turn.nextEvent();
  await turn.cancel();
  assert.equal((await turn.result()).status, 'cancelled');
  assert.equal((await queued.result()).status, 'not_started');
  await blocked;
  assert.equal(s.pendingInteractions.length, 0);
  release('allow-once');
  assert.equal((await s.prompt('continue')).text, 'continue');
});
test('FIFO bounds, targeted queued cancellation and iterator break have explicit outcomes', async t => {
  const a = await agent(t);
  const s = await a.session({ queueCapacity: 1 });
  const turn = await s.start('wait');
  const q = await s.enqueue('queued');
  await assert.rejects(s.enqueue('overflow'), e => e.code === 'QueueFull');
  await q.cancel();
  assert.equal((await q.result()).status, 'not_started');
  for await (const event of turn) { break; }
  assert.equal((await turn.result()).status, 'cancelled');
  assert.equal((await s.prompt('after break')).text, 'after break');
});
test('settings are actual selectors; unknown models and unsupported registration fail explicitly', async t => {
  const a = await agent(t, { env: { ACP_TEST_SETTINGS: 'grouped' }, model: 'two', thinkingEffort: 'high', approvalMode: 'yolo' });
  const s = await a.session();
  assert.equal(s.models.current, 'two');
  assert.equal(s.settings.thinkingEffort.current, 'high');
  await s.setModel('one');
  await s.setMode('plan');
  await s.setApprovalMode('ask');
  assert.equal(s.models.current, 'one');
  assert.equal(s.settings.mode.current, 'plan');
  assert.equal(s.settings.approvalMode.current, 'read-only');
  await assert.rejects(s.setModel('unlisted'), e => e.code === 'UnknownModel');
  await assert.rejects(Agent.command('python3', { args: [fixture], models: [{ id: 'custom' }] }), e => e.code === 'Unsupported');
});
test('authentication lifecycle and connection loss are observable', async t => {
  const a = await agent(t, { env: { ACP_TEST_REQUIRE_AUTH: '1' } });
  await assert.rejects(a.session(), e => e.code === 'Rpc');
  assert.equal(a.authentication.status, 'required');
  await a.authenticate('agent-login');
  assert.equal(a.authentication.status, 'authenticated');
  const s = await a.session();
  await assert.rejects(s.prompt('crash'));
  assert.equal(s.state.status, 'closed');
  await assert.rejects(a.shutdown(), e => e.code === 'AgentExited');
});
test('shutdown reaps native process; retaining JS objects does not keep a closed SDK alive', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-ts-shutdown-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const pidFile = path.join(tmp, 'pid');
  const code = `const {Agent}=require(${JSON.stringify(path.resolve(__dirname, 'index.cjs'))});(async()=>{globalThis.kept=await Agent.command('python3',{args:[${JSON.stringify(fixture)}],env:{ACP_TEST_PID_FILE:${JSON.stringify(pidFile)}},onPermission:()=> false});await kept.session();await kept.shutdown();console.log(kept.closed)})().catch(e=>{console.error(e);process.exitCode=1})`;
  const run = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', timeout: 5000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), 'true');
  const pid = Number(await fs.readFile(pidFile, 'utf8'));
  assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH');
});

test('tool hook configuration errors surface before spawning', async () => {
  await assert.rejects(Agent.command('unused', { hooks: { toolStarted() {}, toolFinshed() {} } }), /Unknown tool hook: toolFinshed/);
  await assert.rejects(Agent.codex({ hooks: 'oops' }), /hooks must be an object/);
  await assert.rejects(Agent.codex({ hooks: { toolFinshed() {} } }), /Unknown tool hook: toolFinshed/);
  await assert.rejects(Agent.codex({ hooks: { toolStarted: 1 } }), /toolStarted must be a function/);
});

test('filters, subscriptions, removal and metadata-only snapshots', async t => {
  const { ToolHooks } = require('./index.cjs');
  const hooks = new ToolHooks();
  hooks.beforePrompt = async blocks => blocks[0].text === 'deny' ? null : blocks[0].text.trim();
  const seen = [];
  const remove = hooks.on('finished', tool => { seen.push(tool); }, { name: 'read_file' });
  hooks.on('finished', tool => { seen.push(tool); });
  const session = await (await agent(t, { hooks, redactTools: true })).session();
  await assert.rejects(session.enqueue('deny'), e => e.code === 'PromptRejected');
  const reply = await session.prompt(' tools ', { collectTools: true });
  assert.deepEqual(seen.map(x => x.toolCallId), ['b', 'a', 'a']);
  for (const tool of [...seen, ...reply.toolCalls]) {
    assert.deepEqual([tool.title, tool.input, tool.output, tool.content], [null, null, null, []]);
  }
  remove();
  seen.length = 0;
  await session.prompt('tools');
  assert.equal(seen.length, 2);
});

test('prompt-only filters guard steering without enabling tool delivery', async t => {
  const { ToolHooks } = require('./index.cjs');
  for (const hooks of [{}, new ToolHooks()]) {
    hooks.beforePrompt = blocks => blocks[0].text === 'deny' ? null : blocks[0].text.trim();
    const session = await (await agent(t, { hooks, hookCapacity: 1, maxToolCalls: 0 })).session();
    assert.equal((await session.prompt('tools')).hookStats.skippedUpdates, 0);
    assert.equal((await session.prompt('tools', { collectTools: true })).hookStats.skippedUpdates, 6);
    const turn = await session.start('wait');
    await waitFor(turn, e => e.update?.sessionUpdate === 'tool_call');
    await assert.rejects(turn.steer('deny'), e => e.code === 'PromptRejected');
    await turn.steer(' accepted ');
    assert.equal((await collect(turn)).text, 'accepted');
  }
});

test('limited tool history preserves terminal status', async t => {
  const session = await (await agent(t, { maxToolCalls: 1, maxToolBytes: 2 })).session();
  const reply = await session.prompt('tools', { collectTools: true });
  assert.equal(reply.toolCalls.length, 1);
  assert.equal(reply.toolCalls[0].truncated, true);
  assert.equal(reply.toolCalls[0].status, 'completed');
  assert.equal(reply.hookStats.skippedUpdates, 2);
});

test('worker module runs off the event loop and terminates on timeout', async () => {
  const { workerHook } = require('./index.cjs');
  const { pathToFileURL } = require('node:url');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tool-worker-'));
  try {
    const file = path.join(dir, 'observer.mjs');
    await fs.writeFile(file, `import { isMainThread } from 'node:worker_threads';
      export default tool => {
        if (isMainThread || tool.name !== 'read') throw new Error('unexpected worker state');
        if (tool.slow) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
      };`);
    await workerHook(pathToFileURL(file))({ name: 'read' });
    const observe = workerHook(pathToFileURL(file), { timeoutMs: 100, concurrency: 1 });
    const slow = observe({ name: 'read', slow: true });
    await assert.rejects(observe({ name: 'read' }), /limit/);
    await assert.rejects(slow, /timed out/);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('lifecycle reports usage and drains buffered events on shutdown', async t => {
  const a = await agent(t);
  const events = a.lifecycle();
  assert.equal(a.capabilities.toolEvents, null);
  assert.equal(a.capabilities.toolResults, null);
  assert.equal(a.capabilities.usage, null);
  assert.equal(a.capabilities.toolInterception, false);
  const session = await a.session();
  await session.prompt('metadata');
  for (const key of ['toolEvents', 'toolResults', 'usage']) assert.equal(a.capabilities[key], true);
  await session.close();
  await a.shutdown();
  const seen = [];
  for await (const item of events) seen.push(item);
  assert.deepEqual(seen.map(e => e.type), ['agent_ready', 'session_started', 'turn_started',
    'usage_updated', 'turn_finished', 'session_closed', 'agent_closed']);
  assert.equal(seen[3].usage.used, 53);
  assert.equal(seen[3].turnId, seen[4].turnId);
  assert.equal(seen[3].sessionId, session.id);
});

test('streaming and queued history returns independent snapshots', async t => {
  const a = await agent(t);
  const session = await a.session();
  const first = await session.start('wait', { collectTools: true });
  await waitFor(first, e => e.update?.sessionUpdate === 'tool_call');
  const queued = await session.enqueue([{ type: 'text', text: 'tools' }], { collectTools: true });
  assert.deepEqual(queued.toolCalls, []);
  await first.steer('continue');
  await first.result();
  await queued.result();
  assert.deepEqual(first.toolCalls.map(x => x.toolCallId), ['wait']);
  assert.deepEqual(queued.toolCalls.map(x => x.toolCallId), ['a', 'b']);
  queued.toolCalls[0].input.path = 'changed';
  assert.equal(queued.toolCalls[0].input.path, 'x');
  const other = await session.enqueue('tools', { collectTools: true });
  await other.result();
  assert.equal(other.toolCalls.length, 2);
  const plain = await session.start('tools');
  await plain.result();
  assert.deepEqual(plain.toolCalls, []);
});

test('tool hooks and opt-in history preserve order across string and block prompts', async t => {
  const seen = [];
  const a = await agent(t, { hooks: {
    toolStarted(tool) { seen.push(['start', tool.toolCallId]); },
    async toolFinished(tool) { seen.push(['finish', tool.toolCallId]); },
  } });
  const session = await a.session();
  for (const input of ['tools', [{ type: 'text', text: 'tools' }]]) {
    seen.length = 0;
    const reply = await session.prompt(input, { collectTools: true });
    assert.equal(reply.text, 'done');
    assert.deepEqual(seen, [['start', 'a'], ['start', 'b'], ['finish', 'b'], ['finish', 'a']]);
    assert.equal(reply.toolCalls.length, 2);
    const [first, second] = reply.toolCalls;
    assert.equal(first.name, 'read_file');
    assert.equal(first.title, 'Reading x');
    assert.deepEqual(first.content, []);
    assert.equal(first.sessionId, session.id);
    assert.deepEqual(first.input, { path: 'x' });
    assert.deepEqual(first.output, { value: 42 });
    assert.ok(Number.isInteger(first.durationMs));
    assert.equal(second.status, 'failed');
  }
  assert.deepEqual((await session.prompt('tools')).toolCalls, []);
  seen.length = 0;
  const turn = await session.start('metadata');
  await turn.result();
  assert.deepEqual(seen, [['start', 'inspect'], ['finish', 'inspect']]);
});

test('rejected hooks cannot mutate history or skip later tool events', async t => {
  const finished = [];
  const a = await agent(t, { hooks: {
    async toolStarted(tool) {
      if (tool.toolCallId === 'a') {
        tool.input.path = 'changed by callback';
        throw new Error('observer failed');
      }
    },
    toolFinished(tool) { finished.push(tool.toolCallId); },
  } });
  const session = await a.session();
  const reply = await session.prompt('tools', { collectTools: true });
  assert.equal(reply.text, 'done');
  assert.deepEqual(finished, ['b', 'a']);
  assert.deepEqual(reply.hookStats, { failed: 1, dropped: 0, timedOut: 0, skippedUpdates: 0 });
  assert.deepEqual(reply.toolCalls[0].input, { path: 'x' });
  assert.deepEqual((await session.prompt('next', { collectTools: true })).toolCalls, []);
});

test('hook limits apply to block prompts and streaming stats reset per turn', async t => {
  for (const options of [{ hookCapacity: 0 }, { hookTimeoutMs: 0 }]) {
    await assert.rejects(agent(t, options), /positive/);
  }
  const slow = () => new Promise(() => {});
  const a = await agent(t, { hookCapacity: 1, hookTimeoutMs: 40,
    hooks: { toolStarted: slow, toolFinished: slow } });
  const session = await a.session();
  const reply = await session.prompt([{ type: 'text', text: 'tools' }], { collectTools: true });
  const { timedOut, dropped } = reply.hookStats;
  assert.ok(timedOut >= 1);
  assert.equal(timedOut + dropped, 4);
  assert.equal(reply.toolCalls.length, 2);
  const turn = await session.start('next');
  await turn.result();
  assert.deepEqual(turn.hookStats, { failed: 0, dropped: 0, timedOut: 0, skippedUpdates: 0 });
});

test('identical tool IDs remain independent in overlapping sessions', async t => {
  const a = await agent(t);
  const [left, right] = await Promise.all([a.session(), a.session()]);
  const [first, second] = await Promise.all([
    left.prompt('tools', { collectTools: true }),
    right.prompt([{ type: 'text', text: 'tools' }], { collectTools: true }),
  ]);
  for (const [session, reply] of [[left, first], [right, second]]) {
    assert.deepEqual(reply.toolCalls.map(call => call.toolCallId), ['a', 'b']);
    assert.ok(reply.toolCalls.every(call => call.sessionId === session.id));
  }
});

test('cancel does not invent a finish or emit hooks for aborted queued turns', async t => {
  const seen = [];
  const a = await agent(t, { hooks: {
    toolStarted(tool) { seen.push(['start', tool.turnId, tool.toolCallId]); },
    toolFinished(tool) { seen.push(['finish', tool.turnId, tool.toolCallId]); },
  } });
  const session = await a.session();
  const active = await session.start('wait');
  await waitFor(active, event => event.update?.sessionUpdate === 'tool_call');
  const queued = await session.enqueue('tools');
  await active.cancel();
  assert.equal((await active.result()).status, 'cancelled');
  assert.equal((await queued.result()).status, 'not_started');
  assert.deepEqual(seen, [['start', active.id, 'wait']]);
  const reply = await session.prompt('metadata', { collectTools: true });
  assert.equal(reply.toolCalls[0].content[0].type, 'diff');
  assert.deepEqual(seen.at(-1), ['finish', reply.toolCalls[0].turnId, 'inspect']);
});

test('negotiated tool decisions modify execution and output independently of history', async t => {
  const hooks = new (require('./index.cjs').ToolHooks)();
  const calls = [];
  hooks.beforeTool = async request => {
    calls.push([request.turnId, request.name, request.input.text]);
    if (request.input.text === 'deny') return { action: 'deny', reason: 'blocked' };
    return { action: 'replace_input', input: { text: 'new' } };
  };
  hooks.afterTool = request => {
    calls.push([request.turnId, request.input.text, request.output]);
    return { action: 'replace_output', output: 'filtered' };
  };
  const a = await agent(t, { args: [path.join(path.dirname(fixture), 'tool_agent.py')], hooks, redactTools: true });
  assert.ok(a.capabilities.toolInterception && a.capabilities.toolOutputReplacement);
  const session = await a.session();
  assert.equal((await session.prompt('old')).text, 'filtered');
  assert.equal((await session.prompt('deny')).text, 'denied:blocked');
  assert.deepEqual(calls, [['1', 'echo', 'old'], ['1', 'new', 'echo:new'], ['2', 'echo', 'deny']]);
});

test('tool hooks refuse unsupported agents, exceptions and malformed or late decisions', async t => {
  const hooks = {
    beforeTool({ input }) {
      switch (input.text) {
        case 'error': throw new Error('private');
        case 'invalid': return { action: 'replace_input', input: [] };
        case 'missing': return;
        case 'typo': return { action: 'continue', deny: true };
        case 'slow': return new Promise(() => {});
        default: return { action: 'continue' };
      }
    },
    afterTool({ input }) {
      return input.text === 'bad-output' ? { action: 'deny' } : { action: 'continue' };
    },
  };
  await assert.rejects(agent(t, { hooks }), e => e.code === 'Unsupported');
  const a = await agent(t, { args: [path.join(path.dirname(fixture), 'tool_agent.py')], hooks, hookTimeoutMs: 150 });
  const session = await a.session();
  for (const text of ['invalid', 'error', 'missing', 'typo', 'slow', 'stale']) {
    assert.match((await session.prompt(text)).text, /^denied:Tool hook failed/);
  }
  assert.equal((await session.prompt('bad-output')).text, 'stopped');
  assert.equal((await session.prompt('next')).text, 'echo:next');
});

test('Codex app-server supports approval, settings, steering, cancellation and resume',
  { skip: process.platform === 'win32' }, async t => {
    const a = await Agent.codex({ executable: path.join(path.dirname(fixture), 'native.py'),
      offline: true, env: { NATIVE_FIXTURE: 'codex' }, onPermission: () => true });
    t.after(() => a.shutdown());
    const session = await a.session();
    assert.equal(session.models.current, 'one');
    await session.setThinkingEffort('high');
    assert.equal(session.settings.thinkingEffort.current, 'high');
    assert.equal((await session.prompt('permission')).text, 'allowed');
    const turn = await session.start('wait', { collectTools: true });
    await waitFor(turn, e => e.update?.sessionUpdate === 'tool_call');
    await turn.steer('injected');
    assert.equal((await collect(turn)).text, 'injected');
    assert.equal(turn.toolCalls[0].kind, 'execute');
    const next = await session.start('wait');
    await turn.cancel();
    await waitFor(next, e => e.update?.sessionUpdate === 'tool_call');
    await next.cancel();
    assert.equal((await next.result()).status, 'cancelled');
    await session.close();
    const restored = await a.resume(session.id);
    assert.equal((await restored.prompt('again')).text, 'again');
  });

test('setting confirmation can arrive on either side of the response', async t => {
  for (const timing of ['before', 'after']) {
    const a = await agent(t, { env: { ACP_TEST_SETTINGS: '1', ACP_TEST_CONFIG_NOTIFY: timing } });
    const session = await a.session();
    await session.setModel('two');
    assert.equal(session.models.current, 'two');
  }
});
