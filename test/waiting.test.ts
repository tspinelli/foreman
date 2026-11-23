import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fixture } from './context-fixture.ts';
import { atomicWrite } from '../src/core/files.ts';
import { saveProposal, type Proposal } from '../src/core/proposals.ts';
import { waitingItems, dueNotices, type SentNotices } from '../src/server/waiting.ts';

test('review and reminders follow each map generation, staleness follows its source commit', async t => {
  const { store, repo, git } = await fixture(t);
  await store.writeProject({ ...await store.getProject('trial'), project_map: true });
  await store.writeSettings({ ...await store.readSettings(), map_stale_commits: 1 });
  const path = await store.path('projects', 'trial', 'map.json'), commit = git('rev-parse', 'HEAD');
  const now = new Date('2026-11-23T12:00:00Z'), old = '2026-11-01T12:00:00Z';
  const draft = (finished: string) => atomicWrite(path, JSON.stringify({ status: 'review', commit, finished, notes: {} }));
  await draft(old);
  const first = await waitingItems(store, 'trial', now);
  assert.equal(first.length, 1);
  assert.equal(first[0].id, 'map:trial:' + old);
  assert.equal(first[0].stale, undefined);
  const sent: SentNotices = {};
  const [ready] = dueNotices(first, sent, now);
  assert.equal(ready.phase, 'ready');
  assert.ok(ready.text.includes(first[0].blocked) && ready.text.includes(first[0].href));
  sent[first[0].id] = { ready: now.toISOString() };
  assert.deepEqual(dueNotices(first, sent, now), []);
  const later = new Date(+now + 2 * 86400000);
  assert.deepEqual(dueNotices(first, sent, later).map(n => n.phase), ['reminder']);
  sent[first[0].id].reminder = later.toISOString();
  assert.deepEqual(dueNotices(first, sent, later), []);

  await draft(now.toISOString());
  git('commit', '--allow-empty', '-qm', 'First change');
  assert.equal((await waitingItems(store, 'trial', now))[0].stale, undefined);
  const sourceTime = Number(git('show', '-s', '--format=%ct', commit));
  execFileSync('git', ['commit', '--allow-empty', '-qm', 'Second change'], {
    cwd: repo, env: { ...process.env, GIT_COMMITTER_DATE: new Date((sourceTime + 15 * 86400) * 1000).toISOString() },
  });
  await store.writeSettings({ ...await store.readSettings(), map_stale_days: 15 });
  const fresh = await waitingItems(store, 'trial', now);
  assert.deepEqual(fresh[0].stale, { behind: 2, days: 15 });
  await store.writeSettings({ ...await store.readSettings(), map_stale_commits: 2 });
  assert.equal((await waitingItems(store, 'trial', now))[0].stale, undefined);
  await store.writeSettings({ ...await store.readSettings(), map_stale_days: 14 });
  assert.equal((await waitingItems(store, 'trial', now))[0].stale?.days, 15);
  assert.equal(fresh[0].action?.label, 'Refresh and review');
  assert.equal(dueNotices(fresh, sent, now)[0].phase, 'ready');
  const project = await store.getProject('trial'), hidden = new Set<string>();
  await store.writeProject({ ...project, project_map: false });
  assert.deepEqual(await waitingItems(store, 'trial', now, { hidden, onError: assert.fail }), []);
  assert.deepEqual([...hidden], [fresh[0].id]);
  await store.writeProject(project);
  await atomicWrite(path, JSON.stringify({ status: 'approved', approved: true }));
  assert.deepEqual(await waitingItems(store, 'trial', now), []);
});

test('open proposals have distinct waiting periods and only an available update needs the owner', async t => {
  const { store } = await fixture(t);
  const now = new Date('2026-11-23T12:00:00Z');
  async function proposal(id: string, kind: Proposal['kind'], age: number) {
    await saveProposal(store, { id, project: 'trial', kind, status: 'open', created: new Date(+now - age * 86400000).toISOString(),
      title: 'Review ' + id, path: '', before: null, after: '', why: '' });
  }
  await proposal('a', 'rule-add', 3);
  await proposal('b', 'rule-add', 1);
  await proposal('c', 'skill-new', 1);
  const update = { state: 'available', project: 'trial', current: 'abc123', message: 'An update is ready', at: now.toISOString() };
  const path = await store.path('self-update.json');
  await atomicWrite(path, JSON.stringify(update));
  const items = await waitingItems(store, 'trial', now);
  assert.deepEqual(items.map(i => i.id).sort(), ['proposal:trial:a', 'proposal:trial:c', 'self-update:abc123']);
  assert.deepEqual(dueNotices(items, {}, now).map(n => [n.item.kind, n.phase]), [['rules', 'reminder'], ['self-update', 'ready']]);
  await atomicWrite(path, JSON.stringify({ ...update, state: 'applied' }));
  assert.ok(!(await waitingItems(store, 'trial', now)).some(i => i.kind === 'self-update'));
});
