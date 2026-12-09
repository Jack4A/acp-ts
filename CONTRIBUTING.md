# Contributing

Keep the Node binding thin: JavaScript/TypeScript ownership and Node-API conversion belong here. Agent behavior and protocol logic belong in the [Rust core](https://github.com/Jack4A/acp-rs). Do not add a second agent loop or CLI downloader.

Requirements: Rust 1.88+ and Node.js 22.19+. Python 3 is used by the deterministic protocol fixture.

```sh
cargo fmt --check
cargo fetch --locked
npm ci --ignore-scripts
npm run build:debug
npm test
npm run typecheck
npm pack --dry-run
```

When changing the pinned core revision, update both `acp-rs` and `acp-rs-bindings` entries in `Cargo.toml` to the same full commit and regenerate `Cargo.lock`.

Tests do not call real models by default. Real-agent checks require separately configured credentials. Never commit credentials, native profiles, npm caches or raw model transcripts. Native addons and the test-results directory are ignored; publish only reviewed, sanitized summaries.

Changes are licensed under MIT OR Apache-2.0. Dependency licenses remain with their respective owners.
