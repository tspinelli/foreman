import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

test('the UI sends the selected artifact in a DELETE request body', async () => {
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  let request: RequestInit | undefined;
  const api = runInNewContext(source.slice(source.indexOf('async function api('), source.indexOf('\nconst sameDay')) + '\napi', {
    fetch: async (_path: string, init: RequestInit) => {
      request = init;
      return { ok: true, json: async () => ({}) };
    },
  });
  await api('/api/projects/trial/release/storage/file', { method: 'DELETE', body: { file: '/temp/app.zip' } });
  assert.equal(request?.method, 'DELETE');
  assert.equal(request?.body, '{"file":"/temp/app.zip"}');
});
