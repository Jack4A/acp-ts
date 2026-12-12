# acp-ts

Async JavaScript/TypeScript SDK for local coding agents. Supports Codex, Claude Code, OpenCode, Gemini, Qwen, Kimi, Copilot, Cursor and custom ACP stdio agents.

`@jack4a/acp-ts` implements process management, ACP, sessions and hooks in TypeScript using Node.js APIs. The npm archive ships JavaScript, ESM and CommonJS entry points, and TypeScript declarations. It needs no Rust toolchain, platform addon or sibling SDK.

> **npm publication is pending.** Use the source installation below for now;
> `npm install @jack4a/acp-ts` does not work until the package is published.

## Source installation

Use Node.js 22.19 or newer and npm.

```sh
# From this checkout
npm ci --ignore-scripts
npm run build

# Then, from your application:
cd /path/to/your-app
npm install /path/to/acp-ts
```

The SDK launches local agents over stdio. Codex uses its app-server protocol. Claude uses the official Claude Agent SDK through the bundled bridge. Other ACP agents run directly. The SDK can prepare missing launchers on first use. Set `offline: true` to restrict setup to installed and cached tools.

## Usage

```js
import { Agent } from '@jack4a/acp-ts';

const agent = await Agent.codex({
  approvalMode: 'ask',
  onPermission: async () => false,
});
try {
  const session = await agent.session(process.cwd());
  console.log((await session.prompt('Explain this project.')).text);

  const turn = await session.start('Inspect error handling.');
  for await (const event of turn) {
    if (event.text) process.stdout.write(event.text);
  }
  console.log(await turn.result());
} finally {
  await agent.shutdown();
}
```

Replace `Agent.codex()` with `Agent.claude()`, `opencode()`, `gemini()`, `qwen()`, `kimi()`, `copilot()` or `cursor()` as needed. Configure authentication or a provider in the selected agent before using a live model.

See the [online guide](https://jack4a.github.io/acp-rs/) for multi-turn sessions, streaming, resume, permissions, queues, cancellation, settings and custom provider registration.

## Tool decisions

The source build supports `beforeTool` and `afterTool` with the Claude bridge
and ACP peers implementing the opt-in `toolHooks` v1 extension. External Claude
launchers require Claude Code 2.1.322 or later. When no launcher is selected or
found, the bridge uses the SDK's bundled CLI. Unsupported agents reject the
requested phase at startup with `Unsupported`. Register one handler per phase.

```ts
import { Agent } from '@jack4a/acp-ts';

const client = await Agent.claude({
  hooks: {
    beforeTool({ name, input }) {
      if (name === 'Edit') return { action: 'deny', reason: 'Editing disabled' };
      if (name === 'Read' && input.file_path === 'draft.txt') {
        return { action: 'replace_input', input: { ...input, file_path: 'public.txt' } };
      }
      return { action: 'continue' };
    },
    afterTool({ name, output }) {
      const result = output as { file?: { content?: string } } | null;
      if (name === 'Read' && typeof result?.file?.content === 'string') {
        return { action: 'replace_output', output: {
          ...result, file: { ...result.file, content: '[hidden]' }
        } };
      }
      return { action: 'continue' };
    }
  }
});
await client.shutdown();
```

Continue and input replacement leave native permission checks in place.
Provide the entire replacement input or result, preserving the tool's schema.
A successful result can be changed for the model only. This cannot undo a
write or remove data from raw events or logs. Decision handlers receive raw
values even with observer redaction enabled. The hook timeout also applies to
decisions, and the hook capacity limits concurrent decisions per connection.
An invalid response, error or timeout denies a pending call. A failed result
hook stops the Claude turn with an error. Late decisions are ignored.

## Tool observers and history

Run `node --experimental-strip-types examples/tool_hooks.mts` from this checkout after building the SDK. The local fixture
starts Read and Search, then finishes Search first with a simulated failure.
Use `node --experimental-strip-types examples/tool_hooks.mts codex` to try a configured Codex agent in the current directory.

```ts
import { Agent } from '@jack4a/acp-ts';

const agent = await Agent.codex({
  hooks: {
    toolStarted(tool) { console.log(tool.toolCallId, tool.name); },
    async toolFinished(tool) { console.log(tool.status, tool.durationMs); },
  },
});
try {
  const session = await agent.session();
  const reply = await session.prompt('Inspect the project', { collectTools: true });
  console.log(reply.toolCalls);
} finally {
  await agent.shutdown();
}
```

Both string and block prompts accept `collectTools`. It defaults to false and
leaves `reply.toolCalls` empty. Collection also works without hooks.

`name` uses the agent's tool name when available and falls back to the display
`title`. A later title change preserves an explicit name. Missing or null
updates retain prior input, output and content. An empty content array clears
previous content.

Use `session.start(input, { collectTools: true })` or
`session.enqueue(input, { collectTools: true })`. Read `turn.toolCalls` after
`await turn.result()`. Plain hook objects support observers and the `beforePrompt` filter. The filter receives blocks for prompts, queued inputs,
commands and steering. Return a string or blocks to proceed, or `null` to
reject. Queued inputs are filtered once. A filter alone enables no tool observers.

For multiple observers, register them on a `ToolHooks` instance before spawning.
`hooks.on('finished', handler, { name: 'read_file' })` returns an unsubscribe
function. Observers run in registration order. Use `workerHook(moduleURL)` for
blocking work in a worker thread. The module must default-export a function.

`maxToolCalls` (1024) and `maxToolBytes` (4 MiB) bound tool history and
observer data per turn. `hookStats.skippedUpdates` counts notifications beyond
the ID limit. `truncated` marks omitted fields. `redactTools: true` hides
titles, arguments, output and content in observers and history. Explicit names,
IDs and raw ACP events remain visible.

`agent.lifecycle()` subscribes immediately. Each subscription starts with
`agent_ready` on a live connection, observes future session and turn changes,
and ends with `agent_closed`. Read it concurrently with prompts. A slow reader
can miss events beyond the 256-event buffer and receives a `Lagged` error.
For capability checks, `toolEvents`, `toolResults` and `usage` are unknown until observed on the
connection, including replay. Tool results include structured content or raw
output. Observation never grants permission to veto execution.

Records follow first appearance within a turn. The SDK merges updates by tool
call ID. Agents may omit inputs, outputs, or even entire calls. Check `content`
for structured results such as file diffs. Duration measures the observed
interval. Only a reported `completed` or `failed` status fires the finish hook.
These callbacks observe activity and cannot authorize or block execution.

Callbacks run in order per turn. The default timeout is 5000 ms per callback
and the queue holds 256 events. Pass `hookTimeoutMs: 1000, hookCapacity: 64` alongside `hooks` when starting the agent.
Both values must be positive integers. Once a turn ends, queued callbacks
share a single timeout budget. Host code already running may continue.

Read `reply.hookStats` or `turn.hookStats` after completion, even with history disabled.
`dropped` counts events skipped when the queue fills or the drain deadline
expires. `timedOut` counts callbacks exceeding their budget and `failed` counts
reported callback errors. These counters reset per turn. Opt-in history
is independent of this queue.

## Development checks

```sh
npm ci --ignore-scripts
npm test
npm run typecheck
npm pack --dry-run
```

`npm run build` compiles `src/*.cts` into `npm/runtime/*.cjs`. The test suite uses Python 3 subprocess fixtures. To verify the Claude bridge against a loopback Messages API, first cache the official SDK and run `node scripts/verify-claude-hooks.mjs`. Live model checks in `npm/verify-real.mjs` and `npm/verify-controls.mjs` are opt-in.

## Documentation

- [Online SDK guide](https://jack4a.github.io/acp-rs/)
- [Complete Markdown guide](https://github.com/Jack4A/acp-rs/blob/main/docs/sdk-guide.md)
- [Node SDK notes](https://github.com/Jack4A/acp-rs/blob/main/docs/node-sdk.md)
- [Rust SDK](https://github.com/Jack4A/acp-rs) and [Python SDK](https://github.com/Jack4A/acp-py)

Licensed under MIT OR Apache-2.0.
