'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const pkg = require('../package.json');
for (const file of [pkg.main, pkg.module, pkg.types, 'npm/tool-worker.cjs', 'npm/agents.json',
  'npm/bridge/claude.mjs', 'npm/bridge/package.json', 'npm/bridge/package-lock.json']) {
  assert.ok(fs.statSync(path.join(root, file)).isFile(), file);
}
const { Agent } = require(root);
assert.equal(Agent.available().length, 8);
assert.equal(pkg.scripts.install ?? pkg.scripts.postinstall, undefined);
