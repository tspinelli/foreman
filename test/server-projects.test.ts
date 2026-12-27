import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { SelfUpdate } from '../src/server/self-update.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { fixture } from './server-fixture.ts';

test('Finish refuses a damaged story or finish task and names its folder', async t => {
  const { store, json } = await fixture(t, () => ({}), { inMemory: true });
  const project = 'ibird-react', branch = 'feature/search', start = 'a'.repeat(40);
  await writeFile(await store.path('features', project + '.json'), JSON.stringify([{ name: 'Search', branch, start, state: 'open' }]));
  await store.createTask(project, { title: 'Accepted', request: '', feature: branch },
    task => ({ ...task, state: 'done', landed_commit: start }));
  const story = await store.createTask(project, { title: 'Pending', request: '', feature: branch });
  const check = async (id: string) => {
    const file = await store.taskFile(id), original = await readFile(file, 'utf8');
    await writeFile(file, 'damaged');
    const result = await json('/api/projects/ibird-react/features/finish', 'POST', { branch });
    assert.equal(result.status, 409);
    assert.ok(result.data.error.includes(relative(store.root, dirname(file))));
    await writeFile(file, original);
  };
  await check(story.id);
  await store.transition(story.id, 'cancel');
  const finish = await store.createTask(project, { title: 'Finish search', request: '' },
    task => ({ ...task, state: 'landing', feature_work: { branch, action: 'finish', tip: start } }));
  await check(finish.id);
});

test('Context reuses a snapshot until the project changes', async t => {
  const { store, json } = await fixture(t, () => ({ workerEnabled: false }));
  store.close(); // Use the store's synchronous change events without duplicate watcher events.
  const task = await store.createTask('ibird-react', { title: 'Context history', request: '' });
  const readUsage = t.mock.method(store, 'readUsage');
  const readRuns = t.mock.method(store, 'readRuns');
  const path = '/api/projects/ibird-react/context';
  const first = await json(path);
  assert.equal(first.status, 200);
  assert.deepEqual(readRuns.mock.calls.map(call => call.arguments), [[task.id]]);
  const reads = readUsage.mock.callCount();
  assert.ok(reads > 0);
  assert.deepEqual(await json(path), first);
  assert.equal(readUsage.mock.callCount(), reads);
  await store.writeNote('ibird-react', 'cache-check.md', '# Cache check');
  const updated = await json(path);
  assert.ok(updated.data.note_activity.some((note: { file: string }) => note.file === 'cache-check.md'));
});

// Catches wrong routes/envelopes, non-persisted transitions, unsafe inputs and omitted records.

test('context API returns indices, proposals, decisions and skill settings with input validation', async t => {
  const { store, dir, json } = await fixture(t), repo = join(dir, 'context-repo'); await mkdir(repo);
  await store.writeProject({ ...await store.getProject('ibird-react'), repo });
  const rules = await json('/api/projects/ibird-react/rules', 'PUT', { managed: 'Keep edits small.' });
  assert.equal(rules.status, 200); assert.equal(rules.data.proposal.status, 'open');
  assert.equal((await json('/api/overview')).data.proposals[0].id, rules.data.proposal.id);
  const rejected = await json(`/api/proposals/${rules.data.proposal.id}/reject`, 'POST', {});
  assert.equal(rejected.data.proposal.status, 'rejected');
  assert.equal((await json(`/api/proposals/${rules.data.proposal.id}/approve`, 'POST', {})).status, 409);
  assert.equal((await json('/api/projects/ibird-react/proposals')).data.proposals.length, 1);
  const content = '---\nname: check-build\ndescription: Checks builds when editing code. Keywords build, verify.\n---\n## Goal\nCheck builds.\n## Steps\nUse the default check.\n## Gotchas\nChoose the target.\n## Verify\nThe check passes.\n';
  const created = await json('/api/projects/ibird-react/skills/check-build', 'PUT', { content });
  assert.equal(created.data.proposal.kind, 'skill-new');
  const approved = await json(`/api/proposals/${created.data.proposal.id}/approve`, 'POST', {});
  assert.equal(approved.data.proposal.status, 'applying');
  assert.equal((await store.getTask(approved.data.proposal.task)).proposal_id, created.data.proposal.id);
  await mkdir(join(store.root, 'skills/check-build'), { recursive: true });
  await writeFile(join(store.root, 'skills/check-build/SKILL.md'), content);
  assert.equal((await json('/api/projects/ibird-react/skills/check-build')).data.scope, 'shared');
  const saved = await json('/api/projects/ibird-react/skills/check-build', 'PUT', { content: content + 'More details.\n' });
  assert.equal(saved.data.skill.scope, 'shared');
  assert.equal((await json('/api/projects/ibird-react/skills/check-build/enabled', 'POST', { enabled: false })).data.enabled, false);
  assert.deepEqual((await store.getProject('ibird-react')).disabled_skills, ['check-build']);
  const context = (await json('/api/projects/ibird-react/context')).data;
  assert.equal(context.skills[0].enabled, false); assert.equal(context.rules.managed, ''); assert.equal(context.last_pass, null);
  assert.equal((await json('/api/projects/ibird-react/improve', 'POST', {})).data.started, true);
  assert.equal((await json('/api/projects/ibird-react/improve', 'POST', {})).status, 409);
  assert.equal((await json('/api/projects/ibird-react/skills/check-build/enabled', 'POST', { enabled: 'false' })).status, 400);
  assert.equal((await json('/api/projects/ibird-react/skills/check-build', 'PUT', { content: 'invalid' })).status, 400);
  assert.equal((await json('/api/projects/ibird-react/rules', 'PUT', { managed: Array(59).fill('x').join('\n') })).status, 400);
});

test('owner rule edits save directly without a proposal', async t => {
  const { store, dir, json } = await fixture(t), repo = join(dir, 'owner-repo');
  await mkdir(repo); await promisify(execFile)('git', ['init', '-q', '-b', 'main', repo]);
  await promisify(execFile)('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'Initial']);
  await store.writeProject({ ...await store.getProject('ibird-react'), repo, base: 'main' });
  const saved = await json('/api/projects/ibird-react', 'PUT', { rules: 'Run the project checks.' });
  assert.equal(saved.status, 200); assert.equal(saved.data.project.rules, 'Run the project checks.');
  assert.equal((await store.getProject('ibird-react')).rules, 'Run the project checks.');
  assert.deepEqual((await json('/api/projects/ibird-react/proposals')).data.proposals, []);
});

test('manual improve runs before the automatic threshold and reports its result', async t => {
  const { store, dir, json } = await fixture(t), repo = join(dir, 'improve-repo');
  await mkdir(repo);
  const git = (...args: string[]) => promisify(execFile)('git', ['-C', repo, ...args]);
  await git('init', '-q', '-b', 'main');
  await git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'Initial');
  await store.writeProject({ ...await store.getProject('ibird-react'), repo, base: 'main' });
  const settings = await store.readSettings();
  await store.writeSettings({ ...settings, worker: { executables: { claude: { command: process.execPath, args: [join(import.meta.dirname, 'fixtures', 'agent.mjs')] } } } });
  assert.equal((await json('/api/projects/ibird-react/context')).data.next_pass_reason, null);
  assert.equal((await json('/api/projects/ibird-react/improve', 'POST', {})).data.started, true);
  const duplicate = await json('/api/projects/ibird-react/improve', 'POST', {});
  assert.equal(duplicate.status, 409); assert.match(duplicate.data.error, /already/);
  const { ImprovementRunner } = await import('../src/worker/improvement.ts');
  const runner = new ImprovementRunner(store); t.after(() => runner.stop());
  await runner.pump(1);
  await Promise.all([...runner.active.values()].map(job => job.promise));
  const status = await json('/api/projects/ibird-react/improve');
  assert.equal(status.status, 200); assert.equal(status.data.running, false);
  assert.ok(status.data.last_started); assert.ok(status.data.last_finished >= status.data.last_started);
  assert.match(status.data.last_result, /1 note updated/);
  const [run] = await store.readUsage({ project: 'ibird-react' });
  assert.deepEqual(Object.keys(run.context_bytes ?? {}).sort(), ['map_index', 'notes_index', 'project_rules', 'shared_rules', 'skills_index']);
  assert.equal(status.data.tasks_since, 0);
  assert.equal((await json('/api/projects/ibird-react/improve', 'POST', {})).data.started, true);
});

test('improve GET reports the next automatic review and queued state', async t => {
  const { store, dir, json } = await fixture(t), repo = join(dir, 'status-repo'); await mkdir(repo);
  await store.writeProject({ ...await store.getProject('ibird-react'), repo });
  const before = await json('/api/projects/ibird-react/improve');
  assert.equal(before.status, 200);
  assert.deepEqual({ ...before.data, next_automatic: undefined }, { running: false, last_started: null, last_finished: null, last_result: null, tasks_since: 0, next_automatic: undefined });
  assert.equal(before.data.next_automatic.tasks_remaining, 10); assert.equal(before.data.next_automatic.due, false);
  assert.ok(Date.parse(before.data.next_automatic.at) > Date.now());
  await json('/api/projects/ibird-react/improve', 'POST', {});
  assert.equal((await json('/api/projects/ibird-react/improve')).data.running, true);
  assert.equal((await json('/api/projects/missing/improve')).status, 404);
});

test('research notes can be opened and saved through the Notes API', async t => {
  const { json } = await fixture(t);
  const path = '/api/notes/ibird-react/research%2F2026-11-16-answer.md';
  assert.equal((await json(path, 'PUT', { content: '# Research report' })).status, 200);
  assert.equal((await json(path)).data.content, '# Research report');
  assert.equal((await json(path, 'PUT', { content: '# Updated report' })).status, 200);
  assert.equal((await json(path)).data.content, '# Updated report');
  assert.ok((await json('/api/notes/ibird-react')).data.notes.some((note: { file: string }) => note.file === 'research/2026-11-16-answer.md'));
  assert.equal((await json('/api/notes/ibird-react/research%2Fnested%2Fanswer.md', 'PUT', { content: 'No' })).status, 404);
});

test('research proposals create ordinary tasks with reports and links in both directions', async t => {
  const { store, json } = await fixture(t);
  const creation = await json('/api/projects/ibird-react/tasks', 'POST', { title: 'Which answer?', request: 'Investigate', kind: 'research' });
  assert.equal(creation.status, 201);
  const { task } = creation.data;
  const report: import('../src/core/types.ts').ResearchReport = { question: 'Which answer?', short_answer: '42', findings: [{ title: 'Code', detail: 'Test expects 42', sources: [{ title: 'Test', path: 'answer.test.js' }] }], options: [], recommendation: 'Fix it', uncertain: [], flags: [], proposals: [{ title: 'Fix answer', request: 'Return 42', size: 'small', finding: 1 }, { title: 'Other', request: 'Other work', size: 'medium', finding: 1 }] };
  await store.writeNote('ibird-react', 'research/2026-11-16-answer.md', '# Research report');
  await store.updateTask(task.id, t => ({ ...t, state: 'ready', needs_you: true, research: { report, note: 'research/2026-11-16-answer.md' } }));
  const created = await json(`/api/tasks/${task.id}/research-tasks`, 'POST', { indexes: [0] });
  assert.equal(created.status, 200);
  assert.equal(created.data.tasks.length, 1);
  const child = created.data.tasks[0];
  assert.equal(child.from_research, task.id);
  assert.equal(child.backlog, true);
  assert.equal(child.kind, undefined);
  assert.equal(child.state, 'inbox');
  assert.match(child.request, /From research: Which answer/);
  await store.transition(child.id, 'start-planning');
  await store.transition(child.id, 'plan-ready');
  assert.equal((await store.getTask(child.id)).state, 'plan-ready');
  assert.equal((await store.readAttachment(child.id, 'research-report.md')).toString(), '# Research report');
  assert.deepEqual((await store.getTask(task.id)).research!.created, [child.id]);
  await json(`/api/tasks/${task.id}/seen`, 'POST');
  assert.equal((await store.getTask(task.id)).needs_you, false);
});

test('manual cleanup is refused when the worker is disabled', async t => {
  const { json, store } = await fixture(t, () => ({ workerEnabled: false }));
  const response = await json('/api/projects/ibird-react/cleanup', 'POST', {});
  assert.equal(response.status, 409);
  assert.match(response.data.error, /worker is disabled/);
  await assert.rejects(readFile(await store.path('cleanup.json')), { code: 'ENOENT' });
});

test('serves startup UI through checkout changes and refreshes it only for a UI-only update', async t => {
  const uiDir = await mkdtemp(join(tmpdir(), 'foreman-ui-'));
  t.after(() => rm(uiDir, { recursive: true, force: true }));
  await writeFile(join(uiDir, 'index.html'), '<script type="module" src="/assets/UI_VERSION/app.js"></script>');
  await writeFile(join(uiDir, 'app.js'), '// first version');
  let updater!: SelfUpdate;
  const { json, store, fetch, base, beforeClose } = await fixture(t, store => {
    updater = new SelfUpdate(store, { enabled: false });
    return { uiDir, workerEnabled: false, selfUpdate: updater };
  });
  const response = await json('/api/overview');
  assert.equal(response.status, 200);
  const version = response.data.ui_version;
  assert.match(version, /^[a-f0-9]{12}$/);
  const assetPath = '/assets/' + version + '/app.js';
  assert.ok((await (await fetch(base + '/')).text()).includes(assetPath));
  const asset = await fetch(base + assetPath, { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(asset.headers.get('content-encoding'), 'gzip');
  assert.equal(asset.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  assert.equal(gunzipSync(Buffer.from(await asset.arrayBuffer())).toString(), '// first version');
  const head = await fetch(base + assetPath, { method: 'HEAD', headers: { 'Accept-Encoding': 'gzip;q=0' } });
  assert.equal(head.headers.get('content-encoding'), null);
  assert.equal(await head.text(), '');
  const abort = new AbortController();
  beforeClose(() => abort.abort());
  const stream = await fetch(base + '/api/stream', { signal: abort.signal });
  const reader = stream.body!.getReader();
  await writeFile(join(uiDir, 'app.js'), '// next version');
  await writeFile(join(uiDir, 'index.html'), '<script type="module" src="/assets/UI_VERSION/app.js"></script><p>Next UI</p>');
  // A server update also writes this receipt, but the running UI must stay pinned.
  await writeFile(await store.path('self-update.json'), JSON.stringify({ state: 'restart-pending' }));
  store.changes.emit('change', { path: join(store.root, 'self-update.json') });
  assert.equal((await json('/api/overview')).data.ui_version, version);
  assert.equal(await (await fetch(base + assetPath)).text(), '// first version');
  assert.doesNotMatch(await (await fetch(base + '/usage')).text(), /Next UI/);

  updater.options.refreshUi!();
  const updatedVersion = (await json('/api/overview')).data.ui_version;
  assert.notEqual(updatedVersion, version);
  assert.equal(await (await fetch(base + assetPath)).text(), '// first version');
  assert.equal(await (await fetch(base + '/assets/' + updatedVersion + '/app.js')).text(), '// next version');
  const timeout = setTimeout(() => abort.abort(), 20000);
  try {
    const decoder = new TextDecoder(); let buffer = '';
    while (!buffer.includes(`event: overview\ndata: ${JSON.stringify({ ui_version: updatedVersion })}\n\n`)) {
      const chunk = await reader.read();
      assert.ok(!chunk.done);
      buffer += decoder.decode(chunk.value, { stream: true });
    }
  } finally { clearTimeout(timeout); abort.abort(); }
});

test('creating a feature branches from the remote base without moving the checkout', async t => {
  const { dir, store, json } = await fixture(t, () => ({ workerEnabled: false }));
  const repo = join(dir, 'feature-repo'), remote = join(dir, 'feature-origin.git');
  const run = promisify(execFile);
  const git = (...args: string[]) => run('git', ['-C', repo, ...args]);
  await run('git', ['init', '-q', '--bare', remote]);
  await run('git', ['init', '-q', '-b', 'main', repo]);
  const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'Test change');
  await git('remote', 'add', 'origin', remote);
  await commit();
  await git('push', 'origin', 'main');
  const base = (await git('rev-parse', 'HEAD')).stdout.trim();
  await commit();
  const local = (await git('rev-parse', 'HEAD')).stdout.trim();
  await store.writeProject({ ...await store.getProject('ibird-react'), repo, base: 'main' });

  const projectUrl = '/api/projects/ibird-react';
  const create = (name: string) => json(projectUrl + '/features', 'POST', { name });
  assert.equal((await create('Background Assets')).status, 201);
  assert.equal((await create('Background assets')).status, 409);
  const remoteHeads = (await git('ls-remote', '--heads', 'origin')).stdout.trim().split('\n').sort();
  assert.deepEqual(remoteHeads, [base + '\trefs/heads/feature/background-assets', base + '\trefs/heads/main']);
  assert.equal((await git('rev-parse', 'HEAD')).stdout.trim(), local);
  assert.equal((await git('branch', '--show-current')).stdout.trim(), 'main');
  assert.deepEqual((await json(projectUrl)).data.features, [
    { name: 'Background Assets', branch: 'feature/background-assets', state: 'open', ahead: 0, behind: 0 },
  ]);
});
