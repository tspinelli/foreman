import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { writeFile, readFile, readdir, rm, chmod, mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Gate, Task } from '../src/core/types.ts';
import { shellQuote } from '../src/core/files.ts';
import { normaliseReason, stuckReason } from '../src/core/stuck-reasons.ts';
import { landingNetworkRecovered, networkErrorLine, taskStop, waitingForLandingNetwork } from '../src/core/task-stop.ts';
import { transition } from '../src/core/transitions.ts';
import { mergeReviewDiff } from '../src/server/diff.ts';
import { pushProblem } from '../src/worker/build-errors.ts';
import { Interrupted, landBatch } from '../src/worker/landing.ts';
import { problemLines, type Context } from '../src/worker/index.ts';
import { buildDetails } from '../src/server/builds.ts';
import { reworkReport } from '../src/server/rework.ts';
import { taskSummary } from '../src/server/task-summary.ts';
import { stopActions } from '../src/ui/stop-actions.js';
import { landingChecks } from '../src/worker/landing-checks.ts';
import { ownChange } from '../src/worker/acceptance.ts';
import { fixture, until } from './worker-fixture.ts';

for (const message of [
  'Could not resolve host: github.com',
  'Failed to connect to github.com port 443 after 100 ms: Could not connect to server',
  'EAI_AGAIN',
  'Temporary failure in name resolution',
]) test(`landing recognizes ${message} as a network hiccup`, () => {
  const diagnostic = `fatal: ${message}`;
  assert.equal(networkErrorLine(`To origin\n${diagnostic}\nfatal: request failed`), diagnostic);
  assert.equal(stuckReason(`Couldn't merge: ${diagnostic}`).key, 'network');
  assert.equal(stuckReason(`The push was rejected: ${diagnostic}`).key, 'network');
});

test('scenario: landing backs off twice on a network failure and reports recovery', async t => {
  const f = await fixture(t);
  const remote = join(f.root, 'remote.git'), upload = join(f.root, 'offline-upload-pack');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote);
  f.git('push', '-q', '-u', 'origin', 'main');
  await f.store.writeProject({ ...await f.store.getProject('trial'), base: 'main', checks: [] });
  const base = f.git('rev-parse', 'HEAD'), branch = f.task.id, worktree = join(f.root, 'worktrees', branch);
  f.git('worktree', 'add', '-qb', branch, worktree, base);
  await writeFile(join(worktree, 'answer.js'), 'export const answer = 42;\n');
  f.git('-C', worktree, 'commit', '-qam', 'Fix answer');
  await writeFile(upload, "#!/bin/sh\necho 'fatal: Could not resolve host: github.com' >&2\nexit 1\n", { mode: 0o755 });
  f.git('config', 'remote.origin.uploadpack', upload);
  await f.store.updateTask(f.task.id, task => ({ ...task, state: 'ready', base, branch, worktree, reviewed_change: { id: 'fixture', head: f.git('-C', worktree, 'rev-parse', 'HEAD') } }));
  assert.ok((await f.store.transition(f.task.id, 'accept')).ok);
  await f.start();
  for (const [index, delay] of [30_000, 180_000].entries()) {
    const attempts = index + 1;
    const task = await until(async () => {
      const current = await f.store.getTask(f.task.id);
      return current.worker?.landing_network_retry?.attempts === attempts && current;
    }, 15_000);
    const history = await f.store.readEvents(f.task.id);
    const retries = history.filter(event => event.data.landing_network === true);
    const at = task.worker.landing_network_retry.at;
    assert.equal(retries.length, attempts);
    assert.equal(at, Date.parse(retries.at(-1)!.t) + delay);
    assert.equal(waitingForLandingNetwork(task, at - 1), true);
    assert.equal(waitingForLandingNetwork(task, at), false);
    assert.equal(task.needs_you, false);
    assert.equal(task.worker.spent_ms, 0);
    if (attempts === 2) {
      const stop = transition(task, 'stuck', "Couldn't merge: Could not resolve host: github.com");
      assert.ok(stop.ok);
      const exhausted = taskStop(task, stop, history);
      assert.equal(exhausted.event.type, 'stuck');
      assert.equal(exhausted.task.needs_you, true);
      assert.match(exhausted.task.needs_you_reason, /after two retries/);
      f.git('config', '--unset', 'remote.origin.uploadpack');
    }
    await f.store.updateTask(f.task.id, current => {
      current.worker!.landing_network_retry!.at = Date.now();
      return current;
    });
  }
  const done = await f.state('done', 15_000);
  assert.equal(done.worker?.landing_network_retry, undefined);
  assert.ok((await f.store.readEvents(f.task.id)).some(event => event.type === 'done' && event.text === landingNetworkRecovered));
});

for (const edit of ['commit', 'staged change']) test(`scenario: landing stops a ${edit} added after review`, async t => {
  const f = await fixture(t);
  await f.start();
  const ready = await f.state('ready');
  await writeFile(join(ready.worktree, 'extra.txt'), 'Not reviewed.\n');
  f.git('-C', ready.worktree, 'add', 'extra.txt');
  if (edit === 'commit') f.git('-C', ready.worktree, 'commit', '-qm', 'Extra work');
  assert.ok((await f.store.transition(ready.id, 'accept')).ok);
  const stopped = await f.state('stuck');
  assert.match(stopped.needs_you_reason, edit === 'commit' ? /different commit/ : /staged or uncommitted/);
  assert.match(stopped.needs_you_reason, /Try again/);
  assert.ok((await f.store.transition(ready.id, 'retry')).ok);
  const checked = await f.state('ready');
  assert.equal(checked.accepted_change, undefined);
  assert.notEqual(checked.reviewed_change.head, ready.reviewed_change.head);
  assert.equal(f.git('-C', ready.worktree, 'show', 'HEAD:extra.txt'), 'Not reviewed.');
  assert.ok((await f.store.transition(ready.id, 'accept')).ok);
  await f.state('done');
});

test('scenario: accepting a Ready task without a reviewed commit requires fresh checks', async t => {
  const f = await fixture(t);
  await f.start();
  const ready = await f.state('ready');
  await f.store.updateTask(ready.id, task => ({ ...task, reviewed_change: undefined }));
  assert.ok((await f.store.transition(ready.id, 'accept')).ok);
  const stopped = await f.state('stuck');
  assert.match(stopped.needs_you_reason, /no record of the reviewed commit.*Try again/);
  assert.ok((await f.store.transition(ready.id, 'retry')).ok);
  const checked = await f.state('ready');
  assert.equal(checked.reviewed_change.head, ready.reviewed_change.head);
  assert.ok((await f.store.transition(ready.id, 'accept')).ok);
  await f.state('done');
});

test('landing merges newer work, checks and pushes to a bare remote without changing the owner checkout', async t => {
  const f = await fixture(t);
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [], gates: { tests: `${process.execPath} --test answer.test.js` } });
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await f.start(); const ready = await f.state('ready');
  await writeFile(join(f.repo, 'newer.txt'), 'Newer work.\n'); f.git('add', '.'); f.git('commit', '-qm', 'Newer work'); f.git('push', '-q');
  const ownerHead = f.git('rev-parse', 'HEAD');
  await writeFile(join(f.repo, 'answer.js'), 'Uncommitted owner work.\n');
  const accepted = await f.store.transition(f.task.id, 'accept', undefined, undefined, { build: '104' });
  assert.ok(accepted.ok); if (accepted.ok) assert.equal(accepted.task.state, 'landing');
  await f.state('done');
  assert.equal(execFileSync('git', ['--git-dir', remote, 'show', 'main:answer.js'], { encoding: 'utf8' }).trim(), 'export const answer = 42;');
  assert.equal(execFileSync('git', ['--git-dir', remote, 'show', 'main:newer.txt'], { encoding: 'utf8' }).trim(), 'Newer work.');
  assert.equal(f.git('rev-parse', 'HEAD'), ownerHead); assert.equal(await readFile(join(f.repo, 'answer.js'), 'utf8'), 'Uncommitted owner work.\n');
  assert.equal((await f.store.getTask(f.task.id)).build, '104'); assert.equal((await f.store.getProject('trial')).last_build, '104');
  const events = await f.store.readEvents(f.task.id);
  assert.equal(events.filter(e => e.type === 'check-passed' && e.data.gate !== 'secrets').length, 2);
  assert.ok(events.some(e => e.text === 'Merging with the latest main.')); assert.ok(events.some(e => e.text === 'Pushed to main.'));
  assert.ok(f.git('branch', '--list', ready.branch));
});

test('scenario: landing waits on the Mac when Node is missing at push preflight', async t => {
  const f = await fixture(t);
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote);
  f.git('push', '-q', '-u', 'origin', 'main');
  await f.start();
  await f.state('ready');

  const node = process.execPath;
  const appendEvent = f.store.appendEvent.bind(f.store);
  t.mock.method(f.store, 'appendEvent', async (...args: Parameters<typeof appendEvent>) => {
    await appendEvent(...args);
    // Leave Node available through fetch, merge and checks.
    if (args[1].data.gate === 'secrets') process.execPath = join(f.root, 'missing-node');
  });
  try {
    assert.ok((await f.store.transition(f.task.id, 'accept')).ok);
    const waiting = await until(async () => {
      const task = await f.store.getTask(f.task.id);
      return (task.worker?.environment || task.state === 'stuck') && task;
    }, 15_000);
    assert.equal(waiting.state, 'landing');
    assert.match(waiting.worker?.environment?.message ?? '', /cannot run Node/);
    assert.equal(f.git('--git-dir', remote, 'rev-parse', 'main'), f.git('rev-parse', 'main'));
  } finally {
    process.execPath = node;
  }
});

// These scenarios add fixture files to the reviewed change to exercise later landing checks.
async function reviewFixture(f: Awaited<ReturnType<typeof fixture>>, ready: Task) {
  const { id, head } = await ownChange(ready.worktree!, ready.base!, new AbortController().signal);
  await f.store.updateTask(ready.id, task => ({ ...task, reviewed_change: { id, head } }));
}

async function secretsLanding(t: TestContext, request?: string, withRemote = true, change: 'committed' | 'staged' = 'committed') {
  const previousCache = process.env.FOREMAN_CACHE, previousScanner = process.env.FOREMAN_GITLEAKS;
  const cache = await mkdtemp(join(tmpdir(), 'foreman-landing-cache-'));
  process.env.FOREMAN_CACHE = cache;
  t.after(async () => {
    if (previousCache === undefined) delete process.env.FOREMAN_CACHE;
    else process.env.FOREMAN_CACHE = previousCache;
    if (previousScanner === undefined) delete process.env.FOREMAN_GITLEAKS;
    else process.env.FOREMAN_GITLEAKS = previousScanner;
    await rm(cache, { recursive: true, force: true }).catch(error => { if (error.code !== 'EPERM') throw error; });
  });
  const f = await fixture(t, request);
  const remote = join(f.root, 'remote.git'), fake = join(f.root, 'fake-gitleaks');
  if (withRemote) {
    execFileSync('git', ['init', '-q', '--bare', remote]);
    f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  }
  const marker = 'not-a-real-secret';
  const finding = { rule: 'example-rule', file: 'keys.txt', line: 2 };
  const report = JSON.stringify([{ RuleID: finding.rule, File: finding.file, StartLine: finding.line, Secret: marker, Match: marker }]);
  await writeFile(fake, `#!/bin/sh
while [ "$#" -gt 0 ]; do
  case "$1" in
    --log-opts=*) revisions="\${1#--log-opts=}" ;;
    --report-path) path="$2"; shift ;;
  esac
  shift
done
if git log -p $revisions -- keys.txt | grep -q '^+${marker}$'; then
  printf '%s\\n' '${report}' > "$path"
else
  printf '[]\\n' > "$path"
fi
`, { mode: 0o700 });
  process.env.FOREMAN_GITLEAKS = fake;
  const base = f.git('rev-parse', 'main');
  await f.start();
  const ready = await f.state('ready');
  if (change === 'committed') {
    await writeFile(join(ready.worktree, finding.file), '\n' + marker + '\n');
    f.git('-C', ready.worktree, 'add', finding.file);
    f.git('-C', ready.worktree, 'commit', '-qm', 'Add a scanner fixture');
    await reviewFixture(f, ready);
  } else {
    // Pass the initial review check, then stage a file after the scanner writes its report.
    await writeFile(fake, `cd ${shellQuote(ready.worktree)} || exit 1
printf '\\n%s\\n' '${marker}' > ${finding.file}
git add ${finding.file}
`, { flag: 'a' });
  }
  assert.ok((await f.store.transition(f.task.id, 'accept')).ok);
  const stuck = await f.state('stuck');
  return { f, base, stuck, finding };
}

test('landing refuses staged changes outside the secrets scan', async t => {
  const { f, base, stuck, finding } = await secretsLanding(t, undefined, true, 'staged');
  assert.match(stuck.needs_you_reason, /staged changes outside the secrets scan/);
  assert.equal(f.git('-C', stuck.worktree, 'diff', '--cached', '--name-only'), finding.file);
  assert.equal(f.git('--git-dir', join(f.root, 'remote.git'), 'rev-parse', 'main'), base);
});

test('scenario: a secret found at landing stops the task, allow once lands it and send back queues coding', async t => {
  const { f, base, stuck, finding } = await secretsLanding(t);
  assert.match(stuck.needs_you_reason, /^Secrets found before landing: keys\.txt line 2 \(example-rule\)/);
  assert.deepEqual(stuck.secrets?.found, [finding]);
  assert.equal(stuck.gates?.find((gate: Gate) => gate.key === 'secrets')?.status, 'failed');
  assert.equal(f.git('rev-parse', 'origin/main'), base);
  const [sendBack, allow] = stopActions(taskSummary(stuck), () => ({}))!;
  assert.equal(sendBack.label, 'Ask for changes');
  assert.equal(sendBack.action, 'retry');
  assert.ok('answer' in sendBack && typeof sendBack.answer === 'string');
  const retry = transition(stuck, 'retry', sendBack.answer);
  assert.ok(retry.ok);
  assert.equal(retry.task.state, 'queued');
  assert.equal(retry.task.landing, undefined);
  assert.equal(retry.task.secrets?.found, undefined);
  assert.match(retry.task.owner_notes, /Remove the flagged values.*\n\nkeys\.txt line 2 \(example-rule\)/);
  assert.equal(allow.label, 'Not a secret: allow this once');
  assert.equal(allow.action, 'accept-anyway');
  assert.doesNotMatch(await readFile(await f.store.taskFile(stuck.id), 'utf8'), /not-a-real-secret/);
  assert.ok((await f.store.transition(stuck.id, 'accept-anyway')).ok);
  const done = await f.state('done');
  assert.deepEqual(done.secrets, { allowed: [{ rule: finding.rule, file: finding.file }] });
  const gate = done.gates?.find((g: Gate) => g.key === 'secrets');
  assert.equal(gate?.status, 'passed');
  assert.match(gate?.detail ?? '', /^Allowed once by you/);
  assert.doesNotMatch(JSON.stringify(await f.store.readEvents(stuck.id)), /not-a-real-secret/);
  assert.notEqual(f.git('rev-parse', 'origin/main'), base);
});

for (const withRemote of [true, false]) test(`scenario: removing a flagged value after send-back lands without a waiver ${withRemote ? 'with' : 'without'} a remote`, async t => {
  const { f, base, stuck, finding } = await secretsLanding(t, 'Secrets send-back fixture', withRemote);
  const flagged = f.git('-C', stuck.worktree, 'rev-parse', 'HEAD');
  assert.deepEqual(stuck.secrets?.found, [finding]);
  const [sendBack] = stopActions(taskSummary(stuck), () => ({}))!;
  assert.ok('answer' in sendBack && typeof sendBack.answer === 'string');
  assert.ok((await f.store.transition(stuck.id, 'retry', sendBack.answer)).ok);
  const ready = await f.state('ready');
  assert.equal(existsSync(join(ready.worktree, finding.file)), false);
  assert.ok(f.git('-C', ready.worktree, 'rev-list', `${base}..HEAD`).split('\n').includes(flagged));
  assert.ok((await f.store.transition(stuck.id, 'accept')).ok);
  const done = await f.state('done');
  assert.equal(done.secrets?.allowed, undefined);
  assert.equal(done.gates?.find((gate: Gate) => gate.key === 'secrets')?.status, 'passed');
  assert.equal(f.git('rev-list', `${base}..${done.landed_commit}`), done.landed_commit);
  assert.equal(f.git('diff', '--name-only', base, done.landed_commit), 'answer.js');
  if (withRemote) assert.equal(f.git('rev-parse', 'origin/main'), done.landed_commit);
});

test('scenario: a withheld shared file committed then untracked lands as one clean commit', async t => {
  const f = await fixture(t, 'Fix answer.js', true), file = '.fake-withheld.txt';
  await writeFile(join(f.repo, file), 'Fixture only\n');
  await f.store.writeProject({ ...await f.store.getProject('trial'), share: [file], share_agents: { [file]: false } });
  await f.start();
  const ready = await f.state('ready');
  const git = (...args: string[]) => f.git('-C', ready.worktree, ...args);
  await writeFile(join(ready.worktree, file), 'Fixture only\n');
  git('add', '-f', file);
  git('commit', '-qm', 'Track the withheld fixture');
  await reviewFixture(f, ready);
  assert.ok((await f.store.transition(ready.id, 'accept')).ok);
  const stopped = await until(async () => {
    const task = await f.store.getTask(ready.id);
    return ['stuck', 'done'].includes(task.state) && task;
  });
  assert.equal(stopped.state, 'stuck', stopped.needs_you_reason);
  assert.equal(stuckReason(stopped.needs_you_reason).key, 'withheld-tracked');

  git('rm', '--cached', file);
  git('commit', '-qm', 'Untrack the withheld fixture');
  assert.ok((await f.store.transition(ready.id, 'retry')).ok);
  const done = await f.state('done');
  assert.equal(f.git('rev-list', `${ready.base}..${done.landed_commit}`), done.landed_commit);
  assert.equal(f.git('diff', '--name-only', ready.base, done.landed_commit), 'answer.js');
  assert.equal(f.git('log', '--all', '--format=%H', '--', file), '');
});

test('scenario: landing preserves base files that are withheld from agents but not shared', async t => {
  const f = await fixture(t), file = 'private-fixture.txt', nested = 'assets/.env.example';
  await mkdir(join(f.repo, 'assets'));
  for (const path of [file, nested, 'assets/.fake-shared.txt']) await writeFile(join(f.repo, path), 'Fixture only\n');
  f.git('add', file, nested);
  f.git('commit', '-qm', 'Track project fixtures on the base');
  await f.store.writeProject({ ...await f.store.getProject('trial'), share: ['assets'], share_agents: { [file]: false } });
  const base = f.git('rev-parse', 'HEAD'), branch = f.task.id, worktree = join(f.root, 'worktrees', branch);
  f.git('worktree', 'add', '-qb', branch, worktree, base);
  await writeFile(join(worktree, 'answer.js'), 'export const answer = 42;\n');
  f.git('-C', worktree, 'commit', '-qam', 'Fix answer');
  await f.store.updateTask(f.task.id, task => ({ ...task, state: 'ready', base, branch, worktree, reviewed_change: { id: 'fixture', head: f.git('-C', worktree, 'rev-parse', 'HEAD') } }));
  assert.ok((await f.store.transition(f.task.id, 'accept')).ok);
  await f.start();
  const done = await f.state('done');
  assert.equal(f.git('diff', '--name-only', base, done.landed_commit), 'answer.js');
});

test('scenario: landing tells you to restore a base-tracked withheld file the task edited', async t => {
  const f = await fixture(t), file = 'assets/.env.example';
  await mkdir(join(f.repo, 'assets'));
  await writeFile(join(f.repo, file), 'Base fixture\n');
  await writeFile(join(f.repo, 'assets/.fake-shared.txt'), 'Shared fixture\n');
  f.git('add', file);
  f.git('commit', '-qm', 'Track shared fixture on the base');
  await f.store.writeProject({ ...await f.store.getProject('trial'), share: ['assets'] });
  const base = f.git('rev-parse', 'HEAD'), branch = f.task.id, worktree = join(f.root, 'worktrees', branch);
  f.git('worktree', 'add', '-qb', branch, worktree, base);
  await writeFile(join(worktree, file), 'Task fixture\n');
  f.git('-C', worktree, 'commit', '-qam', 'Edit the withheld fixture');
  await f.store.updateTask(f.task.id, task => ({ ...task, state: 'ready', base, branch, worktree, reviewed_change: { id: 'fixture', head: f.git('-C', worktree, 'rev-parse', 'HEAD') } }));
  assert.ok((await f.store.transition(f.task.id, 'accept')).ok);
  await f.start();
  const stopped = await f.state('stuck');
  assert.equal(stuckReason(stopped.needs_you_reason).key, 'withheld-tracked');
  assert.match(stopped.needs_you_reason, /tracked on the base branch.*restore the base version/);
  assert.ok(stopped.needs_you_reason.includes(`':(top,literal)${file}'`));
  assert.doesNotMatch(stopped.needs_you_reason, /Remove it from the task's commits/);
});

for (const mode of ['passes', 'fails', 'conflicts', 'known baseline failure', 'extra commit', 'push refused', 'copy changed after checks'] as const) test(`scenario: landing batch ${mode}`, async t => {
  const f = await fixture(t);
  const remote = join(f.root, 'remote.git'), runs = join(f.root, 'check-runs');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  if (mode === 'known baseline failure') {
    await writeFile(join(f.repo, 'broken.txt'), 'Already failing on main\n');
    f.git('add', 'broken.txt'); f.git('commit', '-qm', 'Existing failure'); f.git('push', '-q');
  }
  const base = f.git('rev-parse', 'HEAD');
  const report = `require('node:fs').appendFileSync(${JSON.stringify(runs)}, 'check\\n'); if (require('node:fs').existsSync('broken.txt')) { console.error('FAIL broken example'); process.exitCode = 1; }`;
  await f.store.writeProject({ ...await f.store.getProject('trial'), base: 'main', checks: [`${process.execPath} -e '${report.replaceAll("'", "'\\''")}'`] });
  const tasks = [f.task, await f.store.createTask('trial', { title: 'Second change', request: 'merge-markers-left' }), await f.store.createTask('trial', { title: 'Third change', request: 'Add an independent file' })];
  for (const [i, task] of tasks.entries()) {
    const branch = task.id, worktree = join(f.root, 'worktrees', 'trial', branch);
    f.git('worktree', 'add', '-qb', branch, worktree, base);
    const file = i === 1 && mode === 'fails' ? 'broken.txt' : i < 2 && mode === 'conflicts' ? 'answer.js' : `change-${i}.txt`;
    await writeFile(join(worktree, file), `Change ${i}\n`);
    f.git('-C', worktree, 'add', file); f.git('-C', worktree, 'commit', '-qm', task.title);
    const { id, head } = await ownChange(worktree, base, new AbortController().signal);
    await f.store.updateTask(task.id, current => ({ ...current, state: 'ready', base, branch, worktree, reviewed_change: { id, head } }));
    if (mode === 'extra commit' && i === 2) f.git('-C', worktree, 'commit', '--allow-empty', '-qm', 'Unreviewed');
    assert.ok((await f.store.transition(task.id, 'accept')).ok);
  }
  if (mode === 'push refused' || mode === 'copy changed after checks') {
    // Run one attempt at a time so the worker cannot retry before we inspect the receipts.
    const task = () => f.store.getTask(f.task.id);
    const ctx = { id: f.task.id, controller: new AbortController() } as Context;
    const last = (await f.store.getTask(tasks[2].id)).worktree!;
    const hook = join(remote, 'hooks', 'pre-receive');
    if (mode === 'push refused') await writeFile(hook, '#!/bin/sh\ntouch refused\nexit 1\n', { mode: 0o755 });
    const host: Parameters<typeof landBatch>[0] = {
      store: f.store, active: new Map(), chats: new Map(), recovering: new Set(), task,
      move: async (_, __, note) => assert.fail(note),
      checks: async () => [{ gate: 'tests', command: 'true', exit: 0, output: '' }],
      event: async id => {
        if (mode === 'copy changed after checks' && id === tasks[2].id) await writeFile(join(last, 'late.txt'), 'Keep this');
      },
    };
    const attempt = async () => landBatch(host, ctx, await f.store.getProject('trial'), await task());
    await assert.rejects(attempt(), error => error instanceof Interrupted &&
      error.message === (mode === 'push refused' ? 'Rechecking the landing batch.' : 'The accepted copy changed.'));
    if (mode === 'push refused') {
      assert.ok(existsSync(join(remote, 'refused')));
      assert.deepEqual((await task()).landing?.batch?.members, tasks.map(item => item.id));
      assert.equal(await attempt(), false);
    } else assert.equal(await readFile(join(last, 'late.txt'), 'utf8'), 'Keep this');
    assert.equal(f.git('--git-dir', remote, 'rev-parse', 'main'), base);
    for (const item of tasks) {
      const current = await f.store.getTask(item.id);
      assert.equal(current.state, 'landing');
      assert.equal(current.landed_commit, undefined);
      assert.equal(current.landing?.batch, undefined);
      const verify_head = f.git('rev-parse', item.id);
      assert.deepEqual(current.landing, mode === 'push refused' ? { checks_pending: true, isolate: true, verify_head } : { checks_pending: false, verify_head });
    }
    return;
  }
  await f.start();
  const finished = await until(async () => {
    const current = await Promise.all(tasks.map(task => f.store.getTask(task.id)));
    return current.every(task => task.state === 'done' || task.state === 'stuck') && current;
  });
  if (mode === 'extra commit') {
    assert.equal(finished[2].state, 'stuck');
    assert.match(finished[2].needs_you_reason, /different commit/);
  }
  const landed = mode === 'extra commit' ? tasks.slice(0, 2) : mode === 'fails' || mode === 'conflicts' ? [tasks[0], tasks[2]] : tasks;
  const commits = execFileSync('git', ['--git-dir', remote, 'log', '--reverse', '--format=%B', `${base}..main`], { encoding: 'utf8' });
  assert.deepEqual([...commits.matchAll(/^Foreman task (.+)$/gm)].map(match => match[1]), landed.map(task => task.id));
  // Each red check runs on the candidate, on the baseline, and once more to confirm.
  // This leaves 7 runs to find the culprit, 1 for the rebuilt batch, 3 for the culprit alone, and 3 for its automatic fix.
  assert.equal((await readFile(runs, 'utf8')).trim().split('\n').length, mode === 'fails' ? 14 : mode === 'known baseline failure' ? 2 : 1);
  for (const task of landed) {
    const current = finished.find((item: typeof f.task) => item.id === task.id);
    assert.equal(current.state, 'done');
    assert.match(execFileSync('git', ['--git-dir', remote, 'show', '-s', '--format=%B', current.landed_commit], { encoding: 'utf8' }), new RegExp(`Foreman task ${task.id}`));
    const event = (await f.store.readEvents(task.id)).find(item => item.data.action === 'landed');
    assert.deepEqual(event?.data.batch, landed.map(task => task.id));
  }
  if (mode === 'fails') {
    assert.equal(finished[1].state, 'stuck');
    assert.match(finished[1].needs_you_reason, new RegExp(`broken example.*together with ${tasks[0].id}, ${tasks[2].id}`));
    const dropped = (await f.store.readEvents(tasks[1].id)).find(event => event.type === 'landing-batch-dropped');
    assert.match(dropped?.text ?? '', new RegExp(`Dropped from the batch: broken example failed.*${tasks[0].id}, ${tasks[2].id}`));
  }
  if (mode === 'conflicts') assert.match(finished[1].needs_you_reason, /answer\.js/);
});

test('pushProblem distinguishes a moved remote ref from a hook refusal', () => {
  const detail = "remote: error: cannot lock ref 'refs/heads/main': is at abc but expected def";
  const race = pushProblem(`${detail}\n! [remote rejected] HEAD -> main (failed to update ref)`);
  assert.equal(race.moved, true);
  assert.equal(race.line, detail);
  assert.match(race.meaning, /Someone else pushed first/);

  const hook = pushProblem(`${detail}\n! [remote rejected] HEAD -> main (pre-receive hook declined)`);
  assert.equal(hook.moved, false);
  assert.match(hook.meaning, /remote's rules refused/);
});

test('landing retries when another commit reaches the remote during checks', async t => {
  const f = await fixture(t);
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await f.start(); await f.state('ready');
  await f.store.appendEvent(f.task.id, { t: new Date().toISOString(), type: 'hiccup-retried',
    text: 'The base moved while Foreman was checking. Tried again on the latest work.',
    data: { auto: true, hiccup: 'base-moved', from: 'checking', to: 'checking' },
  });
  f.git('commit', '--allow-empty', '-qm', 'Trigger landing checks'); f.git('push', '-q');
  await writeFile(join(f.repo, 'other.txt'), 'Other work');
  f.git('add', 'other.txt'); f.git('commit', '-qm', 'Concurrent work');
  // The first landing check advances the remote. Subsequent pushes are already up to date.
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [`git -C "${f.repo}" push -q origin main`] });
  await f.store.transition(f.task.id, 'accept'); await f.state('done');
  const retries = (await f.store.readEvents(f.task.id)).filter(event => event.type === 'landing-retry');
  assert.deepEqual(retries.map(event => [event.data.attempt, event.data.hiccup]), [[1, 'push-moved']]);
  const show = (file: string) => execFileSync('git', ['--git-dir', remote, 'show', 'main:' + file], { encoding: 'utf8' }).trim();
  assert.equal(show('other.txt'), 'Other work');
  assert.equal(show('answer.js'), 'export const answer = 42;');
});

test('scenario: retrying an unchanged merge stop warns once and then stays quiet', async t => {
  const f = await fixture(t, 'Fix answer.js merge-markers-left');
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await f.start(); await f.state('ready');
  await writeFile(join(f.repo, 'answer.js'), 'export const answer = 7;\n');
  f.git('commit', '-qam', 'Conflicting newer work'); f.git('push', '-q');
  await f.store.transition(f.task.id, 'accept'); await f.state('stuck');
  await f.store.transition(f.task.id, 'retry'); const circle = await f.state('stuck');
  assert.match(circle.circling_warning, /^Foreman is going in circles on this task/);
  assert.equal(circle.needs_you, true);
  await f.store.transition(f.task.id, 'retry');
  const quiet = await f.state('stuck');
  assert.equal(quiet.circling_warning, circle.circling_warning);
  assert.equal(normaliseReason(quiet.needs_you_reason), normaliseReason(circle.needs_you_reason));
  assert.equal(quiet.needs_you, false);
  const stops = (await f.store.readEvents(f.task.id)).filter(event => event.type === 'stuck');
  assert.equal(stops.filter(event => event.data.ask?.circling).length, 1);
  assert.equal(stops.at(-1)?.data.ask?.quiet, true);
  // The warning lives beside the stop, so reason counts and retry escalation still see the real reason.
  assert.ok(stops.every(event => normaliseReason(event.text) === normaliseReason(circle.needs_you_reason) &&
    stuckReason(event.text).key !== 'other:foreman is going in circles on this task'));
});

test('scenario: a confirmed landing regression gets one automatic fix and a failed fix waits for Try again', async t => {
  const f = await fixture(t, 'Fix answer.js merge-markers-left preserve-latest-export'); const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await f.start(); const ready = await f.state('ready');
  await writeFile(join(f.repo, 'answer.js'), 'export const answer = 7;\nexport const latest = true;\n'); f.git('add', '.'); f.git('commit', '-qm', 'Conflicting newer work'); f.git('push', '-q');
  const upstream = f.git('rev-parse', 'main');
  await f.store.transition(f.task.id, 'accept'); const stuck = await f.state('stuck');
  assert.equal(stuck.needs_you, true);
  assert.match(stuck.needs_you_reason, /^Couldn't merge: the latest main changed the same lines in answer\.js, and the agent could not resolve it: conflict markers remain in answer\.js\. Foreman undid the unfinished merge and saved the agent's edits in .+\.patch\. Try again starts the merge again\.$/);
  const runs = (await f.store.readRuns(f.task.id)).length;
  f.git('-C', ready.worktree, 'fetch', 'origin', 'main');
  assert.throws(() => f.git('-C', ready.worktree, 'merge', 'FETCH_HEAD'));
  await writeFile(join(ready.worktree, 'answer.js'), 'export const answer = 42;\n');
  const project = await f.store.getProject('trial');
  const allow = join(f.root, 'allow-repair');
  const check = `echo 'An existing problem on main.'; grep -q 'answer = 7' answer.js || { grep -q 'export const latest = true' answer.js && test -f "${allow}"; } || echo 'src/ui/app.js has 1930 lines (limit 1926).'; exit 1`;
  await f.store.writeProject({ ...project, checks: [check] });
  await f.store.transition(f.task.id, 'retry');
  const failedRepair = await f.state('stuck');
  assert.match(failedRepair.needs_you_reason, /Project check 1 still fails after the landing fix.*src\/ui\/app\.js/);
  const summary = taskSummary(failedRepair);
  assert.deepEqual('worker' in summary && summary.worker, { landing_fix: { gate: 'check-0' } });
  assert.equal(transition({ ...failedRepair, gates: failedRepair.gates?.map((gate: Gate) => ({ ...gate, key: 'lint' })) }, 'accept-anyway').ok, false);
  const override = transition(failedRepair, 'accept-anyway');
  assert.ok(override.ok);
  assert.equal(override.task.gates?.find(gate => gate.key === 'check-0')?.status, 'overridden');
  const history = await f.store.readEvents(f.task.id);
  const retries = history.filter(event => event.data.hiccup === 'landing-check-fix');
  assert.equal(retries.length, 1);
  const [retry] = retries;
  assert.equal(retry.type, 'hiccup-retried');
  assert.equal(retry.data.auto, true);
  assert.equal(retry.data.gate, 'check-0');
  assert.equal(retry.data.failure, 'src/ui/app.js has 1930 lines (limit 1926).');
  const insights = reworkReport([{ task: failedRepair, events: history }], 0, Date.now(), 7, new Map());
  const label = 'Checks failing after merging newer work';
  assert.equal(insights.retries, 1);
  assert.equal(insights.hiccup_weeks.reduce((total, week) => total + (week.handled[label] ?? 0), 0), 1);
  assert.equal(insights.hiccup_weeks.reduce((total, week) => total + (week.handed[label] ?? 0), 0), 1);
  const repairs = (await f.store.readRuns(f.task.id)).slice(runs);
  assert.deepEqual(repairs.map(run => run.fix_gate), ['check-0']);
  const prompt = (await f.store.readRunFiles(f.task.id, repairs[0].run)).prompt;
  assert.match(prompt, /\(a\) Expected changes[\s\S]*\(b\) Possible bugs[\s\S]*src\/ui\/app\.js has 1930 lines[\s\S]*\(c\) Unrelated/);
  assert.match(prompt, /src\/ui\/app\.js is 4 lines over its ceiling[\s\S]*\(c\) Unrelated/);
  assert.doesNotMatch(prompt, /Raise the ceiling/);
  assert.equal(f.git('--git-dir', remote, 'rev-parse', 'main'), upstream);
  await writeFile(allow, '');
  const hook = join(remote, 'hooks', 'pre-receive');
  await writeFile(hook, '#!/bin/sh\necho "Remote refused this push" >&2\nexit 1\n'); await chmod(hook, 0o755);
  assert.ok((await f.store.transition(f.task.id, 'retry')).ok);
  const repaired = await f.state('ready');
  assert.ok(repaired.gates.some((g: Gate) => g.key === 'check-0' && g.status === 'passed' && g.detail.includes('1 were already there')));
  assert.equal(f.git('--git-dir', remote, 'rev-parse', 'main'), upstream);
  assert.ok((await f.store.transition(f.task.id, 'accept')).ok);
  assert.match((await f.state('stuck')).needs_you_reason, /^The push was rejected: [^\n]*Remote refused this push[^\n]+\.$/);
  const afterAccept = (await f.store.readEvents(f.task.id)).findLastIndex(event => event.data.action === 'accept');
  assert.ok((await f.store.readEvents(f.task.id)).slice(afterAccept + 1).some(event => event.text === 'Running project check 1 at landing.'));
  assert.ok(!(await f.store.readEvents(f.task.id)).some(event => event.type === 'landing-retry'));
  assert.equal((await buildDetails(f.store, f.task.id)).source, 'none');
  assert.match(await readFile(join(dirname(await f.store.taskFile(f.task.id)), 'landing.log'), 'utf8'), /Remote refused this push/);
  await rm(hook);
  await f.store.transition(f.task.id, 'retry'); await f.state('done');
  assert.equal((await f.store.readRuns(f.task.id)).length, runs + 2);
  assert.equal(f.git('--git-dir', remote, 'show', 'main:answer.js'), 'export const answer = 42;\nexport const latest = true;');
});

test('scenario: an accepted task whose own change is unchanged after a merge keeps its acceptance', async t => {
  const f = await fixture(t);
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await f.start();
  const ready = await f.state('ready');
  assert.ok(ready.reviewed_change);
  await writeFile(join(f.repo, 'newer.txt'), 'Unrelated newer work.\n');
  f.git('add', 'newer.txt'); f.git('commit', '-qm', 'Newer work'); f.git('push', '-q');
  // Fail the check and its confirmation on the merged task. The subsequent fix can leave Git unchanged.
  const first = join(f.root, 'first-failure'), confirmed = join(f.root, 'confirmed-failure');
  const check = `if grep -q 'answer = 42' answer.js && test -f newer.txt && test ! -f "${confirmed}"; then
    if test -f "${first}"; then touch "${confirmed}"; else touch "${first}"; fi
    echo 'FAIL answer.test.js'; exit 1
  fi`;
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [check] });
  assert.ok((await f.store.transition(ready.id, 'accept')).ok);
  const done = await f.state('done', 15000);
  const history = await f.store.readEvents(ready.id);
  const afterAccept = history.slice(history.findIndex(event => event.data.action === 'accept') + 1);
  assert.ok(afterAccept.some(event => event.type === 'hiccup-retried' && event.data.hiccup === 'landing-check-fix'));
  assert.ok(afterAccept.some(event => event.type === 'acceptance-kept' && event.data.carried === true));
  assert.ok(!afterAccept.some(event => event.data.to === 'ready'));
  assert.deepEqual(done.accepted_change, ready.reviewed_change);
  assert.equal(f.git('--git-dir', remote, 'show', 'main:answer.js'), 'export const answer = 42;');
});

for (const [name, file, conflict, expected, docs_folders, retryWithCodeChange, adjacentInsertions] of [
  ['README', 'README.md', false, 'done', undefined],
  ['configured documentation', 'guide/help.md', true, 'done', ['guide']],
  ['code', 'answer.js', false, 'done', undefined],
  ['conflicting README', 'README.md', true, 'done', undefined],
  ['conflicting README insertions at the same spot', 'README.md', true, 'done', undefined, false, true],
  ['conflicting README followed by a clean code merge on push retry', 'README.md', true, 'done', undefined, true],
  ['conflicting README and code', 'README.md', true, 'ready', undefined],
  ['conflicting README with failing checks', 'README.md', true, 'stuck', undefined],
] as const) test(`scenario: landing with newer changes in the same file: ${name}`, async t => {
  const f = await fixture(t, 'Keep both changes merge-docs-fixture');
  if (conflict) f.git('config', 'merge.conflictStyle', 'zdiff3');
  const remote = join(f.root, 'remote.git');
  const original = ['// Task section', ...Array.from({ length: 8 }, (_, i) => '// Context ' + i), '// Base section'].join('\n') + '\n';
  const mixed = expected === 'ready';
  await mkdir(dirname(join(f.repo, file)), { recursive: true });
  await writeFile(join(f.repo, file), original);
  if (retryWithCodeChange) await writeFile(join(f.repo, 'answer.js'), original);
  if (mixed) await writeFile(join(f.repo, 'changelog.ts'), original);
  f.git('add', '.'); f.git('commit', '-qm', 'Add sections');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  const combined = `grep -q "Changed by task" "${file}" && grep -q "Changed on main" "${file}"`;
  const checks = retryWithCodeChange ? `${combined} && git -C "${f.repo}" push -q origin main` : combined;
  await f.store.writeProject({ ...await f.store.getProject('trial'), docs_folders: docs_folders && [...docs_folders],
    checks: [expected === 'stuck' ? `if ${combined}; then echo "FAIL ${file}"; exit 1; fi` : checks] });
  const base = f.git('rev-parse', 'HEAD'), branch = f.task.id, worktree = join(f.root, 'worktrees', branch);
  f.git('worktree', 'add', '-qb', branch, worktree, base);
  const acceptedText = original.replace('Task section', adjacentInsertions ? 'Task section\n// Changed by task' : 'Changed by task');
  await writeFile(join(worktree, file), acceptedText);
  if (mixed) await writeFile(join(worktree, 'changelog.ts'), original.replace('Task section', 'Changed by task'));
  const taskCode = retryWithCodeChange ? original.replace('Task section', 'Changed by task') : 'export const answer = 42;\n';
  if (file !== 'answer.js') await writeFile(join(worktree, 'answer.js'), taskCode);
  f.git('-C', worktree, 'commit', '-qam', 'Task edits its section');
  const snapshot = await ownChange(worktree, base, new AbortController().signal);
  const { id, head } = snapshot;
  await f.store.updateTask(f.task.id, task => ({ ...task, state: 'ready', base, branch, worktree, reviewed_change: { id, head } }));
  await writeFile(join(dirname(await f.store.taskFile(f.task.id)), 'reviewed-change.json'), JSON.stringify({ [id]: snapshot }));
  await writeFile(join(f.repo, file), original.replace(conflict ? 'Task section' : 'Base section',
    adjacentInsertions ? 'Task section\n// Changed on main' : 'Changed on main'));
  if (mixed) await writeFile(join(f.repo, 'changelog.ts'), original.replace('Task section', 'Changed on main'));
  f.git('commit', '-qam', 'Newer work on main'); f.git('push', '-q');
  const upstream = f.git('rev-parse', 'HEAD');
  // Like the task edit, this is on answer.js, inside the three-line diff context but on a different line.
  if (retryWithCodeChange) {
    await writeFile(join(f.repo, 'answer.js'), original.replace('Context 2', 'Changed on main'));
    await writeFile(join(f.repo, file), original.replace('Task section', 'Changed on main').replace('Base section', 'Edited during push retry'));
    f.git('commit', '-qam', 'Concurrent code and documentation edits');
  }
  assert.ok((await f.store.transition(f.task.id, 'accept')).ok);
  await f.start();
  const result = await f.state(expected, 15000);
  const events = await f.store.readEvents(f.task.id);
  const kept = events.filter(event => event.type === 'acceptance-kept');
  if (expected === 'done') {
    assert.deepEqual(result.accepted_change, { id, head });
    assert.ok(!events.some(event => event.data.to === 'ready'));
    const landed = f.git('--git-dir', remote, 'show', `main:${file}`);
    assert.match(landed, /Changed by task/);
    assert.match(landed, /Changed on main/);
    if (conflict) {
      assert.ok(events.some(event => event.type === 'check-passed'));
      assert.deepEqual(kept.map(event => event.text), [`${file} also changed on main; the conflict was resolved and your accept was kept.`]);
      assert.deepEqual(result.landing?.docs_resolved, [file]);
      assert.deepEqual(result.since_accepted, [{ file,
        ...(adjacentInsertions ? { notes: ["The task's edited lines are the same. Their surrounding lines or location changed."], removed: [], added: [] }
          : { removed: ['-// Task section', '+// Changed by task'], added: ['+// Changed by task'] }),
        resolved: { before: acceptedText, after: landed + '\n' },
      }]);
      assert.equal(f.git('--git-dir', remote, 'show', 'main:answer.js'),
        (retryWithCodeChange ? taskCode.replace('Context 2', 'Changed on main') : taskCode).trimEnd());
      if (retryWithCodeChange) {
        assert.match(landed, /Edited during push retry/);
        assert.deepEqual(events.filter(event => event.type === 'landing-retry').map(event => event.data.hiccup), ['push-moved']);
      }
    } else assert.deepEqual(kept, []);
  } else {
    assert.deepEqual(kept, []);
    assert.equal(f.git('--git-dir', remote, 'rev-parse', 'main'), upstream);
    assert.match(result.needs_you_reason, expected === 'ready' ? /choose Accept and land again/ : /checks failed/i);
  }
});

test('scenario: a full landing suite runs again when the receipt inputs differ or the previous run failed', async t => {
  const f = await fixture(t, 'Fix answer.js', false, '', undefined, { separateCache: true });
  const project = { ...await f.store.getProject('trial'), checks: [],
    gates: { tests: 'echo {files}', tests_full: 'echo full', tests_full_at_landing: true } };
  await f.store.writeProject(project);
  const base = f.git('rev-parse', 'HEAD');
  f.git('commit', '--allow-empty', '-qm', 'Task revision');
  const ctx = { id: f.task.id, controller: new AbortController() } as Context;
  const task = { ...f.task, base, worktree: f.repo };
  const commands: string[] = [];
  let shouldFail = true;
  const host: Parameters<typeof landingChecks>[0] = {
    store: f.store,
    task: async () => task,
    event: async () => {},
    gateSave: async () => {},
    prepareTaskCopy: async () => {},
    shell: async () => { throw new Error('Unexpected build'); },
    baselineProblems: async () => { throw new Error('Unexpected baseline'); },
    confirmProblems: async () => { throw new Error('Unexpected confirmation'); },
    runCheck: async (_ctx, command) => {
      commands.push(command);
      return { exit: shouldFail ? 127 : 0, output: shouldFail ? 'command not found' : 'Suite passed',
        busy: false, detail: '', environment: undefined, load_related: undefined };
    },
  };
  const run = (fetched = base, tests_full = project.gates.tests_full) =>
    landingChecks(host, ctx, { ...project, gates: { ...project.gates, tests_full } }, f.repo, 'main', 'landing-check', [], { fetched });

  assert.notEqual((await run())[0]?.exit, 0);
  assert.equal(commands.length, 1);
  shouldFail = false;
  assert.equal((await run())[0]?.exit, 0);
  assert.equal(commands.length, 2);
  assert.match((await run())[0]?.output ?? '', /already passed/);
  assert.equal(commands.length, 2);

  const head = f.git('rev-parse', 'HEAD');
  await run(head);
  assert.equal(commands.length, 3);
  await run(base, 'echo different');
  assert.deepEqual(commands.slice(2), ['echo full', 'echo different']);
  f.git('commit', '--allow-empty', '-qm', 'New task revision with the same tree');
  await run();
  assert.equal(commands.length, 5);
  await writeFile(join(f.repo, 'dirty.txt'), 'Uncommitted change');
  await run();
  assert.equal(commands.length, 6);
});

test('scenario: a failed landing type check queues a fix without starting the suite', t => checkLandingTypes(t, true));
test('scenario: a passed landing type check runs the full suite', t => checkLandingTypes(t, false));

async function checkLandingTypes(t: TestContext, fails: boolean) {
  const f = await fixture(t);
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await f.start(); const ready = await f.state('ready');
  await writeFile(join(f.repo, 'newer.js'), 'export const newer = true;\n');
  f.git('add', 'newer.js'); f.git('commit', '-qm', 'Newer work'); f.git('push', '-q');
  const types = fails ? "grep -q 'answer = 42' answer.js && { echo 'answer.js(1,1): error TS2322: Wrong type'; exit 1; }; exit 0" : 'exit 0';
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: ['echo project'], gates: {
    types, tests: 'echo {files}', tests_full: 'echo full', tests_full_at_landing: true
  } });
  assert.ok((await f.store.transition(ready.id, 'accept')).ok);
  const task = await f.state(fails ? 'stuck' : 'done', 15000);
  const events = await f.store.readEvents(ready.id);
  const started = events.filter(e => e.type === 'gate-started' && e.text.endsWith('at landing.'));
  assert.deepEqual(started.map(e => e.data.gate), fails ? ['types', 'check-0'] : ['types', 'tests', 'check-0']);
  if (fails) {
    assert.match(task.worker?.landing_fix?.failure ?? '', /TS2322/);
    assert.ok((await f.store.readRuns(ready.id)).some(run => run.fix_gate === 'types'));
  } else assert.match(started[1].text, /full test suite/);
}

test('scenario: Accept anyway after a landing type failure cannot reuse a test override from before the merge', t => checkDeferredSuite(t, 'overridden'));
test('scenario: Accept anyway after a landing type failure runs the suite despite an earlier test failure', t => checkDeferredSuite(t, 'failed'));

async function checkDeferredSuite(t: TestContext, previous: 'overridden' | 'failed') {
  const f = await fixture(t);
  const remote = join(f.root, 'remote.git'), marker = join(f.root, 'suite-ran');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [], gates: {
    types: "test ! -f newer.js || { echo 'command not found'; exit 127; }",
    tests: 'echo {files}', tests_full: `test -f newer.js && touch "${marker}"`, tests_full_at_landing: true
  } });
  await f.start(); const ready = await f.state('ready');
  await f.store.updateTask(ready.id, task => {
    task.gates!.find(g => g.key === 'tests')!.status = previous;
    return task;
  });
  await writeFile(join(f.repo, 'newer.js'), 'export const newer = true;\n');
  f.git('add', 'newer.js'); f.git('commit', '-qm', 'Newer work'); f.git('push', '-q');
  assert.ok((await f.store.transition(ready.id, 'accept')).ok);
  const stuck = await f.state('stuck');
  assert.equal(stuck.gates?.find((g: Gate) => g.key === 'types')?.status, 'failed');
  assert.equal(stuck.gates?.find((g: Gate) => g.key === 'tests')?.status, 'pending');
  assert.equal(existsSync(marker), false);
  assert.ok((await f.store.transition(ready.id, 'accept-anyway')).ok);
  const done = await f.state('done');
  assert.ok(existsSync(marker));
  assert.equal(done.gates?.find((g: Gate) => g.key === 'tests')?.status, 'passed');
}

test('scenario: a Jest failure after a merge gets a landing fix and names the test if the fix fails', async t => {
  const f = await fixture(t);
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await f.start(); const ready = await f.state('ready');
  await writeFile(join(f.repo, 'jest'), `#!/bin/sh
if grep -q 'answer = 42' answer.js; then
  cat <<'OUTPUT'
FAIL answer.test.js
  ✕ reads the answer
  ● Console
    Error: database is locked
    Failed to read durable configuration
  ● merged settings › reads the answer

    TypeError: missing export
Tests: 1 failed, 457 passed
OUTPUT
  exit 1
fi
echo 'PASS answer.test.js'
`, { mode: 0o755 });
  f.git('add', 'jest'); f.git('commit', '-qm', 'Add a newer Jest check'); f.git('push', '-q');
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [], gates: { tests: './jest --findRelatedTests {files}' } });
  assert.ok((await f.store.transition(ready.id, 'accept')).ok);
  const stuck = await f.state('stuck', 15000);
  assert.match(stuck.needs_you_reason, /still fails after the landing fix\. merged settings › reads the answer: TypeError: missing export\./);
  assert.doesNotMatch(stuck.needs_you_reason, /The check itself couldn't run/);
  const retries = (await f.store.readEvents(ready.id)).filter(event => event.type === 'hiccup-retried' && event.data.hiccup === 'landing-check-fix');
  assert.equal(retries.length, 1);
  const [repair] = (await f.store.readRuns(ready.id)).filter(run => run.fix_gate === 'tests');
  const { prompt } = await f.store.readRunFiles(ready.id, repair.run);
  assert.match(prompt, /FAIL answer\.test\.js › merged settings › reads the answer/);
  assert.match(prompt, /merged settings › reads the answer: TypeError: missing export/);
  assert.ok(prompt.includes("Fix this task's code or the affected tests so that both this task's change and the merged work hold."));
  const retry = transition(stuck, 'retry');
  assert.ok(retry.ok);
  assert.equal(retry.task.worker?.pending_fix?.gate, 'tests');
});

test('scenario: the landing fix reads Node ceiling assertions and skips a ceiling already failing on main', async t => {
  const f = await fixture(t);
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await f.start(); await f.state('ready');
  await writeFile(join(f.repo, 'ceiling.test.js'), `import test from 'node:test';
import assert from 'node:assert/strict';
import { answer } from './answer.js';
test('src/ui/app.js stays within its byte ceiling', () => assert.ok(answer === 0, 'src/ui/app.js has 60120 bytes (limit 60000).'));
test('src/worker/index.ts stays within its line ceiling', () => assert.fail('src/worker/index.ts has 2664 lines (limit 2658).'));
`);
  f.git('add', 'ceiling.test.js'); f.git('commit', '-qm', 'Add ceiling checks'); f.git('push', '-q');
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [`${process.execPath} --test --test-reporter=tap ceiling.test.js`] });
  assert.ok((await f.store.transition(f.task.id, 'accept')).ok);
  const stuck = await f.state('stuck');
  assert.equal(stuck.worker?.landing_fix?.failure, 'FAIL src/ui/app.js stays within its byte ceiling');
  const [repair] = (await f.store.readRuns(f.task.id)).filter(run => run.fix_gate === 'check-0');
  const { prompt } = await f.store.readRunFiles(f.task.id, repair.run);
  assert.match(prompt, /src\/ui\/app\.js is 120 bytes over its ceiling \(60120 bytes, limit 60000\)\./);
  assert.doesNotMatch(prompt, /Raise the ceiling/);
  assert.match(prompt, /\(c\) Unrelated[^\n]*\nFAIL src\/worker\/index\.ts stays within its line ceiling/);
  assert.doesNotMatch(prompt, /src\/worker\/index\.ts is \d+ lines over/);
});

test('scenario: resolving a merge by hand keeps the names for staging and retry', async t => {
  const { task, root } = await fixture(t);
  const review = { files: ['a.js'], head: 'head', incoming: 'incoming', index: 'index', hashes: ['hash'] };
  const result = transition({ ...task, state: 'stuck', landing: { checks_pending: true }, merge_review: review, worktree: root }, 'resolve-myself');
  assert.ok(result.ok);
  assert.match(result.task.needs_you_reason, /1\. Open.*\n2\. Fix.*a\.js.*\n3\. Press Mark resolved and try again/);
  assert.doesNotMatch(result.task.needs_you_reason, /under Result|Working folder:/);
  assert.deepEqual(result.task.resolve_files, ['a.js']);
  const retry = transition(result.task, 'retry');
  assert.ok(retry.ok);
  assert.equal(retry.task.state, 'landing');
  assert.equal(retry.task.resolve_files, undefined);
});

for (const scenario of ['resolved', 'markers left', 'already stuck', 'sensitive']) test(`landing conflict: ${scenario}`, async t => {
  const f = await fixture(t, `Fix answer.js${scenario === 'sensitive' ? ' plan-files' : ''}${scenario === 'markers left' ? ' merge-markers-left' : ''}`);
  if (scenario === 'resolved') await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [], gates: {
    tests: 'node --test {files}', tests_full: 'node --test', tests_full_at_landing: true,
  } });
  if (scenario === 'sensitive') await f.store.writeProject({ ...await f.store.getProject('trial'), gates: { sensitive: ['answer'] } });
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await f.start(); const ready = await f.state('ready');
  const runs = (await f.store.readRuns(f.task.id)).length;
  await writeFile(join(f.repo, 'answer.js'), 'export const answer = 7;\n');
  f.git('add', '.'); f.git('commit', '-qm', 'Conflicting newer work', '-m', 'Foreman task trial-0099'); f.git('push', '-q');
  const base = f.git('rev-parse', 'HEAD');
  if (scenario === 'already stuck') {
    execFileSync('git', ['-C', ready.worktree, 'fetch', 'origin', 'main']);
    assert.throws(() => execFileSync('git', ['-C', ready.worktree, 'merge', 'FETCH_HEAD']));
    await f.store.updateTask(f.task.id, task => ({ ...task, landing: { checks_pending: true } }));
    assert.ok((await f.store.transition(f.task.id, 'stuck', "Couldn't merge: it conflicts with newer work in answer.js.")).ok);
    await f.store.transition(f.task.id, 'retry');
  } else await f.store.transition(f.task.id, 'accept');
  if (scenario === 'sensitive') {
    const stuck = await f.state('stuck');
    assert.equal(stuck.merge_with, 'trial-0099');
    assert.match(stuck.needs_you_reason, /trial-0099.*marked sensitive/);
    assert.match((await mergeReviewDiff(f.store, stuck)).diff, /[ +]export const answer = 42/);
    assert.equal(f.git('rev-parse', 'origin/main'), base);
    assert.ok(execFileSync('git', ['-C', stuck.worktree, 'ls-files', '-u']).length);
    await writeFile(join(stuck.worktree, 'answer.js'), 'export const answer = 9;\n');
    await f.store.transition(f.task.id, 'use-resolution');
    assert.match((await f.state('stuck')).needs_you_reason, /changed after you reviewed/);
    assert.equal(f.git('rev-parse', 'origin/main'), base);
    await f.store.transition(f.task.id, 'retry');
    assert.ok((await f.state('stuck')).merge_review);
    await f.store.transition(f.task.id, 'use-resolution');
  }
  if (scenario === 'markers left') {
    assert.match((await f.state('stuck')).needs_you_reason, /conflict markers remain in answer.js/);
    assert.equal((await f.store.readRuns(f.task.id)).length, runs + 1);
    await f.store.transition(f.task.id, 'retry');
    assert.match((await f.state('stuck')).needs_you_reason, /conflict markers remain in answer.js/);
    assert.equal((await f.store.readRuns(f.task.id)).length, runs + 2);
    await f.store.transition(f.task.id, 'retry', 'resolve-now');
  }
  if (scenario !== 'sensitive') {
    const resolved: Task = await f.state('ready');
    assert.equal(resolved.base, base);
    assert.equal(resolved.needs_you_reason, 'The latest base also changed answer.js, which this task changed too. Both changes were merged and the checks passed. Review the merged file and choose Accept and land again.');
    if (scenario === 'resolved') {
      assert.ok(resolved.reviewed_change && resolved.reviewed_change.id !== ready.reviewed_change?.id);
      assert.deepEqual(resolved.since_accepted?.map(({ file }) => file), ['answer.js']);
    }
    assert.ok((await f.store.transition(f.task.id, 'accept')).ok);
  }
  await f.state('done');
  assert.equal((await f.store.readRuns(f.task.id)).length, runs + (scenario === 'markers left' ? 3 : scenario === 'sensitive' ? 2 : 1));
  assert.equal(execFileSync('git', ['--git-dir', remote, 'show', 'main:answer.js'], { encoding: 'utf8' }).trim(), 'export const answer = 42;');
  execFileSync('git', ['--git-dir', remote, 'merge-base', '--is-ancestor', base, 'main']);
  const events = await f.store.readEvents(f.task.id);
  if (scenario === 'sensitive') {
    assert.ok(events.some(event => event.type === 'plan-files'));
    const lessons = (await readFile(await f.store.path('projects', 'trial', 'lessons.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(lessons.find(lesson => lesson.kind === 'plan-files')?.missed, ['answer.js']);
  }
  if (scenario === 'resolved') {
    assert.equal(events.filter(event => event.type === 'gate-started' && event.data.landing && event.data.gate === 'tests').length, 1);
    assert.ok(events.some(event => event.type === 'gate-skipped' && event.text === 'The full landing suite already passed on these commits.'));
  }
  const resolved = events.findIndex(event => event.type === 'landing-resolved' && event.text.includes('answer.js'));
  assert.ok(resolved >= 0);
  assert.ok(events.slice(resolved + 1).some(event => event.type === 'check-passed'));
});

for (const review of [false, true]) test(review
  ? 'scenario: a regenerated sensitive Podfile.lock needs Merge review when it picks one side'
  : 'scenario: adjacent manifest and lockfile changes land through regeneration without an agent', async t => {
  const f = await fixture(t);
  const manifest = (b: string, c = false) => JSON.stringify({ dependencies: { b, ...(c ? { c: '1' } : {}) } }, null, 2) + '\n';
  const npm = (b: string, c = false) => JSON.stringify({ lockfileVersion: 3, packages: {
    '': JSON.parse(manifest(b, c)), 'node_modules/b': { version: b }, ...(c ? { 'node_modules/c': { version: '1' } } : {}),
  } }, null, 2) + '\n';
  const pods = (b: string, c = false) => `PODS:\n  - B (${b})\n${c ? '  - BackgroundTask (1)\n  - C (1)\n' : ''}` +
    `SPEC CHECKSUMS:\n  B: hash${b}\n${c ? '  BackgroundTask: hash-bg\n  C: hash-c\n' : ''}COCOAPODS: 1.16.2\n`;
  const lock = 'ios/Podfile.lock';
  const writeVersions = async (dir: string, b: string, c = false, pod = b) => {
    await writeFile(join(dir, 'package.json'), manifest(b, c));
    await writeFile(join(dir, 'package-lock.json'), npm(b, c));
    await writeFile(join(dir, lock), pods(pod, c));
  };
  await mkdir(join(f.repo, 'ios'));
  await writeFile(join(f.repo, '.gitignore'), 'node_modules/\nPods/\n');
  await writeFile(join(f.repo, 'ios/Podfile'), '# packages are autolinked\n');
  await writeVersions(f.repo, '1');
  f.git('add', '.'); f.git('commit', '-qm', 'Add dependency files');
  const base = f.git('rev-parse', 'HEAD'), branch = f.task.id, worktree = join(f.root, 'worktrees', branch);
  const remote = join(f.root, 'remote.git'), bin = join(f.root, 'bin');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  f.git('worktree', 'add', '-qb', branch, worktree, base);
  await writeVersions(worktree, '2');
  f.git('-C', worktree, 'commit', '-qam', 'Bump B');
  // In react-0136 the manifest and both lockfiles conflicted in the same merge.
  await writeVersions(f.repo, '1', true, review ? '3' : '1');
  f.git('commit', '-qam', 'Add C and BackgroundTask'); f.git('push', '-q');
  const incoming = f.git('rev-parse', 'HEAD'), regeneratedPods = pods(review ? '3' : '2', true);
  await mkdir(bin);
  await writeFile(join(f.root, 'merged-package.json'), manifest('2', true));
  await writeFile(join(f.root, 'merged-package-lock'), npm('2', true));
  await writeFile(join(f.root, 'merged-pod-lock'), regeneratedPods);
  await writeFile(join(bin, 'npm'), `#!/bin/sh\nset -e\ncmp package.json '${f.root}/merged-package.json'\n` +
    `grep -q 'node_modules/c' package-lock.json\ngrep -A 1 'node_modules/b' package-lock.json | grep -q '"version": "2"'\n` +
    `cp '${f.root}/merged-package-lock' package-lock.json\n`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => { process.env.PATH = path; });
  await f.store.writeProject({ ...await f.store.getProject('trial'), base: 'main',
    ...(review ? { gates: { sensitive: [lock] } } : {}),
    checks: ['test -f ios/Pods/Manifest.lock'], prepare: {
    install_command: 'mkdir -p node_modules',
    pod_command: `grep -q BackgroundTask Podfile.lock && mkdir -p Pods && cp '${f.root}/merged-pod-lock' Podfile.lock && cp Podfile.lock Pods/Manifest.lock`,
  } });
  await f.store.updateTask(f.task.id, task => ({ ...task, state: 'ready', base, branch, worktree, reviewed_change: { id: 'fixture', head: f.git('-C', worktree, 'rev-parse', 'HEAD') } }));
  assert.ok((await f.store.transition(f.task.id, 'accept')).ok);
  await f.start();
  if (review) {
    const stuck = await f.state('stuck');
    assert.deepEqual(stuck.merge_review?.files, [lock], stuck.needs_you_reason);
    assert.match(stuck.needs_you_reason, /ios\/Podfile\.lock is marked sensitive.*Open Merge review/);
    const folder = dirname(await f.store.taskFile(f.task.id));
    assert.equal(await readFile(join(folder, 'merge-review/0.proposed'), 'utf8'), regeneratedPods);
    assert.match(await readFile(join(folder, 'merge-review/0.conflict'), 'utf8'), /B \(2\)\n  - B \(3\)/);
    assert.equal(f.git('-C', worktree, 'diff', '--name-only', '--diff-filter=U'), '');
    assert.equal(f.git('rev-parse', 'origin/main'), incoming);
    assert.ok((await f.store.transition(f.task.id, 'use-resolution')).ok);
  }
  const done = await f.state('done');
  assert.equal(done.merge_review, undefined);
  assert.equal((await f.store.readRuns(f.task.id)).length, 0);
  const events = await f.store.readEvents(f.task.id);
  assert.ok(events.some(event => event.type === 'check-passed' && event.data.gate === 'check-0'));
  const landed = (file: string) => execFileSync('git', ['--git-dir', remote, 'show', 'main:' + file], { encoding: 'utf8' });
  assert.equal(landed(lock), regeneratedPods);
  assert.equal(landed('package.json'), manifest('2', true));
  assert.equal(landed('package-lock.json'), npm('2', true));
  if (!review) {
    assert.ok(!events.some(event => event.text.includes('Open Merge review')));
  }
});

test('scenario: landing names the conflicted lockfile source and directs the owner to Cancel task', async t => {
  const f = await fixture(t), lock = 'package-lock.json', source = 'dependency-settings.json';
  const writeInputs = async (dir: string, version: string) => {
    await writeFile(join(dir, source), JSON.stringify({ version }) + '\n');
    await writeFile(join(dir, lock), JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/a': { version } } }) + '\n');
  };
  await writeFile(join(f.repo, '.gitignore'), '.fake-*\nnode_modules/\n');
  await writeInputs(f.repo, '1.0.0');
  f.git('add', '.'); f.git('commit', '-qm', 'Add dependency settings and lockfile');
  const base = f.git('rev-parse', 'HEAD'), branch = f.task.id, worktree = join(f.root, 'worktrees', branch);
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  f.git('worktree', 'add', '-qb', branch, worktree, base);
  await writeInputs(worktree, '2.0.0');
  f.git('-C', worktree, 'commit', '-qam', 'Update dependency settings in the task');
  await writeInputs(f.repo, '3.0.0');
  f.git('commit', '-qam', 'Update dependency settings on main'); f.git('push', '-q');
  await f.store.writeProject({ ...await f.store.getProject('trial'), base: 'main', prepare: {
    generated_from: { [lock]: [source] },
  } });
  await f.store.updateTask(f.task.id, task => ({ ...task, state: 'ready', base, branch, worktree, reviewed_change: { id: 'fixture', head: f.git('-C', worktree, 'rev-parse', 'HEAD') } }));
  assert.ok((await f.store.transition(f.task.id, 'accept')).ok);
  await f.start();
  const stopped = await f.state('stuck');
  assert.match(stopped.needs_you_reason, /both sides changed dependency-settings\.json, which Foreman uses to regenerate package-lock\.json/);
  assert.match(stopped.needs_you_reason, /Press Cancel task, fix dependency-settings\.json on the latest main, then file the change again/);
  assert.doesNotMatch(stopped.needs_you_reason, /Press Try again/);
  assert.equal(f.git('-C', worktree, 'diff', '--name-only', '--diff-filter=U'), '');
  assert.equal((await f.store.readRuns(f.task.id)).length, 0);
});

async function sensitiveMerge(t: Parameters<typeof fixture>[0], request: string) {
  const f = await fixture(t, request);
  await f.store.writeProject({ ...await f.store.getProject('trial'), gates: { sensitive: ['answer'] } });
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await f.start();
  await f.state('ready');
  await writeFile(join(f.repo, 'answer.js'), 'export const answer = 7;\n');
  return f;
}

test('a review-needed merge keeps edits to files the merge touched and rejects edits to untouched files', async t => {
  for (const scenario of ['touched', 'untouched']) await t.test(scenario, async t => {
    const f = await sensitiveMerge(t, `Fix answer.js merge-${scenario}-edit`);
    await writeFile(join(f.repo, 'analyticsEvents.ts'), 'export const event = "open";\n');
    f.git('add', '.'); f.git('commit', '-qm', 'Add newer work and an event'); f.git('push', '-q');
    assert.ok((await f.store.transition(f.task.id, 'accept')).ok);
    const stuck = await f.state('stuck');
    if (scenario === 'touched') {
      assert.deepEqual(stuck.merge_review?.files, ['answer.js', 'analyticsEvents.ts']);
      assert.match((await mergeReviewDiff(f.store, stuck)).diff, /\+\/\/ merged fix/);
      assert.match(stuck.needs_you_reason, /It also changed analyticsEvents\.ts/);
      assert.ok((await f.store.transition(f.task.id, 'use-resolution')).ok);
      await f.state('done');
      assert.match(f.git('show', 'origin/main:analyticsEvents.ts'), /\/\/ merged fix/);
    } else {
      assert.equal(stuck.merge_review, undefined);
      assert.match(stuck.needs_you_reason, /changed \.gitignore, which neither side of the merge changed/);
    }
  });
});

test('scenario: an ordinary merge keeps related edits and names unrelated edits or conflict markers', async t => {
  for (const scenario of ['touched-edit', 'untouched-edit', 'touched-markers', 'touched-staged']) await t.test(scenario, async t => {
    const f = await fixture(t, `Fix answer.js merge-${scenario}`);
    const remote = join(f.root, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', remote]);
    f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
    await f.start();
    await f.state('ready');
    await writeFile(join(f.repo, 'answer.js'), 'export const answer = 7;\n');
    await writeFile(join(f.repo, 'analyticsEvents.ts'), 'export const event = "open";\n');
    f.git('add', '.'); f.git('commit', '-qm', 'Add newer work and an event'); f.git('push', '-q');
    assert.ok((await f.store.transition(f.task.id, 'accept')).ok);
    if (scenario === 'touched-edit') {
      const ready = await f.state('ready');
      assert.match(ready.needs_you_reason, /analyticsEvents\.ts/);
      assert.ok((await f.store.transition(f.task.id, 'accept')).ok);
      await f.state('done');
      assert.equal(f.git('show', 'origin/main:answer.js'), 'export const answer = 42;');
      assert.match(f.git('show', 'origin/main:analyticsEvents.ts'), /\/\/ merged fix/);
    } else {
      const stuck = await f.state('stuck');
      assert.match(stuck.needs_you_reason, scenario === 'untouched-edit'
        ? /outside the allowed list: \.gitignore/
        : scenario === 'touched-markers' ? /conflict markers remain in analyticsEvents\.ts/
        : /changed other files in the index: analyticsEvents\.ts/);
    }
  });
});

test('scenario: a sandbox-blocked merge saves partial edits and shows the sandbox stop', async t => {
  const f = await sensitiveMerge(t, 'Fix answer.js merge-sandbox-blocked');
  f.git('commit', '-qam', 'Conflicting newer work'); f.git('push', '-q');
  assert.ok((await f.store.transition(f.task.id, 'accept')).ok);
  const stuck = await f.state('stuck');
  assert.match(stuck.needs_you_reason, /^The agent's sandbox stopped it: .*permission was denied/);
  const mergeHead = f.git('-C', stuck.worktree, 'rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD');
  assert.equal(existsSync(mergeHead), false);
  const folder = dirname(await f.store.taskFile(f.task.id));
  const patch = (await readdir(folder)).find(name => /^merge-attempt-.*\.patch$/.test(name));
  assert.ok(patch);
  assert.match(await readFile(join(folder, patch), 'utf8'), /\+\/\/ Partial resolver edit/);
  assert.ok((await f.store.readEvents(f.task.id)).some(event => event.type === 'landing-merge' && event.text.includes(patch)));
});

async function preparedSensitiveMerge(t: Parameters<typeof fixture>[0]) {
  const f = await sensitiveMerge(t, 'Fix answer.js');
  await writeFile(join(f.repo, 'events.js'), 'export const event = "open";\n');
  f.git('add', '.'); f.git('commit', '-qm', 'Conflicting newer work and an event'); f.git('push', '-q');
  assert.ok((await f.store.transition(f.task.id, 'accept')).ok);
  const first = await f.state('stuck');
  assert.ok(first.merge_review);
  await f.store.updateTask(f.task.id, task => ({ ...task, merge_review: undefined,
    landing: { ...task.landing, checks_pending: true, review_head: first.merge_review.head } }));
  await writeFile(join(first.worktree, 'events.js'), 'export const event = "resolved";\n');
  return { ...f, first };
}

test('scenario: Try again continues a prepared merge still in progress to checks and Merge review', async t => {
  const f = await preparedSensitiveMerge(t);
  const runs = (await f.store.readRuns(f.task.id)).length;
  const events = (await f.store.readEvents(f.task.id)).length;
  assert.ok((await f.store.transition(f.task.id, 'retry')).ok);
  const proposed = await f.state('stuck');
  assert.deepEqual(proposed.merge_review?.files, ['answer.js', 'events.js']);
  assert.match(proposed.needs_you_reason, /still in the middle of that merge/);
  assert.doesNotMatch(proposed.needs_you_reason, /not uptodate/);
  assert.match((await mergeReviewDiff(f.store, proposed)).diff, /\+export const event = "resolved";/);
  assert.equal((await f.store.readRuns(f.task.id)).length, runs);
  assert.ok((await f.store.readEvents(f.task.id)).slice(events).some(event => event.type === 'check-passed'));
  assert.ok((await f.store.transition(f.task.id, 'use-resolution')).ok);
  await f.state('done');
  assert.equal(f.git('show', 'origin/main:events.js'), 'export const event = "resolved";');
});

test('scenario: Try again after the base moved saves the earlier edits and merges again', async t => {
  const f = await preparedSensitiveMerge(t);
  const runs = (await f.store.readRuns(f.task.id)).length;
  await writeFile(join(f.first.worktree, 'resolver-notes.txt'), 'Keep this untracked work.\n');
  await f.store.updateTask(f.task.id, task => ({ ...task, merge_review: f.first.merge_review }));
  await writeFile(join(f.repo, 'newer.txt'), 'The incoming tip moved.\n');
  f.git('add', '.'); f.git('commit', '-qm', 'Move the base'); f.git('push', '-q');
  const latest = f.git('rev-parse', 'HEAD');
  assert.ok((await f.store.transition(f.task.id, 'use-resolution')).ok);
  const proposed = await f.state('stuck');
  assert.equal(proposed.merge_review?.incoming, latest);
  assert.equal(proposed.merge_review?.approved, undefined);
  assert.doesNotMatch(proposed.needs_you_reason, /not uptodate/);
  assert.equal(f.git('rev-parse', 'origin/main'), latest);
  assert.equal((await f.store.readRuns(f.task.id)).length, runs + 1);
  const folder = dirname(await f.store.taskFile(f.task.id));
  const [patch] = (await readdir(folder)).filter(name => /^merge-attempt-.*\.patch$/.test(name));
  assert.ok(patch);
  assert.match(await readFile(join(folder, patch), 'utf8'), /\+export const event = "resolved";/);
  const ref = f.git('for-each-ref', '--format=%(refname)', 'refs/foreman/merge-attempt/');
  assert.ok(ref.startsWith('refs/foreman/merge-attempt/'));
  assert.equal(f.git('show', ref + ':resolver-notes.txt'), 'Keep this untracked work.');
  assert.ok((await f.store.readEvents(f.task.id)).some(event =>
    event.text.includes('The latest main moved since the prepared resolution') && event.text.includes(patch) && event.text.includes(ref)));
});

test('scenario: Try again finishes a non-sensitive merge left in progress', async t => {
  const f = await fixture(t);
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await f.start();
  const ready = await f.state('ready');
  await writeFile(join(f.repo, 'answer.js'), 'export const answer = 7;\n');
  f.git('commit', '-qam', 'Conflicting newer work'); f.git('push', '-q');
  const incoming = f.git('rev-parse', 'HEAD');
  const run = (...args: string[]) => f.git('-C', ready.worktree, ...args);
  run('fetch', 'origin', 'main');
  assert.throws(() => run('merge', 'FETCH_HEAD'));
  await writeFile(join(ready.worktree, 'answer.js'), 'export const answer = 42;\n');
  await f.store.updateTask(f.task.id, task => ({ ...task, landing: { checks_pending: true } }));
  assert.ok((await f.store.transition(f.task.id, 'stuck', 'The task copy is still in the middle of a merge.')).ok);
  const runs = (await f.store.readRuns(f.task.id)).length;
  assert.ok((await f.store.transition(f.task.id, 'retry')).ok);
  const resolved = await f.state('ready');
  assert.equal(resolved.base, incoming);
  assert.equal(run('rev-parse', 'HEAD^2'), incoming);
  assert.ok((await f.store.transition(f.task.id, 'accept')).ok);
  await f.state('done');
  assert.equal((await f.store.readRuns(f.task.id)).length, runs);
  assert.equal(f.git('show', 'origin/main:answer.js'), 'export const answer = 42;');
  assert.ok((await f.store.readEvents(f.task.id)).every(event => !/not uptodate/.test(event.text)));
});

test('a sensitive merge retries failed landing checks with the diagnostics and allowed files', async t => {
  const f = await sensitiveMerge(t, 'Fix answer.js merge-check-fails');
  const ready = await f.state('ready');
  await writeFile(join(ready.worktree, 'taskEvents.ts'), 'export const taskEvent = "close";\n');
  f.git('-C', ready.worktree, 'add', 'taskEvents.ts');
  f.git('-C', ready.worktree, 'commit', '-qm', 'Add task event');
  await reviewFixture(f, ready);
  await writeFile(join(f.repo, 'analyticsEvents.ts'), 'export const event = "open";\n');
  await writeFile(join(f.repo, 'check-types.js'), `import { readFileSync } from 'node:fs';
if (readFileSync('answer.js', 'utf8').includes('duplicate event')) {
  console.error('analyticsEvents.ts(1,1): error TS1117: Duplicate event definition.');
  console.error('taskEvents.ts(1,1): error TS1117: Duplicate task event definition.');
  process.exitCode = 1;
}
`);
  f.git('add', '.'); f.git('commit', '-qm', 'Add newer work and an event'); f.git('push', '-q');
  const project = await f.store.getProject('trial');
  await f.store.writeProject({ ...project, gates: { ...project.gates,
    types: `${process.execPath} check-types.js`, tests: `${process.execPath} --test {files}`,
  } });
  const before = (await f.store.readRuns(f.task.id)).length;
  assert.ok((await f.store.transition(f.task.id, 'accept')).ok);
  const stuck = await f.state('stuck');

  const attempts = (await f.store.readRuns(f.task.id)).slice(before);
  assert.equal(attempts.length, 3);
  for (const attempt of attempts.slice(1)) {
    const { prompt } = await f.store.readRunFiles(f.task.id, attempt.run);
    assert.match(prompt, /Type check \([^\n]*check-types\.js\)\n[^\n]*analyticsEvents\.ts.*TS1117/);
    assert.ok(prompt.includes('Files you may edit\nanswer.js\ntaskEvents.ts\nanalyticsEvents.ts\ncheck-types.js\nFix these check failures'));
  }
  assert.match(stuck.needs_you_reason, /The prepared resolution still fails Type check/);
  assert.match(stuck.needs_you_reason, /The merge also needs changes in taskEvents\.ts\./);
  assert.deepEqual(stuck.merge_review?.files, ['answer.js', 'analyticsEvents.ts']);
  assert.equal(stuck.merge_review?.checks?.failed?.[0]?.name, 'Type check');
  assert.match(stuck.merge_review?.checks?.failed?.[0]?.output ?? '', /TS1117/);
  assert.ok(stuck.merge_review?.checks?.passed?.includes('Related tests'));
  assert.match((await mergeReviewDiff(f.store, stuck)).diff, /\+\/\/ Retry edit/);
});

test('Try again passes the owner’s merge instruction to the resolver', async t => {
  const f = await sensitiveMerge(t, 'Fix answer.js');
  f.git('commit', '-qam', 'Conflicting newer work'); f.git('push', '-q');
  assert.ok((await f.store.transition(f.task.id, 'accept')).ok);
  const first = await f.state('stuck');
  assert.ok(first.merge_review);
  assert.ok((await f.store.transition(f.task.id, 'retry', 'Preserve the event used by saved reports.')).ok);
  assert.ok((await f.state('stuck')).merge_review);
  const attempt = (await f.store.readRuns(f.task.id)).at(-1)!;
  const { prompt } = await f.store.readRunFiles(f.task.id, attempt.run);
  assert.match(prompt, /FOREMAN_MERGE_RESOLVE[\s\S]*The owner's instruction for this merge \(follow it\): Preserve the event used by saved reports\./);
});

test('landing compares failing tests without counting a new passing Node test', () => {
  const base = problemLines('✖ existing failure (10ms)\nℹ fail 1', []);
  const current = problemLines('✔ new test (2ms)\n✖ existing failure (12ms)\nℹ fail 1', []);
  assert.deepEqual(current, ['FAIL existing failure']);
  assert.deepEqual(current.filter(line => !base.includes(line)), []);
});

test('landing reports the name of a genuinely new failure', () => {
  const base = problemLines('✖ existing failure', []);
  const current = problemLines('✔ passing test\n✖ existing failure\n✖ broken thing\nassertion details\n✖ broken thing', []);
  assert.deepEqual(current.filter(line => !base.includes(line)), ['FAIL broken thing']);
});

test('landing drops common runner pass and neutral lines', () => {
  assert.deepEqual(problemLines('ok a test\nok 1 - test\nPASS\nPASS suite\n✓ test\n√ test\n▶ suite\nℹ tests 1\npath::test PASSED\ntest name ... ok\n--- PASS: test\n=== RUN test', []), []);
});

test('scenario: a skipped project check still starts a landing fix after its patterns are cleared', async t => {
  const f = await fixture(t);
  const project = await f.store.getProject('trial');
  const command = "grep -q 'answer = 0' answer.js || { echo 'FAIL answer.js must be zero'; exit 1; }";
  await f.store.writeProject({ ...project, checks: [command], check_files: [{ command, files: ['client/'] }] });
  await f.start();
  const ready = await f.state('ready');
  const skipped = ready.gates!.find((g: Gate) => g.key === 'check-0')!;
  assert.equal(skipped.status, 'skipped');
  assert.match(skipped.detail, /no changed file matched client\/.*will run before landing/);
  await f.store.writeProject({ ...project, checks: [command] });
  assert.ok((await f.store.transition(f.task.id, 'accept')).ok);
  await f.state('stuck');
  assert.ok((await f.store.readRuns(f.task.id)).some(run => run.fix_gate === 'check-0'));
});
