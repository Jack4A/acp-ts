// Build a real Node-API addon linked to the same Rust SDK crate.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const release = !process.argv.includes('--debug');
const result = spawnSync('cargo', ['build', '-p', 'acp-rs-node', '--locked', ...(release ? ['--release'] : [])], { cwd: root, stdio: 'inherit' });
if (result.status !== 0) process.exit(result.status ?? 1);
const filename = process.platform === 'darwin' ? 'libacp_rs_node.dylib' : process.platform === 'win32' ? 'acp_rs_node.dll' : 'libacp_rs_node.so';
const target = path.join(root, 'npm', 'native', `${process.platform}-${process.arch}`);
fs.mkdirSync(target, { recursive: true });
const metadata = spawnSync('cargo', ['metadata', '--no-deps', '--format-version', '1', '--offline'], { cwd: root, encoding: 'utf8' });
if (metadata.status !== 0) throw new Error(metadata.stderr);
const directory = JSON.parse(metadata.stdout).target_directory;
fs.copyFileSync(path.join(directory, release ? 'release' : 'debug', filename), path.join(target, 'acp_rs.node'));
console.log(`Built npm/native/${process.platform}-${process.arch}/acp_rs.node`);
