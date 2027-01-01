import assert from 'node:assert/strict';
import { writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { atomicWrite, markdown } from '../src/core/files.ts';
import { appendDecisions } from '../src/core/decision-log.ts';
import { git } from '../src/core/repositories.ts';
import { withHeavy } from '../src/worker/machine.ts';
import { setSchedulerMachineReader } from '../src/worker/scheduler-admission.ts';
import { updatePublicSettings } from '../src/core/settings.ts';
import { idleSchedulerReading } from './process-fixture.ts';
import { fixture } from './server-fixture.ts';

test('project removal rechecks blockers, preserves records and reserves identifiers', async t => {
  const { store, dir, json } = await fixture(t, undefined, { inMemory: true });
  const [project] = await store.listProjects(), { id } = project, other = 'ibird-field', copy = join(dir, 'copy'), root = join(dir, 'worktrees', id);
  const remove = async (method = 'GET') => (await json('/api/projects/' + id + '/remove', method)).data;
  await store.writeProject({ ...project, id: other, name: 'Field birds' });
  const linked = await store.createTask(other, { title: 'Use research', request: '', backlog: true });
  const task = await store.createTask(id, { title: 'Check birds', request: '', backlog: true }, row => ({ ...row, worktree: copy }));
  await store.updateTask(linked.id, row => ({ ...row, links: [task.id], from_research: task.id }));
  await store.writeNote(id, 'birds.md', 'Bird notes');
  assert.deepEqual(await remove(), { name: project.name, tasks: 1, notes: 1 });
  await store.editTask(task.id, { backlog: false });
  const { blocked } = await remove('DELETE');
  assert.ok(blocked.href === '/t/' + task.id && blocked.message.includes(task.title));
  await store.editTask(task.id, { backlog: true });
  for (const tree of [copy, join(root, '_release'), join(root, '_feature-release'), await store.path('cache', 'android-release-copies', id)]) {
    await git(dir, 'init', tree); await writeFile(join(tree, 'notes.md'), 'Unsaved');
    if (tree !== copy) await git(tree, 'add', 'notes.md');
    const { blocked } = await remove();
    assert.ok(blocked.message.includes('uncommitted work') && blocked.message.includes(tree));
    assert.match(blocked.href, tree === copy ? /^\/t\// : /\/release(?:#|$)/);
    if (tree === copy) await unlink(join(tree, 'notes.md')); else await git(tree, 'rm', '-f', 'notes.md');
  }
  await writeFile(await store.path('task-notices.json'), JSON.stringify([{ id: 'birds', project: id, input: { title: 'A notice', request: '' } }]));
  await writeFile(await store.path('health.json'), JSON.stringify({ items: [{ id: 'birds', project: id, status: 'fail' }, { id: 'project-backup-' + id + '-/old/path', status: 'warn' }] }));
  const save = store.writeSettings.bind(store);
  t.mock.method(store, 'writeSettings', async (input: Parameters<typeof save>[0]) => {
    assert.deepEqual(await remove('DELETE'), { removed: true }); // Remove between reading and saving Settings.
    return save(input);
  }, { times: 1 });
  await updatePublicSettings(store, { landing_batch_size: 3 });
  const [archived] = await store.removedProjects(), settings = await store.readSettings();
  assert.ok(archived.name === project.name && /^ibird-react-\d{4}-\d{2}-\d{2}$/.test(archived.folder));
  assert.deepEqual([settings.projects, settings.landing_batch_size], [[other], 3]);
  assert.deepEqual((await json('/api/overview')).data.task_notices, []);
  assert.ok(!(await json('/api/health')).data.items.some((item: { id: string; project?: string }) => item.project === id || item.id.startsWith('project-backup-')));
  assert.equal((await json('/api/tasks/' + linked.id)).status, 200);
  await assert.rejects(store.writeProject(project), /Removed projects/);
  await assert.rejects(store.writeNote(id, 'late.md', 'Late save'), /Removed projects/);
  assert.deepEqual([await store.projectExists(id), await git(copy, 'rev-parse', '--is-inside-work-tree')], [false, 'true']);
  assert.notEqual((await store.createTask(other, { title: 'Another bird', request: '' })).id, task.id);
  const restore = () => json('/api/settings/restore-project', 'POST', { folder: archived.folder });
  const occupied = await store.path('projects', id); await writeFile(occupied, '');
  assert.match((await restore()).data.error, /already in use/);
  assert.deepEqual(await store.removedProjects(), [archived]);
  await unlink(occupied); assert.equal((await restore()).data.id, id);
  assert.deepEqual([(await store.getTask(task.id)).worktree, (await store.readNote(id, 'birds.md')).content], [copy, 'Bird notes']);
  assert.deepEqual([(await store.readSettings()).projects, await store.removedProjects()], [[other, id], []]);
  setSchedulerMachineReader(async () => ({ cores: 4, memory: 16, hold: 'The test Mac is busy' }));
  const stop = new AbortController();
  const job = withHeavy(store, 'improvement', 'Test job', stop.signal, async () => assert.fail('The job should stay queued'), undefined, undefined, id);
  try { assert.equal((await remove()).blocked.href, '/machine'); }
  finally { stop.abort(); setSchedulerMachineReader(idleSchedulerReading); await assert.rejects(job, { name: 'AbortError' }); }
});

test('a checked origin matches across HTTPS and SSH and a removed id stays reserved', async t => {
  const { dir, json, store } = await fixture(t, undefined, { inMemory: true });
  const [project] = await store.listProjects(), clone = join(dir, 'clone'), folder = 'natalie-portfolio-2027-01-01', name = 'Natalie Portfolio';
  await git(dir, 'remote', 'add', 'origin', 'https://github.com/example/birds.git');
  await git(dir, 'init', '-b', 'main', clone);
  await git(clone, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'Initial');
  await git(clone, 'remote', 'add', 'origin', 'git@github.com:example/birds');
  assert.deepEqual((await json('/api/repo-check', 'POST', { path: clone })).data.same_repository, [project.name]);
  await atomicWrite(await store.path('removed-projects', folder, 'project.md'), markdown({ ...project, name, task_prefix: 'portfolio' }, ''));
  assert.deepEqual(await store.removedProjects(), [{ id: 'natalie-portfolio', name, date: '2027-01-01', folder }]);
  await assert.rejects(appendDecisions(store, 'natalie-portfolio', [{ date: '2027-01-01', decided: 'Late save' }]), /Removed projects/);
  assert.equal(await store.projectExists('natalie-portfolio'), false);
  await assert.rejects(store.saveProject({ name, repo: clone, task_prefix: 'portfolio' }), /Natalie Portfolio already uses the task prefix/);
  const fresh = await store.saveProject({ name, repo: clone }); assert.equal(fresh.id, 'natalie-portfolio-2');
  await store.writeProject({ ...fresh, task_prefix: 'portfolio' });
  await assert.rejects(store.moveProject({ folder }), /already uses the task prefix/);
  assert.equal((await store.removedProjects())[0].folder, folder);
});
