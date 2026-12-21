import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from './server-fixture.ts';

async function modelsFixture(t: test.TestContext) {
  const f = await fixture(t, store => ({ models: { codex: join(store.root, 'codex'), claude: join(store.root, 'claude') } }));
  for (const [agent, args] of [['codex', 'debug models'], ['claude', '--help']]) {
    await writeFile(join(f.dir, agent), `#!/bin/sh\n[ "$*" = "${args}" ] || exit 2\nprintf x >> '${f.dir}/${agent}.calls'\n/bin/cat '${f.dir}/${agent}.out'\n`, { mode: 0o755 });
  }
  const catalog = (rows: any, wrapped = true) => writeFile(join(f.dir, 'codex.out'), JSON.stringify(wrapped ? { models: rows } : rows));
  const help = (aliases: string) => writeFile(join(f.dir, 'claude.out'), `Usage: claude\n  --model <model>  Model for the current session. Provide an alias (e.g. ${aliases}) or a full model name (e.g. 'claude-sonnet-4-5').\n  --other <value>  Example 'unrelated'\n`);
  await catalog([{ slug: 'one', display_name: 'First model', description: 'First description.', visibility: 'list' }, { slug: 'hidden', visibility: 'hide' }]);
  await help("'fable', 'opus', 'sonnet', 'haiku'");
  return { ...f, catalog, help };
}

// Catches wrong CLI shapes, missing cache/history, lost announcements and absent rule warnings.
test('model HTTP contract discovers catalogs, refreshes, persists unseen notices and warns about removed rules', async t => {
  const { dir, json, catalog, help } = await modelsFixture(t);
  const first = await json('/api/models');
  assert.equal(first.status, 200);
  assert.ok(Date.parse(first.data.checked));
  assert.deepEqual(first.data.agents.codex, [
    { id: '', name: "Codex's own default", about: '', isNew: false },
    { id: 'one', name: 'First model', about: 'First description.', isNew: false },
  ]);
  assert.deepEqual(first.data.agents.claude.map((m: any) => m.id), ['', 'fable', 'opus', 'sonnet', 'haiku']);
  assert.match(first.data.agents.claude[1].about, /most capable/i);
  assert.deepEqual((await json('/api/overview')).data.notices, []);
  await json('/api/settings', 'PUT', { model_rules: { execute: { agent: 'codex', model: 'one' }, plan: { agent: 'claude', model: '' }, review: { agent: 'claude', model: 'sonnet' } } });
  assert.deepEqual((await json('/api/settings')).data.model_warnings, []);
  await catalog([{ slug: 'two', display_name: 'Second model', description: 'Second description.', visibility: 'list' }], false);
  await help("'sonnet',\n    'future'");
  assert.deepEqual((await json('/api/models')).data, first.data);
  assert.equal(await readFile(join(dir, 'codex.calls'), 'utf8'), 'x');
  const next = (await json('/api/models?refresh=1')).data;
  assert.equal(next.agents.codex[1].isNew, true);
  assert.deepEqual(next.agents.claude.slice(1), [
    { id: 'sonnet', name: 'sonnet', about: 'Faster and lighter on the limit.', isNew: false },
    { id: 'future', name: 'future', about: 'New Claude model tier.', isNew: true },
  ]);
  assert.deepEqual((await json('/api/settings')).data.model_warnings, ['execute: one is no longer offered by codex.']);
  const notices = [{ kind: 'models', text: 'New models are available: Second model, future', href: '/settings' }];
  assert.deepEqual((await json('/api/overview')).data.notices, notices);
  assert.equal((await json('/api/models?refresh=1')).data.agents.codex[1].isNew, false);
  assert.deepEqual((await json('/api/overview')).data.notices, notices);
  const cache = JSON.parse(await readFile(join(dir, 'models.json'), 'utf8'));
  assert.equal(cache.previous.codex[0].id, 'two');
  assert.deepEqual((await json('/api/models/seen', 'POST', {})).data, { ok: true });
  assert.deepEqual((await json('/api/overview')).data.notices, []);
  assert.deepEqual(JSON.parse(await readFile(join(dir, 'models.json'), 'utf8')).unseen, []);
});

// Catches lost cached lists on CLI errors, repeated failed checks and false "new" on first recovery.
test('model failures return stale cached lists, including defaults before first success', async t => {
  const { dir, json } = await modelsFixture(t);
  await writeFile(join(dir, 'codex.out'), 'invalid JSON');
  await writeFile(join(dir, 'claude.out'), 'no model examples');
  const failed = await json('/api/models');
  assert.equal(failed.status, 200);
  assert.equal(failed.data.stale, true);
  assert.deepEqual(failed.data.agents.codex.map((m: any) => m.id), ['']);
  assert.deepEqual((await json('/api/settings')).data.model_warnings, []);
  assert.deepEqual((await json('/api/models')).data, failed.data);
  await writeFile(join(dir, 'codex.out'), '[{"slug":"recovered","display_name":"Recovered","description":"Available","visibility":"list"}]');
  await writeFile(join(dir, 'claude.out'), '--model <model> Model (e.g. "sonnet")');
  const recovered = (await json('/api/models?refresh=1')).data;
  assert.equal(recovered.stale, undefined);
  assert.equal(recovered.agents.codex[1].isNew, false);
  await writeFile(join(dir, 'codex'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const stale = (await json('/api/models?refresh=1')).data;
  assert.equal(stale.stale, true);
  assert.deepEqual(stale.agents.codex, recovered.agents.codex);
});

// Catches a cache that never expires, ignores disk state on restart or drops unread notices.
test('expired on-disk model cache is rechecked and retains previous lists and notices', async t => {
  const { dir, json } = await modelsFixture(t);
  await json('/api/models');
  const path = join(dir, 'models.json');
  const cache = JSON.parse(await readFile(path, 'utf8'));
  cache.checked = '2000-01-01T00:00:00.000Z';
  cache.unseen = ['Unread model'];
  await writeFile(path, JSON.stringify(cache));
  const next = await json('/api/models');
  assert.notEqual(next.data.checked, cache.checked);
  assert.equal(await readFile(join(dir, 'codex.calls'), 'utf8'), 'xx');
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(saved.previous.codex[0].id, 'one');
  assert.deepEqual((await json('/api/overview')).data.notices, [{ kind: 'models', text: 'New models are available: Unread model', href: '/settings' }]);
});

test('a pending coding default resolves after Codex recovers and survives a lost catalog', async t => {
  const { store, dir, json, catalog } = await modelsFixture(t);
  const markPending = () => store.writeSettings(settings => ({ ...settings, coding_default_pending: true }));
  await markPending();
  await writeFile(join(dir, 'codex.out'), 'invalid JSON');
  await json('/api/models?refresh=1');
  assert.equal((await store.readSettings()).coding_default_pending, true);

  await catalog(['gpt-6.1-sol', 'gpt-6.2-sol'].map(slug => ({
    slug, display_name: slug, description: 'Coding model', visibility: 'list',
  })));
  await json('/api/models?refresh=1');
  await store.writeModelCache('{}');
  const resolved = await store.readSettings();
  assert.equal(resolved.coding_default_pending, undefined);
  assert.ok(!Array.isArray(resolved.model_rules));
  assert.deepEqual(resolved.model_rules.execute, { agent: 'codex', model: 'gpt-6.2-sol' });

  await json('/api/settings', 'PUT', { model_rules: { execute: { agent: 'codex', model: '' } } });
  await markPending();
  const choice = await json('/api/settings', 'PUT', { model_rules: { execute: { agent: 'codex', model: '' } } });
  assert.equal(choice.status, 200);
  await json('/api/models?refresh=1');
  assert.equal((await store.readSettings()).coding_default_pending, undefined);
  assert.equal((await json('/api/settings')).data.model_rules.execute.model, '');
});
