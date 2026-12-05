import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pictureUpdateCommand } from '../src/server/picture-update.ts';

async function project(t: test.TestContext, packages: Record<string, Record<string, string>>) {
  const repo = await mkdtemp(join(tmpdir(), 'foreman-picture-update-'));
  t.after(() => rm(repo, { recursive: true, force: true }));
  for (const [folder, scripts] of Object.entries(packages)) {
    await mkdir(join(repo, folder), { recursive: true });
    await writeFile(join(repo, folder, 'package.json'), JSON.stringify({ scripts }));
  }
  return { repo, subdir: '' };
}

test('finds a visual update script in the project root', async t => {
  const p = await project(t, { '': { 'test:screenshots': 'playwright test --update-snapshots' } });
  assert.equal(await pictureUpdateCommand(p), 'npm run test:screenshots');
});

test('includes the client folder for a db-manager visual baseline update', async t => {
  const p = await project(t, { client: { 'test:visual:update': 'playwright test tests/visual-baseline.spec.js --update-snapshots' } });
  assert.equal(await pictureUpdateCommand(p), 'cd client && npm run test:visual:update');
});

test('chooses the picture update when another script updates unit snapshots', async t => {
  const p = await project(t, { '': { 'test:update': 'jest -u', 'test:unit:update': 'vitest run tests/screenshot-parser.test.ts -u',
    'parser:update': 'jest tests/picture-parser.test.js --updateSnapshot', 'test:visualization:update': 'vitest run tests/visualization.test.ts -u',
    'chart:update': 'playwright test tests/visualization.spec.ts --update-snapshots', 'visual:refresh': 'jest tests/pictures.spec.js --updateSnapshot' } });
  assert.equal(await pictureUpdateCommand(p), 'npm run visual:refresh');
});

test('offers no command when visual updates are absent or ambiguous', async t => {
  const p = await project(t, { '': { 'test:snapshots': 'vitest -u', 'test:visual': 'playwright test' } });
  assert.equal(await pictureUpdateCommand(p), undefined);
  await writeFile(join(p.repo, 'package.json'), JSON.stringify({ scripts: { 'visual:light': 'jest -u', 'visual:dark': 'jest -u' } }));
  assert.equal(await pictureUpdateCommand(p), undefined);
});
