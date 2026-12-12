# Changelog

## Unreleased

- Implement the stdio transport, sessions, presets and hooks in TypeScript for Node.js.
- Package the compiled JavaScript and declarations in one portable npm archive.

## 0.1.0

Initial public preview of the `@jack4a/acp-ts` JavaScript/TypeScript SDK.

- Agent, Session and Turn APIs with streaming events, native session-ID resume,
  bounded queues, cancellation, compaction and capability-gated steering.
- ESM, CommonJS and TypeScript declarations backed by an in-process Node-API addon.
- Permission/question callbacks, model discovery and supported native settings.
- Prebuilt addon targets are macOS and glibc Linux on x64 and arm64.

The binding is powered by the shared `acp-rs` Rust core. There is no CLI downloader or postinstall script. Agent login and provider access remain with each native CLI. npm publication is separate from GitHub source and releases.
