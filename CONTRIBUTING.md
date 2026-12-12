# Contributing

The TypeScript implementation lives in `src/`. The public entry points and declarations live in `npm/`. Use Node.js 22.19 or newer and npm. Python 3 runs the deterministic test agents and release checks.

```sh
npm ci --ignore-scripts
npm test
npm run typecheck
npm pack --dry-run
```

Tests use deterministic local agents. Keep each checkout self-contained and cover protocol changes with local fixtures. Run the Claude loopback test described in the README for changes to the Claude bridge. Keep credentials, agent profiles and test output out of Git.
