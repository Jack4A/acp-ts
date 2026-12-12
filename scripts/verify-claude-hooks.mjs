// Exercise the Claude SDK and CLI with a loopback Messages API and a temporary home.
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Agent } from '../npm/index.mjs';

const cwd = await mkdtemp(join(tmpdir(), 'acp-ts-claude-'));
const cache = resolve(process.env.AGENT_ACP_CACHE_DIR ?? join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'agent-acp'));
const results = [];
const server = createServer(async (req, res) => {
  if (!req.url.startsWith('/v1/messages')) return res.writeHead(404).end();
  let body = '';
  for await (const chunk of req) body += chunk;
  const request = JSON.parse(body);
  if (!request.stream) return res.writeHead(404).end();
  const previous = request.messages.flatMap(m => m.content).filter(b => b.type === 'tool_result').at(-1);
  if (previous) results.push(previous);
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (type, data) => res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
  send('message_start', { message: { type: 'message', id: 'msg_local', role: 'assistant', content: [],
    model: request.model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
  const block = previous ? { type: 'text', text: '' } : { type: 'tool_use', id: 'toolu_local', name: 'Read', input: {} };
  const delta = previous ? { type: 'text_delta', text: 'done' }
    : { type: 'input_json_delta', partial_json: JSON.stringify({ file_path: join(cwd, 'original.txt') }) };
  send('content_block_start', { index: 0, content_block: block });
  send('content_block_delta', { index: 0, delta });
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: previous ? 'end_turn' : 'tool_use', stop_sequence: null },
    usage: { output_tokens: 10 } });
  send('message_stop');
  res.end();
});

async function exercise(scenario) {
  results.length = 0;
  const phases = [];
  const hooks = {
    async beforeTool(tool) {
      phases.push('before');
      assert.equal(tool.name, 'Read');
      assert.equal(tool.input.file_path, join(cwd, 'original.txt'));
      if (scenario === 'deny') return { action: 'deny', reason: 'blocked by test' };
      if (scenario === 'timeout') await new Promise(resolve => setTimeout(resolve, 2000));
      return { action: 'replace_input', input: { file_path: join(cwd, 'changed.txt') } };
    },
    afterTool(tool) {
      phases.push('after');
      if (scenario === 'failure') throw new Error('test failure');
      assert.equal(tool.output.file.content, 'CHANGED_FILE');
      tool.output.file.content = 'FILTERED_VALUE';
      return { action: 'replace_output', output: tool.output };
    },
  };
  const agent = await Agent.claude({ offline: true, hooks, hookTimeoutMs: scenario === 'timeout' ? 250 : 5000 });
  try {
    const session = await agent.session(cwd);
    const reply = session.prompt('Read original.txt');
    if (scenario === 'failure') {
      await assert.rejects(reply, /Tool result hook failed/);
      assert.deepEqual(phases, ['before', 'after']);
      assert.equal(results.length, 0);
      return;
    }
    assert.equal((await reply).text, 'done');
    assert.equal(results.length, 1);
    const text = JSON.stringify(results[0].content);
    assert.doesNotMatch(text, /ORIGINAL_FILE|CHANGED_FILE/);
    if (scenario === 'rewrite') {
      assert.deepEqual(phases, ['before', 'after']);
      assert.match(text, /FILTERED_VALUE/);
    } else {
      assert.deepEqual(phases, ['before']);
      assert.ok(results[0].is_error);
      assert.match(text, scenario === 'deny' ? /blocked by test/ : /Tool hook failed/);
    }
  } finally { await agent.shutdown(); }
}

try {
  await writeFile(join(cwd, 'original.txt'), 'ORIGINAL_FILE');
  await writeFile(join(cwd, 'changed.txt'), 'CHANGED_FILE');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  process.env = {
    PATH: process.env.PATH, HOME: cwd, AGENT_ACP_CACHE_DIR: cache,
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + server.address().port,
    ANTHROPIC_API_KEY: 'local-placeholder', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: 'localhost,127.0.0.1',
  };
  for (const scenario of ['rewrite', 'deny', 'timeout', 'failure']) {
    await exercise(scenario);
    console.log(scenario, 'passed');
  }
} finally {
  server.close();
  await rm(cwd, { recursive: true, force: true });
}
