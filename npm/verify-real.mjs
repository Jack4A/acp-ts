// Explicit real-model acceptance, never run by npm test or installation.
import { Agent } from './index.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';

const kind = process.argv[2] ?? 'opencode';
const options = JSON.parse(process.env.ACP_NODE_OPTIONS ?? '{}');
const root = path.resolve('test-results/node-sdk/real');
await fs.mkdir(root, { recursive: true });
const cwd = await fs.mkdtemp(path.join(root, `${kind}-`));
const output = path.join(root, `${kind}.json`);
const report = { agent: kind, status: 'running', startedAt: new Date().toISOString(), cases: {} };
const save = () => fs.writeFile(output, JSON.stringify(report, null, 2) + '\n');
await save();
const nonce = `NODE_SDK_${crypto.randomBytes(8).toString('hex')}`;
let agent;
let timer;
try {
  timer = setTimeout(() => { console.error('Real Node SDK acceptance exceeded 180s'); process.exit(124); }, 180_000);
  agent = await Agent.spawn({ agent: kind, offline: true, ...options });
  const session = await agent.session({ cwd, model: options.model });
  report.sessionId = session.id;
  report.capabilities = agent.capabilities;
  report.runtime = agent.info.agentInfo;
  const first = await session.prompt(`Remember exactly ${nonce} for this conversation. Reply exactly ACK ${nonce}. Do not use tools.`);
  assert.ok(first.text.includes(nonce), 'memory seed missing');
  report.cases.multiTurnSeed = { pass: true, stopReason: first.stopReason };
  await save();
  const start = performance.now();
  let text = '';
  let firstTextMs;
  let chunks = 0;
  const turn = await session.start('Reply only with the exact code I asked you to remember. Do not use tools.');
  for await (const event of turn) {
    if (event.text) { firstTextMs ??= performance.now() - start; chunks++; text += event.text; }
  }
  assert.ok(text.includes(nonce), 'multi-turn memory missing');
  assert.ok(chunks > 0, 'no text events crossed the native addon');
  assert.equal((await turn.result()).status, 'completed');
  report.cases.streaming = { pass: true, chunks, firstTextMs, elapsedMs: performance.now() - start };
  const id = session.id;
  await agent.shutdown();
  await save();
  agent = await Agent.spawn({ agent: kind, offline: true, ...options });
  const resumed = await agent.resume(id, { cwd, model: options.model });
  assert.equal(resumed.id, id);
  const recalled = await resumed.prompt('Reply only with the exact code I asked you to remember. Do not use tools.');
  assert.ok(recalled.text.includes(nonce), 'memory missing after cold resume');
  report.cases.coldResume = { pass: true, sameId: resumed.id === id, stopReason: recalled.stopReason };
  report.status = 'passed';
} catch (error) {
  report.status = 'failed';
  report.error = { code: error.code, message: error.message };
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  if (agent) await agent.shutdown().catch(error => { report.shutdownError = error.message; process.exitCode = 1; report.status = 'failed'; });
  report.finishedAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify(report));
}
