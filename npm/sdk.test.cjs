const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Agent, SdkError } = require('./index.cjs');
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
  // Interaction callbacks intentionally use weak handles. Keep this test process
  // alive while it waits only on a JavaScript promise with no native async work.
  const keepAlive = setInterval(() => {}, 1000);
  try { await promise; } finally { clearInterval(keepAlive); }
}
async function collect(turn) {
  let text = '';
  const events = [];
  for await (const e of turn) { if (e.text) text += e.text; events.push(e); }
  return { text, events, result: await turn.result() };
}

test('ESM and CommonJS expose the same SDK and reject invalid options explicitly', async () => {
  const esm = await import('./index.mjs');
  assert.equal(esm.Agent, Agent);
  assert.equal(Agent.available().length, 8);
  await assert.rejects(Agent.spawn({ agent: 'missing' }), e => e instanceof SdkError && e.code === 'InvalidConfig');
  await assert.rejects(Agent.command('python3', { unexpected: true }), e => e.code === 'InvalidConfig');
});
test('multi-turn, concurrent sessions, structured content and snapshots use the Rust core', async t => {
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
  turn._native = new Proxy(turn._native, { get(target, key) {
    if (key === 'nextEvents') return () => { reads++; return target.nextEvents(); };
    const value = Reflect.get(target, key);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const { events } = await collect(turn);
  assert.deepEqual(events.filter(e => e.text != null).map(e => e.text),
    [...Array.from({ length: 120 }, (_, i) => String(i)), 'burst']);
  assert.ok(events.every((e, i) => i === 0 || e.sequence > events[i - 1].sequence));
  assert.equal(events.at(-1).type, 'finished');
  assert.equal(reads, 2, 'queued events should share native reads, including EOF');
  assert.equal(await turn.nextEvent(), null);
  const flood = await s.start('flood');
  await flood.result();
  await assert.rejects(collect(flood), e => e.code === 'Lagged');
  assert.equal((await s.prompt('after overflow')).text, 'after overflow');
});
test('property getters request only their own native field', async t => {
  const a = await agent(t, { env: { ACP_TEST_SETTINGS: '1' } });
  const session = await a.session();
  const fields = [];
  session._native = new Proxy(session._native, { get(target, key) {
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
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-rs-resume-'));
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
test('authentication lifecycle and connection loss are preserved across the binding', async t => {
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
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'acp-rs-shutdown-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const pidFile = path.join(tmp, 'pid');
  const code = `const {Agent}=require(${JSON.stringify(path.resolve(__dirname, 'index.cjs'))});(async()=>{globalThis.kept=await Agent.command('python3',{args:[${JSON.stringify(fixture)}],env:{ACP_TEST_PID_FILE:${JSON.stringify(pidFile)}},onPermission:()=> false});await kept.session();await kept.shutdown();console.log(kept.closed)})().catch(e=>{console.error(e);process.exitCode=1})`;
  const run = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', timeout: 5000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), 'true');
  const pid = Number(await fs.readFile(pidFile, 'utf8'));
  assert.throws(() => process.kill(pid, 0), error => error.code === 'ESRCH');
});
