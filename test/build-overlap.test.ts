import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { hotFiles } from '../src/core/hot-files.ts';
import type { Task } from '../src/core/index.ts';
import { buildHold } from '../src/worker/build-hold.ts';
import { buildStartBase, replanChanges, staleNamedFiles } from '../src/worker/plan-freshness.ts';
import { promptFor } from '../src/worker/prompts.ts';
import { fixture } from './context-fixture.ts';

test('shared builds wait for an active or earlier task until the overlap clears', async t => {
  const { store } = await fixture(t);
  const created = await store.createTask('trial', { title: 'Edit styles', request: '' });
  const file = 'src/ui/styles.css', lock = 'ios/Podfile.lock';
  const docs = ['README.md', 'docs/guide.md'];
  const task = await store.updateTask(created.id, task => ({ ...task, state: 'queued', backlog: false, files: [file, lock, ...docs] }));
  const other: Task = { ...task, id: 'trial-9999', state: 'running' };
  const wait = `Waiting for ${other.id}: both change ${file}.`;
  const hold = (task: Task, blockers: Task[], earlier: Task[] = []) => buildHold(store, task, blockers, earlier, new Map(), () => {});
  assert.equal(await hold(task, [{ ...other, files: docs }]), undefined);
  assert.equal((await store.getTask(task.id)).overlap, undefined);
  assert.equal(await hold(task, [other]), wait);
  const waiting = await store.getTask(task.id);
  assert.deepEqual(waiting.overlap?.files, [file]);
  const worker: Task['worker'] = { epoch: 'paused', tokens: 0, spent_ms: 0, pause: { agent: 'codex', kind: 'limit', until: Date.now() + 60_000 } };
  assert.equal(await hold(waiting, [{ ...other, worker }]), wait);
  assert.equal(await hold(waiting, [], [{ ...other, state: 'queued' }]), wait);
  const report = { plain_words: 'Changed styles.', file_reasons: [{ file, reason: 'Style change' }] };
  assert.equal(await hold(waiting, [{ ...other, state: 'checking', files: [], change_report: report }]), wait);
  assert.deepEqual(Object.entries(hotFiles(task, [task, other, { ...other, state: 'done' }])), [[file, [other.id]], ...docs.map(doc => [doc, [other.id]])]);
  assert.equal(await hold(waiting, [{ ...other, state: 'done' }]), undefined);
  assert.equal((await store.getTask(task.id)).overlap, undefined);
  assert.deepEqual((await store.readEvents(task.id)).filter(e => e.type.startsWith('overlap-')).map(e => e.type), ['overlap-wait', 'overlap-clear']);
  assert.equal(await hold({ ...task, overlap_ok: true }, [other]), undefined);
  assert.equal(await hold(task, [{ ...other, files: [lock] }]), undefined);
  assert.equal(await hold(task, [{ ...other, feature: 'feature/other' }]), undefined);
});

test('shared builds keep their blocker across reordered passes until it lands', async t => {
  const { store } = await fixture(t);
  const created = await store.createTask('trial', { title: 'Edit styles', request: '' });
  const files = ['styles.css', 'app.js'];
  const task = await store.updateTask(created.id, current => ({ ...current, state: 'queued', backlog: false, files }));
  const oldest: Task = { ...task, id: 'trial-9998', created: '2026-01-01T00:00:00Z', state: 'running' };
  const newer: Task = { ...oldest, id: 'trial-9999', created: '2026-01-02T00:00:00Z' };
  const saves = t.mock.method(store, 'updateTask');
  const events = async () => (await store.readEvents(task.id)).filter(event => event.type === 'overlap-wait').map(event => event.data.task);
  const pass = async (blockers: Task[], namedFiles = files) =>
    buildHold(store, { ...await store.getTask(task.id), files: namedFiles }, blockers, [], new Map(), () => {});

  const first = await pass([oldest, newer]);
  assert.match(first ?? '', new RegExp(oldest.id));
  assert.equal(await pass([newer, oldest], [...files].reverse()), first);
  assert.equal(saves.mock.callCount(), 1);
  assert.deepEqual(await events(), [oldest.id]);

  const landed: Task = { ...oldest, state: 'done' };
  const second = await pass([landed, newer]);
  assert.match(second ?? '', new RegExp(newer.id));
  assert.equal(await pass([newer, landed]), second);
  assert.equal(saves.mock.callCount(), 2);
  assert.deepEqual(await events(), [oldest.id, newer.id]);

  const changed = await pass([oldest, { ...newer, files: ['app.js'] }]);
  assert.equal(changed, `Waiting for ${newer.id}: both change app.js.`);
  assert.equal(await pass([{ ...newer, files: ['app.js'] }, oldest]), changed);
  assert.equal(saves.mock.callCount(), 3);
  assert.deepEqual(await events(), [oldest.id, newer.id, newer.id]);
});

test('freshness compares named files to the latest base, refreshes once per commit and waits for a failed fetch', async t => {
  const { repo, git, store } = await fixture(t);
  const project = await store.getProject('trial');
  const created = await store.createTask('trial', { title: 'Change the base file', request: '' });
  const base = git('rev-parse', 'HEAD');
  const task = await store.updateTask(created.id, current => ({ ...current, state: 'queued', backlog: false, lane: 'fast',
    plan: 'Edit the base file', outcome: 'code', base, files: ['base.txt'] }));
  await writeFile(join(repo, 'base.txt'), 'newer\n');
  git('commit', '-qam', 'Change a named file');
  const latest = git('rev-parse', 'HEAD');
  const ready = Promise.withResolvers<void>();
  assert.match(await staleNamedFiles(store, project, task, ready.resolve) ?? '', /Foreman will try again/);
  await ready.promise;
  await staleNamedFiles(store, project, { ...task, files: ['other.txt'] }, () => {});
  assert.equal((await store.getTask(task.id)).replan, undefined);
  await staleNamedFiles(store, project, task, () => {});
  assert.deepEqual((await store.getTask(task.id)).replan, { outcome: 'code', size: task.size, files: task.files, plan: task.plan, refresh: true });
  await store.updateTask(task.id, current => ({ ...current, replan: undefined }));
  await staleNamedFiles(store, project, task, () => {});
  assert.equal((await store.getTask(task.id)).replan, undefined);
  assert.deepEqual((await store.readEvents(task.id)).filter(e => e.type === 'plan-refresh').map(e => e.data.commit), [latest]);
  const approved = await store.updateTask(task.id, current => ({ ...current, base: latest, files: ['other.txt'] }));
  await writeFile(join(repo, 'other.txt'), 'landed while waiting for a slot\n');
  git('add', 'other.txt');
  git('commit', '-qm', 'Land during admission');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(60_000);
  assert.equal(await staleNamedFiles(store, project, approved, () => {}), undefined);
  assert.equal((await store.getTask(task.id)).replan, undefined);
  assert.equal(await buildStartBase(store, project, approved), false);
  assert.equal((await store.getTask(task.id)).replan?.refresh, true);
  git('remote', 'add', 'origin', join(repo, 'missing-remote'));
  const failed = Promise.withResolvers<void>();
  const missing = { ...project, base: '' };
  await staleNamedFiles(store, missing, task, failed.resolve);
  await failed.promise;
  assert.match(await staleNamedFiles(store, missing, task, () => {}) ?? '', /Couldn't refresh the base branch/);
  const worker = { epoch: 'attempt', spent_ms: 0, tokens: 0, result: { summary: 'Built', how_to_test: '', check_steps: [], watch_for: [] } };
  assert.equal(await staleNamedFiles(store, missing, { ...task, worker }, () => {}), undefined);
  assert.equal(await buildStartBase(store, missing, { ...task, started_at: task.created, worker: undefined }), undefined);
  assert.equal(await buildStartBase(store, missing, { ...task, from_branch: 'draft', from_branch_copied: { branch: 'draft', head: latest, commits: 1 } }), undefined);
});

test('a refresh only flags material changes and other replans still flag dropped files', () => {
  const prior = { outcome: 'code', size: 'medium', plan: 'Approved', files: ['a', 'b'], refresh: true } as const;
  const changed = (outcome: Task['outcome'], size: Task['size'], files: string[], sameScope = true, refresh = true) =>
    replanChanges({ ...prior, files: [...prior.files], refresh }, outcome, size, files, sameScope, 'Updated');
  assert.deepEqual(changed('code', 'medium', ['a']), []);
  assert.deepEqual(changed('code', 'medium', ['b', 'a']), []);
  assert.match(changed('code', 'small', ['a'])[0], /size was/);
  assert.match(changed('decision', 'medium', ['a'])[0], /outcome was/);
  assert.match(changed('code', 'medium', ['c'])[0], /files were/);
  assert.match(changed('code', 'medium', ['a'], false)[0], /deliverables/);
  assert.match(changed('code', 'medium', ['a'], true, false)[0], /files were/);
});

test('planning and critic prompts use the remaining bytes from the task copy ceiling table', async t => {
  const { store, repo } = await fixture(t);
  await mkdir(join(repo, 'test'));
  await writeFile(join(repo, 'test/file-size.test.ts'), "const byteLimits: Record<string, number> = {\n  'base.txt': 20,\n};\n");
  const project = await store.getProject('trial');
  const task = await store.createTask('trial', { title: 'Edit a file', request: '' });
  for (const step of ['plan', 'critic'] as const) {
    const prompt = await promptFor(store, project, { ...task, worktree: repo, replan: { refresh: true, plan: 'Approved', size: 'small' } }, step);
    assert.doesNotMatch(prompt, /Room left under file size ceilings/i);
    assert.doesNotMatch(prompt, /base\.txt: [\d,]+ bytes left/i);
    if (step === 'plan') assert.deepEqual(prompt.split('\n').filter(line => line.startsWith('Refresh the approved plan')), [
      'Refresh the approved plan against the current code. Keep approved choices and deliverables and drop work that has landed. Repeat an approval item only if newer code changes its answer. Include same_scope (boolean), true only if the approved deliverables are kept.',
    ]);
    if (step === 'critic') assert.match(prompt, /accepted by the owner/);
  }
});
