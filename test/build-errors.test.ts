import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, mkdir, lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fixture } from './server-fixture.ts';
import { buildProblems } from '../src/worker/build-errors.ts';
import { buildErrorHtml } from '../src/ui/build-errors.js';

test('merge conflicts hide build details while preparation failures keep them', async t => {
  const { store, json } = await fixture(t);
  const task = await store.createTask('ibird-react', { title: 'Merge conflict', request: 'Small change' });
  const stopped = await store.transition(task.id, 'stuck', "Couldn't merge: the latest main changed the same lines in a.js, and conflict markers remain in a.js.");
  assert.ok(stopped.ok);
  const response = await json(`/api/tasks/${task.id}/build`);
  assert.equal(response.status, 200);
  assert.equal(response.data.source, 'none');
  assert.equal(buildErrorHtml(stopped.task, response.data), '');
  await store.updateTask(task.id, task => ({ ...task, preparation: { log: 'preparation.log', error: 'Missing CocoaPods' } }));
  assert.equal((await json(`/api/tasks/${task.id}/build`)).data.source, 'preparation');
});

test('failed checks show failing lines and the full log without build diagnoses or actions', async t => {
  const { store, json } = await fixture(t);
  const task = await store.createTask('ibird-react', { title: 'Failed check', request: 'Small change' });
  const folder = dirname(await store.taskFile(task.id));
  const line = 'not ok 1 - Reinstall pods not found when the build folder is held by a leftover build';
  await mkdir(join(folder, 'runs/1'), { recursive: true });
  await writeFile(join(folder, 'runs/1/gate-check-0-0.log'), line);
  await store.updateTask(task.id, task => ({ ...task, gates: [{ key: 'check-0', name: 'Project check 1', why: 'Configured', status: 'failed', rounds: 0, detail: 'Test failed', log: '1/gate-check-0-0.log', command: 'true' }] }));
  const stopped = await store.transition(task.id, 'stuck');
  assert.ok(stopped.ok);
  const response = await json(`/api/tasks/${task.id}/build`);
  assert.equal(response.status, 200);
  assert.equal(response.data.source, 'check');
  assert.deepEqual(response.data.diagnoses, []);
  const html = buildErrorHtml(stopped.task, response.data);
  assert.ok(html.includes(line));
  assert.match(html, /build-full-log/);
  assert.doesNotMatch(html, /data-build-repair|data-build-diagnose|data-build-copy="commands"|build-terminal|build-preparation|Agent diagnosis/);
  assert.doesNotMatch(html, /CocoaPods/);
});

test('cause matching can be disabled without losing error lines', () => {
  const output = 'error: missing CocoaPods; database is locked';
  const result = buildProblems(output, '', false);
  assert.deepEqual(result.diagnoses, []);
  assert.deepEqual(result.errors, [output]);
  assert.deepEqual(buildProblems(output).diagnoses.map(cause => cause.id), ['pods', 'leftover']);
  assert.deepEqual(buildProblems(`missing CocoaPods\nCocoaPods changed tracked files in this task's copy: ios/Podfile.lock.`).diagnoses.map(cause => cause.id), ['podfile-lock']);
});

test('a CocoaPods resolver conflict drops only the reinstall diagnosis for missing Pods', () => {
  const snapshot = 'missing CocoaPods\nCocoaPods could not find compatible versions for pod "PostHog":\n  In snapshot (Podfile.lock):\n    PostHog (= 3.92.7)';
  for (const output of [snapshot, ...['incompatible ranges', 'deployment target', 'CDN outage', 'conflict could not be verified', 'lockfile pin'].map(kind => 'missing CocoaPods\nCocoaPods ' + kind)]) {
    assert.deepEqual(buildProblems(output).diagnoses.flatMap(cause => cause.fixes), ['build']);
  }
  const missing = "cannot find 'NativeBridge' in scope node_modules/example/ios/Bridge.swift";
  assert.ok(buildProblems(missing).diagnoses.some(cause => cause.id === 'pods-not-installed' && cause.fixes.includes('pods')));
});

test('build errors keep the first evidence and diagnose pods, locks, nested clients and unknown failures', () => {
  for (const [line, cause] of [
    ["ios/App.xcodeproj:12: error: Unable to open base configuration reference file 'Pods/Target Support Files/Pods-App/Pods-App.debug.xcconfig'", 'pods'],
    ['error: unable to attach DB: build.db: database is locked', 'leftover'],
    ['sh: react-scripts: command not found', 'nested-package'],
    ['src/foo.cc:17: error: unexpected purple widget', 'unknown'],
    ["TS2304: Cannot find name 'x'.", 'unknown'],
    ['timed out awaiting tools/call after 300s', 'unknown'],
  ]) {
    const result = buildProblems(`Preparing\n${line}\nBuild failed`, 'cd client && npm run build');
    assert.equal(result.errors[0], line);
    assert.equal(result.diagnoses[0].id, cause);
  }
});

test('diagnose endpoint supplies log, errors, preparation and diff as text to one read-only stub', async t => {
  const { store, dir, json } = await fixture(t);
  const project = await store.getProject('ibird-react');
  await store.writeProject({ ...project, checks: [], try: [{ name: 'web', full: 'cd client && npm run build' }] });
  const task = await store.createTask(project.id, { title: 'Build failed', request: 'Small change' });
  const folder = dirname(await store.taskFile(task.id));
  await writeFile(join(folder, 'try.log'), 'first real error: unable to open base configuration\n');
  await writeFile(join(folder, 'preparation.log'), 'Prepared fixture packages\n');
  await store.updateTask(task.id, t => ({ ...t, trying: { since: new Date().toISOString(), running: false, output: 'tail', target: 'web', mode: 'full', reason: 'Build failed', exit: 1, command: 'cd client && npm run build', log: 'try.log' } }));
  assert.ok((await store.transition(task.id, 'stuck', 'Build failed.')).ok);
  const stub = join(dir, 'diagnose.mjs');
  await writeFile(stub, `let p='';for await(const c of process.stdin)p+=c;if(!p.includes('READ ONLY')||!p.includes('unable to open base configuration')||!p.includes('Prepared fixture packages')||!p.includes('Task diff as text:')||!process.argv.some(x=>x.includes('read-only')))process.exit(3);console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({cause:'Missing pods',evidence:['unable to open base configuration'],fixes:['pod install']})}}));console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:5,output_tokens:3}}));`);
  const settings = await store.readSettings();
  await store.writeSettings({ ...settings, model_rules: { plan: { agent: 'codex', model: '' } }, worker: { executables: { codex: { command: process.execPath, args: ['--import', new URL('./fixtures/provider-status.mjs', import.meta.url).href, stub] } } } });
  const response = await json(`/api/tasks/${task.id}/build/diagnose`, 'POST', {});
  assert.equal(response.status, 200, JSON.stringify(response.data));
  assert.equal(response.data.cause, 'Missing pods');
  assert.equal((await store.readUsage()).filter(u => u.task === `diagnose:${project.id}`).length, 1);
  const problem = await json(`/api/tasks/${task.id}/build`);
  assert.match(problem.data.log, /unable to open base configuration/);
  assert.match(problem.data.commands, /cd /);
});

test('legacy recovery protects the checkout and check repair reruns the current check without coding', async t => {
  const { store, dir, json, beforeClose } = await fixture(t);
  const { execFileSync } = await import('node:child_process');
  const repo = join(dir, 'repo');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  await mkdir(repo); git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test'); git(repo, 'config', 'user.email', 'test@localhost');
  await writeFile(join(repo, 'answer.js'), 'base'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'Base');
  const project = await store.getProject('ibird-react');
  // changedFiles now starts at the fork point with project.base, not the saved task.base.
  await store.writeProject({ ...project, repo, base: 'main', setup: '', checks: [], gates: {}, try: [{ name: 'web', full: 'printf server' }] });
  const base = git(repo, 'rev-parse', 'HEAD');
  const task = await store.createTask(project.id, { title: 'Legacy build', request: 'Answer' });
  const tree = join(dir, 'tree'), branch = `foreman/${task.id}`;
  git(repo, 'worktree', 'add', '-qb', branch, tree);
  await writeFile(join(tree, 'answer.js'), 'changed');
  await store.updateTask(task.id, task => ({ ...task, size: 'small', base, branch, worktree: repo, result: '### Build blocked: implemented, not verified' }));
  assert.ok((await store.transition(task.id, 'stuck', 'Build blocked at xcodebuild: timed out.')).ok);
  assert.equal((await json(`/api/tasks/${task.id}/build/finish`, 'POST', {})).status, 409);
  await store.updateTask(task.id, task => ({ ...task, worktree: tree }));
  const finished = await json(`/api/tasks/${task.id}/build/finish`, 'POST', {});
  assert.equal(finished.status, 200, JSON.stringify(finished.data));
  assert.equal(finished.data.task.state, 'ready'); assert.equal(finished.data.task.device_check, true);
  assert.equal(git(repo, 'show', 'main:answer.js'), 'base');
  const folder = dirname(await store.taskFile(task.id));
  await mkdir(join(folder, 'runs/1'), { recursive: true });
  await writeFile(join(folder, 'runs/1/gate-check-0-0.log'), 'current-error: react-scripts: command not found');
  await writeFile(join(folder, 'try.log'), 'old-error: database is locked');
  await store.writeProject({ ...await store.getProject(project.id), checks: ['true'] });
  await store.updateTask(task.id, task => ({ ...task, trying: { since: '2020-01-01T00:00:00Z', running: false, output: 'old-error', exit: 1, target: 'web', mode: 'full', reason: 'Old error', log: 'try.log', command: 'printf server' }, gates: [{ key: 'check-0', name: 'Project check 1', why: 'Configured', status: 'failed', rounds: 0, detail: 'current-error', log: '1/gate-check-0-0.log', command: 'true' }] }));
  assert.ok((await store.transition(task.id, 'stuck', "The check itself couldn't run: react-scripts.")).ok);
  await store.appendEvent(task.id, { t: new Date().toISOString(), type: 'gate-started', text: 'Current check', data: {} });
  const details = (await json(`/api/tasks/${task.id}/build`)).data;
  assert.equal(details.source, 'check'); assert.match(details.log, /current-error/); assert.doesNotMatch(details.log, /old-error/);
  const repaired = await json(`/api/tasks/${task.id}/build/repair`, 'POST', { action: 'build' });
  assert.equal(repaired.status, 200); assert.equal(repaired.data.task.state, 'checking');
  const { Worker } = await import('../src/worker/index.ts');
  const settings = await store.readSettings();
  await store.writeSettings({ ...settings, worker: { poll_ms: 25, stagger_ms: 0, executables: { codex: { command: '/usr/bin/false' }, claude: { command: '/usr/bin/false' } } } });
  const worker = new Worker(store); beforeClose(() => worker.stop()); await worker.start();
  for (let i = 0; i < 200 && (await store.getTask(task.id)).state !== 'ready'; i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal((await store.getTask(task.id)).state, 'ready', JSON.stringify({ task: await store.getTask(task.id), events: await store.readEvents(task.id) }));
  assert.equal((await store.readRuns(task.id)).length, 0);
});

test('finishing without the agent build leaves unreadable shared files out of the commit', async t => {
  const { store, dir, json } = await fixture(t);
  const { execFileSync } = await import('node:child_process');
  const repo = join(dir, 'repo');
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  await mkdir(repo); git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost');
  git('config', 'core.excludesFile', '/dev/null');
  await mkdir(join(repo, 'app'));
  await writeFile(join(repo, 'app/answer.js'), 'base'); git('add', '.'); git('commit', '-qm', 'Base');
  const project = await store.getProject('ibird-react');
  await store.writeProject({ ...project, repo, subdir: 'app', base: 'main', setup: '', checks: [], gates: {}, share: ['inputs'] });
  const base = git('rev-parse', 'HEAD');
  const task = await store.createTask(project.id, { title: 'Legacy build', request: 'Answer' });
  const tree = join(dir, 'tree'), branch = `foreman/${task.id}`;
  git('worktree', 'add', '-qb', branch, tree);
  const inherited = 'app/inputs/.env.example';
  await mkdir(join(repo, 'app/inputs'));
  await writeFile(join(repo, inherited), 'incoming fixture\n');
  git('add', '-f', inherited);
  git('commit', '-qm', 'Add incoming shared file');
  git('-C', tree, 'merge', '--no-commit', '--no-ff', 'main');
  await writeFile(join(tree, 'app/answer.js'), 'changed');
  const env = join(tree, 'app/inputs/.env');
  await writeFile(env, 'dummy fixture');
  await store.updateTask(task.id, task => ({ ...task, size: 'small', base, branch, worktree: tree, result: '### Build blocked: implemented, not verified' }));
  assert.ok((await store.transition(task.id, 'stuck', 'Build blocked at xcodebuild: timed out.')).ok);
  const finished = await json(`/api/tasks/${task.id}/build/finish`, 'POST', {});
  assert.equal(finished.status, 200, JSON.stringify(finished.data));
  assert.equal(git('diff', '--name-only', 'main', branch), 'app/answer.js');
  assert.equal(git('show', `${branch}:${inherited}`), 'incoming fixture');
  await assert.rejects(lstat(env), { code: 'ENOENT' });
  assert.ok((await store.readEvents(task.id)).some(event =>
    event.type === 'share' && event.text === 'Removed inputs/.env from the task copy because agents may not read it.'));
});
