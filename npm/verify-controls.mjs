// Explicit real-agent controls acceptance. Uses tools only in a disposable workspace.
import { Agent } from './index.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
const kind = process.argv[2] ?? 'opencode';
const options = JSON.parse(process.env.ACP_NODE_OPTIONS ?? '{}');
const root = path.resolve('test-results/node-sdk/real');
await fs.mkdir(root, { recursive: true });
const cwd = await fs.mkdtemp(path.join(root, `${kind}-controls-`));
const file = path.join(root, `${kind}-controls.json`);
const report = { agent: kind, status: 'running', startedAt: new Date().toISOString(), cases: {} };
const save = () => fs.writeFile(file, JSON.stringify(report, null, 2) + '\n');
await save();
const exists = p => fs.access(p).then(() => true, () => false);
async function timeout(promise, ms, message) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); })]); }
  finally { clearTimeout(timer); }
}
async function collect(turn) {
  let text = '';
  for await (const e of turn) if (e.text) text += e.text;
  return { text, result: await turn.result() };
}
let phase = 'allow';
let notify;
let release;
let permissions = 0;
let agent;
try {
  agent = await Agent.spawn({
    agent: kind, offline: true, ...options, approvalMode: 'ask',
    onPermission: async () => {
      permissions++;
      if (phase === 'hold') return new Promise(resolve => { release = resolve; notify(); });
      return true;
    },
  });
  const session = await agent.session(cwd);
  const marker = path.join(cwd, 'started.txt');
  const first = await session.start(`Use the shell tool exactly once to execute: printf STARTED > '${marker}'; sleep 4. After it finishes reply FIRST_DONE. Do not use other tools.`);
  await timeout((async () => { while (!await exists(marker)) { if (['finished', 'disconnected'].includes(first.state.status)) throw new Error('tool ended before marker'); await new Promise(r => setTimeout(r, 50)); } })(), 60000, 'missing live tool marker');
  const queued = await session.enqueue('Reply exactly QUEUE_DONE. Do not use tools.');
  assert.equal(queued.state.status, 'queued');
  const one = await timeout(collect(first), 60000, 'first turn did not complete');
  const two = await timeout(collect(queued), 60000, 'FIFO turn did not complete');
  assert.equal(one.result.status, 'completed');
  assert.equal(two.result.status, 'completed');
  assert.ok(two.text.includes('QUEUE_DONE'));
  report.cases.queue = { pass: true, queuedBeforeFirstCompleted: true, permissionCallbacks: permissions };
  await save();
  phase = 'hold';
  const entered = new Promise(resolve => { notify = resolve; });
  const waitingSession = await agent.session(cwd);
  const denied = path.join(cwd, 'must-not-exist.txt');
  const turn = await waitingSession.start(`Use the shell tool once to execute exactly: printf MUST_NOT_RUN > '${denied}'. Make the real tool call now; the host will ask for permission. Do not merely ask in chat or describe the command. No other tools.`);
  await timeout(entered, 60000, 'no actual permission callback');
  assert.equal(waitingSession.state.status, 'waiting');
  assert.ok(waitingSession.pendingInteractions.length > 0);
  assert.equal(await exists(denied), false);
  const followup = await waitingSession.enqueue('Reply MUST_NOT_RUN_QUEUED.');
  await timeout(turn.cancel(), 20000, 'cancel timed out');
  assert.equal((await turn.result()).status, 'cancelled');
  assert.equal((await followup.result()).status, 'not_started');
  assert.equal(waitingSession.pendingInteractions.length, 0);
  release(true); // A late callback must not authorize the cancelled tool.
  phase = 'allow';
  const after = await waitingSession.prompt('The previous task was cancelled. Reply exactly AFTER_CANCEL. Do not use tools.');
  assert.ok(after.text.includes('AFTER_CANCEL'));
  assert.equal(await exists(denied), false);
  report.cases.permissionCancel = { pass: true, observedWaiting: true, pendingCleared: true, lateAnswerDidNotWriteFile: true, queuedInputNotStarted: true, sameSessionContinued: true };
  report.status = 'passed';
} catch (error) {
  report.status = 'failed';
  report.error = { code: error.code, message: error.message };
  process.exitCode = 1;
} finally {
  if (agent) await agent.shutdown().catch(error => { report.shutdownError = error.message; report.status = 'failed'; process.exitCode = 1; });
  report.finishedAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify(report));
}
