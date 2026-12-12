import { Agent, SdkError, type Event, type Interaction, type Reply } from '@jack4a/acp-ts';

async function example() {
  const agent = await Agent.codex({
    hooks: { toolFinished(tool) { console.log(tool.name, tool.status, tool.durationMs); } },
    thinkingEffort: 'high',
    approvalMode: 'ask',
    onPermission: async (request, context) => {
      const id: string = context.id;
      console.log(id, request.toolCall.title);
      return false;
    },
    onQuestion: request => ({ action: 'accept', content: { answer: request.message } }),
  });
  try {
    const session = await agent.session({ cwd: '.', queueCapacity: 8 });
    const reply: Reply = await session.prompt('Explain the project.', { collectTools: true });
    console.log(reply.text);
    const turn = await session.start([{ type: 'text', text: 'Inspect the code.' }], { collectTools: true });
    console.log(turn.toolCalls);
    // @ts-expect-error only turns can be queued
    if (session.state.status === 'queued') return;
    // @ts-expect-error only sessions can be idle
    if (turn.state.status === 'idle') return;
    for await (const event of turn) {
      const typed: Event = event;
      if (typed.text) console.log(typed.text);
    }
    const result = await turn.result();
    if (result.status === 'not_started') console.log(result.reason);
    else console.log(result.stopReason);
    const id = session.id;
    await session.close();
    const resumed = await agent.resume(id, '.');
    await resumed.close();
  } catch (error) {
    if (error instanceof SdkError) console.log(error.code);
  } finally { await agent.shutdown(); }
}
const handler = (input: Interaction) => {
  if (input.type === 'permission') console.log(input.request.toolCall.title);
  else console.log(input.request.message);
};
void example;
void handler;
function invalidExamples() {
  // @ts-expect-error resume must include an ID
  void Agent.prototype.resume();
  // @ts-expect-error unknown presets are rejected at compile time
  void Agent.spawn({ agent: 'missing' });
}
void invalidExamples;

const decisions: import('@jack4a/acp-ts').Hooks = {
  beforeTool(request) {
    if (request.name === 'Edit') return { action: 'deny', reason: 'read-only' };
    return { action: 'replace_input', input: request.input };
  },
  async afterTool(request) {
    return { action: 'replace_output', output: request.output };
  },
};
void decisions;
