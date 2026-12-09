# acp-ts

Async JavaScript/TypeScript SDK for local coding agents, powered by the shared [`acp-rs`](https://github.com/Jack4A/acp-rs) Rust core. Supports Codex, Claude Code, OpenCode, Gemini, Qwen, Kimi, Copilot, Cursor and custom ACP stdio agents.

The intended npm name is **`@jack4a/acp-ts`**. It exports an in-process Node-API addon, ESM and CommonJS entry points, and TypeScript declarations. There is no CLI downloader, postinstall script or external ACP adapter. The Rust core is pinned to an explicit commit in `Cargo.toml`; this repository contains only the JavaScript/TypeScript and Node-API layers.

> **npm publication is pending.** Use the source installation below for now;
> `npm install @jack4a/acp-ts` does not work until the package is published.

## Source installation

Requirements: Rust 1.88+ and Node.js 22.19+. Building from source fetches the pinned Rust core and common binding crate from `Jack4A/acp-rs`.

```sh
git clone https://github.com/Jack4A/acp-ts.git
cd acp-ts
npm ci --ignore-scripts
npm run build

# Then, from your application:
cd /path/to/your-app
npm install /path/to/acp-ts
```

Published archives are intended to contain prebuilt addons for macOS and glibc Linux on x64/arm64. Agent authentication and provider configuration remain native.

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

Replace `Agent.codex()` with `Agent.claude()`, `opencode()`, `gemini()`, `qwen()`, `kimi()`, `copilot()` or `cursor()` as needed. The native Agent must be installed and logged in or have a provider configured.

See the [online guide](https://jack4a.github.io/acp-rs/) for multi-turn sessions, streaming, resume, permissions, queues, cancellation, settings and custom provider registration.

## Development checks

```sh
npm run build:debug
npm test
npm run typecheck
npm pack --dry-run
```

`npm run build` creates an optimized addon at `npm/native/<platform>-<architecture>/acp_rs.node`. Local packages contain the host addon; the release workflow assembles all supported targets. The deterministic tests use `tests/support/agent.py` and do not call real models. Opt-in real-agent checks are in `npm/verify-real.mjs` and `npm/verify-controls.mjs`.

## Documentation

- [Online SDK guide](https://jack4a.github.io/acp-rs/)
- [Complete Markdown guide](https://github.com/Jack4A/acp-rs/blob/main/docs/sdk-guide.md)
- [Node SDK notes](https://github.com/Jack4A/acp-rs/blob/main/docs/node-sdk.md)
- [Rust core](https://github.com/Jack4A/acp-rs) and [Python SDK](https://github.com/Jack4A/acp-py)

Licensed under MIT OR Apache-2.0.
