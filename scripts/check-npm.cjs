// Verify the SDK payload before packing; publishing additionally requires all targets.
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const manifest = require('../package.json');
const rust = fs.readFileSync(path.join(root, 'Cargo.toml'), 'utf8').match(/^version = "([^"]+)"/m)[1];
if (manifest.name !== '@jack4a/acp-ts' || manifest.version !== rust) throw new Error('Native crate and npm package versions must match');
if (manifest.bin || manifest.scripts.postinstall) throw new Error('The npm SDK must not be a CLI installer');
for (const file of ['npm/tool-worker.cjs', 'npm/index.cjs', 'npm/index.mjs', 'npm/index.d.ts', 'npm/THIRD-PARTY-NOTICES.txt']) {
  if (!fs.existsSync(path.join(root, file))) throw new Error(`Missing ${file}`);
}
const targets = process.argv.includes('--release')
  ? ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64']
  : [`${process.platform}-${process.arch}`];
for (const target of targets) {
  const binary = path.join(root, 'npm/native', target, 'acp_rs.node');
  if (!fs.existsSync(binary) || fs.statSync(binary).size < 1024) throw new Error(`Missing native SDK for ${target}; build it before packaging`);
}
console.log(`Verified @jack4a/acp-ts ${rust}: importable SDK and ${targets.length} native target(s)`);
