// @related-folder src/
// @related-folder scripts/
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

test('type checking uses exact development dependencies and adds no runtime dependencies', () => {
  assert.deepEqual(Object.keys(manifest.dependencies), ['yaml']);
  assert.equal(manifest.devDependencies.typescript, '7.0.2');
  assert.equal(manifest.devDependencies['@types/node'], '26.6.6');
});

test('source and scripts do not import the TypeScript compiler', () => {
  const compilerImport = /\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)['"]typescript(?:['"]|\/)/;
  for (const directory of ['src', 'scripts']) {
    const root = new URL(`../${directory}/`, import.meta.url);
    for (const file of readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (!file.isFile() || !/\.[cm]?[jt]sx?$/.test(file.name)) continue;
      const path = join(file.parentPath, file.name);
      assert.doesNotMatch(readFileSync(path, 'utf8'), compilerImport, path);
    }
  }
});

test('type check reports how to install the missing compiler', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'foreman-type-check-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const result = spawnSync('sh', ['-c', manifest.scripts.types], { cwd, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, 127);
  assert.equal(result.stderr.trim(), 'typescript is not installed; run npm ci');
});
