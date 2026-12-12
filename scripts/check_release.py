"""Check synchronized npm release versions and optional tarball checksums."""
import argparse
import hashlib
import json
from pathlib import Path
import os
import re
import tarfile

root = Path(__file__).resolve().parents[1]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--checksums', type=Path)
args = parser.parse_args()
manifest = json.loads((root / 'package.json').read_text())
lock = json.loads((root / 'package-lock.json').read_text())
tag = os.environ.get('RELEASE_TAG') or f"v{manifest['version']}"
if (manifest['name'] != '@jack4a/acp-ts' or lock['name'] != '@jack4a/acp-ts' or lock['packages']['']['name'] != '@jack4a/acp-ts'
        or not re.fullmatch(r'v\d+\.\d+\.\d+', tag) or tag != f"v{manifest['version']}"
        or lock['packages']['']['version'] != manifest['version'] or lock['version'] != manifest['version']):
    raise SystemExit('Release tag, package.json and package-lock.json must match')
if args.checksums:
    expected = {f"jack4a-acp-ts-{manifest['version']}.tgz"}
    actual = {p.name for p in args.checksums.iterdir() if p.is_file() and p.name != 'SHA256SUMS'}
    if actual != expected:
        raise SystemExit(f'Unexpected release assets: {sorted(actual ^ expected)}')
    name = next(iter(expected))
    with tarfile.open(args.checksums / name) as package:
        names = set(package.getnames())
        required = {'package/npm/' + file for file in (
            'index.cjs', 'index.mjs', 'index.d.ts', 'tool-worker.cjs', 'agents.json',
            'bridge/claude.mjs', 'bridge/package.json', 'bridge/package-lock.json')}
        required.update('package/npm/runtime/' + path.stem + '.cjs' for path in (root / 'src').glob('*.cts'))
        if not required <= names or any(n.endswith(('.so', '.node', '.dll', '.dylib')) for n in names):
            raise SystemExit(f'Invalid JavaScript package, missing files {sorted(required - names)}')
    (args.checksums / 'SHA256SUMS').write_text(
        f'{hashlib.sha256((args.checksums / name).read_bytes()).hexdigest()}  {name}\n')
print(f'Release version verified: {tag}')
