// node --experimental-strip-types examples/tool_hooks.mts [codex|claude|opencode|...]
import { argv } from 'node:process';
import { fileURLToPath } from 'node:url';
import { Agent, type Hooks } from '@jack4a/acp-ts';

const hooks: Hooks = {
  toolStarted(tool) {
    console.log('[开始]', tool.toolCallId, tool.name, '参数', tool.input);
  },
  async toolFinished(tool) {
    const elapsed = tool.durationMs == null ? '未知' : `${tool.durationMs} ms`;
    console.log('[结束]', tool.toolCallId, tool.status, elapsed, '结果', tool.output ?? tool.content);
  },
};

const name = argv[2];
const fixture = fileURLToPath(new URL('../tests/support/agent.py', import.meta.url));
async function connect() {
  if (!name) return Agent.command('python3', { args: [fixture], hooks });
  const preset = Agent.available().find(item => item.id === name);
  if (!preset) throw new Error(`未知 Agent: ${name}`);
  return Agent.spawn({ agent: preset.id, hooks });
}

const agent = await connect();
try {
  const session = await agent.session();
  const prompt = name ? '请用文件读取工具读取当前目录的 README.md，用一句话概括项目。' : 'tools';
  const reply = await session.prompt(prompt, { collectTools: true });
  console.log('[回复]', reply.text);
  console.log(`[历史] 共 ${reply.toolCalls.length} 次调用，按首次出现顺序排列`);
  for (const tool of reply.toolCalls) {
    console.log(' ', tool.toolCallId, tool.name, tool.status);
  }
} finally {
  await agent.shutdown();
}
