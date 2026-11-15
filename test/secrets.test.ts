import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ForemanStore } from '../src/core/index.ts';
import { updateSecrets, secretTemporaryPath } from '../src/core/settings.ts';

test('secret atomic-save filenames are ignored by the data repository', async t => {
  const root = await mkdtemp(join(tmpdir(), 'foreman-secrets-'));
  const store = await ForemanStore.open(root, { watch: false });
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  await writeFile(await store.path('.gitignore'), 'keep.txt\n');
  await updateSecrets(store, secrets => { ((secrets.projects ??= {})['ibird-react'] ??= {}).jira = { site: 'https://jira.example', email: 'test@example.com', token: 'fake-token-only' }; });
  const temporaryName = basename(secretTemporaryPath(await store.path('secrets.json')));
  const ignored = await promisify(execFile)('git', ['-C', root, 'check-ignore', '--quiet', '--', temporaryName]).then(() => true, () => false);
  assert.equal(ignored, true, 'A temporary file containing credentials must be gitignored.');
});
