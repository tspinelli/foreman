import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

for (const [file, ceiling, destination] of [
  ['src/ui/app.js', 3830, 'src/ui/page-<name>.js'],
  ['src/worker/index.ts', 2676, 'a worker module behind the Worker class'],
] as const) {
  test(`${file} stays within its line ceiling`, async () => {
    const source = await readFile(new URL('../' + file, import.meta.url), 'utf8');
    const lines = source.split('\n').length - Number(source.endsWith('\n'));
    assert.ok(lines <= ceiling, `${file} has ${lines} lines (limit ${ceiling}). Put new code in ${destination}.`);
  });
}
