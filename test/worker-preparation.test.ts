import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { writeFile, readFile, readdir, chmod, mkdir, symlink } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { StuckOperator } from '../src/server/operator.ts';
import { TryManager } from '../src/worker/try.ts';
import { transition } from '../src/core/transitions.ts';
import { taskDiff } from '../src/server/diff.ts';
import { liveScheduler } from '../src/worker/scheduler-admission.ts';
import { syncBuildCopy, verifyBuildCopy } from '../src/worker/build-copy.ts';
import { checkSandbox } from '../src/worker/check-sandbox.ts';
import { cacheRetryMarker } from '../src/worker/xcode-cache.ts';
import { fixture, until, ownerCount } from './worker-fixture.ts';

test('build sync refuses an owner path, a symlink and an unrelated folder without cleaning them', async t => {
  const f = await fixture(t), project = await f.store.getProject('trial');
  const settings = await f.store.readSettings(), signal = new AbortController().signal;
  const worktree = join(f.root, 'task'), target = join(f.root, 'detached');
  f.git('worktree', 'add', '-q', '--detach', worktree);
  f.git('worktree', 'add', '-q', '--detach', target);
  for (const root of [f.repo, join(f.root, 'link'), join(f.root, 'other')]) {
    const copy = join(root, project.id, '_build');
    await mkdir(dirname(copy), { recursive: true });
    if (root === f.repo) f.git('worktree', 'add', '-q', '--detach', copy);
    else if (root === join(f.root, 'link')) await symlink(target, copy);
    else await mkdir(copy);
    await writeFile(join(copy, 'mine.txt'), 'Keep this');
    await f.store.writeSettings({ ...settings, worker: { ...settings.worker, worktree_root: root } });
    await assert.rejects(verifyBuildCopy(project, copy, signal), /not its own detached copy/);
    await assert.rejects(syncBuildCopy(f.store, project, { ...f.task, worktree }, signal),
      root === f.repo ? /never inside your checkout/ : /not its own detached copy/);
    assert.equal(await readFile(join(copy, 'mine.txt'), 'utf8'), 'Keep this');
  }
});

test('scenario: ibird-0038 adopts the generated lock and checks the answered dependency decision', async t => {
  const f = await fixture(t, 'ibird-0038');
  await f.start();
  const planned = await f.state('plan-ready');
  // pod install rewrites the tracked Podfile.lock; Foreman restores it, saves the generated one and stops.
  await mkdir(join(f.repo, 'ios'));
  await writeFile(join(f.repo, 'ios/Podfile'), '# Stub');
  await writeFile(join(f.repo, 'ios/Podfile.lock'), 'PODS-A');
  await writeFile(join(f.repo, '.gitignore'), '.fake-*\nPods/\n');
  f.git('add', '.'); f.git('commit', '-qm', 'Add CocoaPods');
  // As in ibird-0038, the owner makes the bump in a terminal and commits it on the task branch.
  f.git('-C', planned.worktree, 'merge', '-q', '--ff-only', 'main');
  await f.store.updateTask(f.task.id, task => ({ ...task, base: f.git('rev-parse', 'main') }));
  await writeFile(join(planned.worktree, 'package.json'), JSON.stringify({ type: 'module', dependencies: { expo: '1.2.3' } }));
  f.git('-C', planned.worktree, 'commit', '-qam', 'Bump Expo');
  await f.store.writeProject({ ...await f.store.getProject('trial'),
    prepare: { pod_command: 'mkdir -p Pods; printf PODS-B > Podfile.lock; cp Podfile.lock Pods/Manifest.lock' },
    checks: ["node -e \"process.exit(require('./package.json').dependencies?.expo === '1.2.3' ? 0 : 1)\""],
  } as any);
  await f.store.transition(f.task.id, 'approve');
  const stop = await f.state('stuck');
  assert.match(stop.needs_you_reason, /^Couldn't get the project ready:[\s\S]*Podfile\.lock does not match its dependencies/);
  assert.equal(await readFile(join(dirname(await f.store.taskFile(f.task.id)), 'podfile-lock-from-pod-install.lock'), 'utf8'), 'PODS-B');
  const trying = new TryManager(f.store);
  try { await new StuckOperator(f.store, trying).tick(); } finally { await trying.close(); }
  const first = await f.state('decision');
  await f.store.transition(f.task.id, 'choose', 'Check the branch.');
  const ready = await f.state('ready'), events = await f.store.readEvents(ready.id);
  assert.equal(events.filter(event => event.type === 'operator-repair' && event.data.auto && event.data.action === 'accept-lock').length, 1);
  assert.match(f.git('-C', ready.worktree, 'log', '--format=%s', `${stop.base}..HEAD`), /^Accept CocoaPods Podfile\.lock rewritten by pod install$/m);
  assert.equal(f.git('-C', ready.worktree, 'show', 'HEAD:ios/Podfile.lock'), 'PODS-B');
  assert.ok(events.some(event => event.type === 'ask-default' && event.data.ask?.default === 'checks' && !event.data.ask.copy.dirty));
  assert.ok((await f.store.readNote(ready.project, first.research.note)).content.includes(first.decision.report));
  assert.equal((await f.store.readRuns(ready.id)).filter(run => run.step === 'review').length, 2); // First decision and code review gate.
  assert.equal(ready.research?.note, undefined);
  assert.equal(ready.agent_note, undefined);
  assert.equal(ready.report_finding, undefined);
  assert.ok(ready.gates.some((gate: import('../src/core/types.ts').Gate) => gate.status === 'passed'));
  assert.equal(await ownerCount(f), 2);
});

test('scenario: ibird-0039 npm upgrade pins a pod out of range', async t => {
  const f = await fixture(t, 'ibird-0039');
  const fixtures = join(import.meta.dirname, 'fixtures', 'pods');
  const ios = join(f.repo, 'ios'), bin = join(f.root, 'bin');
  await mkdir(ios); await mkdir(bin);
  await writeFile(join(f.repo, '.gitignore'), '.fake-*\nPods/\nnode_modules/\n');
  await writeFile(join(f.repo, 'package-lock.json'), '{}\n');
  await writeFile(join(ios, 'Podfile'), await readFile(join(fixtures, 'Podfile')));
  await writeFile(join(ios, 'Podfile.lock'), await readFile(join(fixtures, 'Podfile.lock.before')));
  await writeFile(join(ios, 'project.pbxproj'), 'original\n');
  f.git('add', '.'); f.git('commit', '-qm', 'Fixture locks');
  const originalPath = process.env.PATH;
  process.env.PATH = bin + ':' + originalPath;
  t.after(() => { process.env.PATH = originalPath; });
  await writeFile(join(bin, 'npm'), `#!/bin/sh
echo '{"changed":true}' > package-lock.json
`, { mode: 0o755 });
  const calls = join(f.root, 'pod-calls');
  await writeFile(join(bin, 'pod'), `#!/bin/sh
printf '%s\n' "$*" >> '${calls}'
mkdir -p Pods
case "$*" in
  "install")
    if test -f ../node_modules/posthog-react-native/posthog-react-native.podspec && grep -q 3.92.7 Podfile.lock; then
      printf '[!] CocoaPods could not find compatible versions for pod "PostHog":\n  In snapshot (Podfile.lock):\n    PostHog (= 3.92.7)\n' >&2
      exit 1
    fi ;;
  "update PostHog --no-repo-update")
    cp '${join(fixtures, 'Podfile.lock.after')}' Podfile.lock
    printf churn > project.pbxproj ;;
  *) exit 2 ;;
esac
cp Podfile.lock Pods/Manifest.lock
`, { mode: 0o755 });
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: ['cmp ios/Podfile.lock ios/Pods/Manifest.lock'], prepare: {
    install_command: `mkdir -p node_modules; if grep -q 2.13.3 package.json; then mkdir -p node_modules/posthog-react-native; cp '${join(fixtures, 'posthog-react-native.podspec')}' node_modules/posthog-react-native/; fi`,
  } });
  await f.start();
  const planned = await f.state('plan-ready');
  assert.match(planned.plan, /Native dependencies[\s\S]*PostHog: 3\.92\.7 → 3\.98\.1/);
  assert.doesNotMatch(planned.plan, /### ios\/Podfile\.lock/);
  await f.store.transition(f.task.id, 'approve');
  const ready = await f.state('ready');
  assert.equal(await ownerCount(f), 1);
  assert.deepEqual((await readFile(calls, 'utf8')).trim().split('\n'), ['install', 'update PostHog --no-repo-update']);
  assert.match(f.git('-C', ready.worktree, 'show', 'HEAD:ios/Podfile.lock'), /PostHog \(3\.98\.1\)/);
  assert.equal(await readFile(join(ready.worktree, 'ios/project.pbxproj'), 'utf8'), 'original\n');
  const change = /PostHog \(ios\) \| 3\.92\.7 \| 3\.98\.1 \| posthog-react-native .* requires ~> 3\.98\.1/;
  assert.match(ready.result, change);
  assert.match(f.git('-C', ready.worktree, 'show', '-s', '--format=%B', 'HEAD'), change);
  const since = f.git('-C', ready.worktree, 'rev-parse', 'HEAD^');
  const diff = await taskDiff(f.store, ready, { since });
  assert.equal(diff.pods?.find(pod => pod.pod === 'PostHog')?.from, '3.92.7');
  assert.doesNotMatch(diff.diff, /diff --git a\/package\.json/);
});

test('scenario: a preparation failure followed by one retry reaches Ready without another agent run', async t => {
  const f = await fixture(t, 'Fix answer.js', true, 'test -f .fake-prepared');
  await f.start();
  const task = await f.state('stuck');
  assert.match(task.needs_you_reason, /^Couldn't get the project ready:/);
  const runs = await f.store.readRuns(task.id);
  await writeFile(join(task.worktree, 'answer.js'), 'export const answer = 42;\n');
  f.git('-C', task.worktree, 'commit', '-qam', 'Finish the answer');
  await writeFile(join(task.worktree, '.fake-prepared'), '');
  assert.ok((await f.store.transition(task.id, 'retry')).ok);
  const ready = await f.state('ready');
  assert.equal((await f.store.readRuns(task.id)).length, runs.length);
  assert.ok((await f.store.readEvents(task.id)).some(event => event.type === 'retry-checks'));
  assert.ok(ready.gates.some((gate: import('../src/core/types.ts').Gate) => gate.status === 'passed'));
  assert.equal(await ownerCount(f), 1);
});

test('setup failure stops before any agent run folder', async t => {
  const f = await fixture(t, 'Fix answer.js', true, 'exit 19'); await f.start();
  const task = await f.state('stuck'); assert.match(task.needs_you_reason, /Couldn't get the project ready/);
  await assert.rejects(readdir(join(dirname(await f.store.taskFile(task.id)), 'runs')), /ENOENT/);
});

for (const scenario of ['installs missing Pods', 'installs Pods even when the checkout has matching ones', 'reports a rewritten lockfile mismatch']) test(`CocoaPods setup ${scenario}`, { skip: scenario.includes('checkout') && process.platform !== 'darwin' }, async t => {
  const copy = scenario === 'installs Pods even when the checkout has matching ones';
  const mismatch = scenario === 'reports a rewritten lockfile mismatch';
  const f = await fixture(t, 'Fix answer.js', true);
  const ios = join(f.repo, 'ios');
  await mkdir(ios);
  await writeFile(join(ios, 'Podfile'), '# Fixture\n');
  await writeFile(join(ios, 'Podfile.lock'), 'LOCK-A');
  await writeFile(join(f.repo, '.gitignore'), '.fake-*\nios/Pods/\nios/build/\n');
  f.git('add', '.'); f.git('commit', '-qm', 'CocoaPods fixture');
  const bin = join(f.root, 'bin');
  const calls = join(f.root, 'pod-calls');
  await mkdir(bin);
  await writeFile(join(bin, 'pod'), `#!/bin/sh\npwd >> '${calls.replaceAll("'", "'\"'\"'")}'\n${mismatch ? 'echo LOCK-B >> Podfile.lock\n' : ''}mkdir -p Pods build/generated/ios/ReactCodegen && cp Podfile.lock Pods/Manifest.lock && echo generated > build/generated/ios/ReactCodegen/marker\n`);
  await chmod(join(bin, 'pod'), 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath ?? ''}`;
  t.after(() => { if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath; });
  if (copy) {
    await mkdir(join(ios, 'Pods'));
    await writeFile(join(ios, 'Pods/Manifest.lock'), 'LOCK-A');
    await writeFile(join(ios, 'Pods/marker'), 'checkout pods');
    await symlink('marker', join(ios, 'Pods/Headers'));
    await mkdir(join(ios, 'build/generated/ios/ReactCodegen'), { recursive: true });
    await writeFile(join(ios, 'build/generated/ios/ReactCodegen/marker'), 'checkout codegen');
  }
  await f.start();
  if (mismatch) {
    const stuck = await f.state('stuck');
    assert.match(stuck.needs_you_reason, /^Couldn't get the project ready: .*Podfile\.lock does not match its dependencies/);
    assert.ok((await f.store.readEvents(f.task.id)).some(e => e.type === 'setup-failed' && e.text === stuck.needs_you_reason));
    return;
  }
  const ready = await f.state('ready');
  assert.equal(await readFile(join(ready.worktree, 'ios/Pods/Manifest.lock'), 'utf8'), 'LOCK-A');
  const events = await f.store.readEvents(f.task.id);
  if (copy) {
    // Pods hold absolute paths and pod install writes into packages, so a checkout's Pods are never copied in.
    assert.ok((await readFile(calls, 'utf8')).trim().endsWith('/ios'));
    await assert.rejects(readFile(join(ready.worktree, 'ios/Pods/marker')), /ENOENT/);
    assert.ok(!events.some(e => /from your checkout/.test(e.text)));
  } else {
    assert.ok((await readFile(calls, 'utf8')).trim().endsWith('/ios'));
    assert.ok(events.some(e => e.text === 'Installing CocoaPods in ios.'));
  }
  assert.equal(f.git('status', '--porcelain'), '');
});

for (const request of ['build-blocked', 'build-blocked-changed', 'build-blocked-timeout', 'build-blocked-locked']) test(`${request} finishes with an owner device check`, async t => {
  const f = await fixture(t, request, true);
  // A failed configured check is still a real failure, independent of the agent's device check.
  if (request !== 'build-blocked-changed') await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [] });
  await f.start();
  const task = await f.state('ready');
  assert.match(task.result, /Needs a device check/);
  assert.doesNotMatch(task.needs_you_reason, /Build blocked/);
  assert.match(task.result, /npm run build/);
  assert.equal((await f.store.readRuns(task.id)).length, 1);
  assert.equal(transition(task, 'accept').ok, true);
  if (request === 'build-blocked-changed') {
    assert.match(task.result, /Branch:/);
    assert.equal(execFileSync('git', ['-C', task.worktree!, 'status', '--porcelain'], { encoding: 'utf8' }), '');
  }
});

test('an unstructured agent result saying it could not build finishes with a device check', async t => {
  const f = await fixture(t, 'device-check-prose', true);
  const cli = join(f.root, 'device-check.mjs');
  await writeFile(cli, `process.stdin.resume(); process.stdin.on('end', () => { console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'I could not build the app in the simulator. Open the app and check the answer screen.'}})); });`);
  const settings = await f.store.readSettings();
  await f.store.writeSettings({ ...settings, worker: { ...settings.worker, executables: { codex: { command: process.execPath, args: ['--import', new URL('./fixtures/provider-status.mjs', import.meta.url).href, cli] } } } });
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [] });
  await f.start();
  const task = await f.state('ready');
  assert.match(task.result, /Needs a device check/);
  assert.match(task.result, /Open the app and check the answer screen/);
  assert.equal((await f.store.readRuns(task.id)).length, 1);
});

test('configured full-build checks share the build slot and receive the stable folder', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const { acquireBuildSlot } = await import('../src/worker/build-queue.ts');
  const { buildDirectory } = await import('../src/worker/preparation.ts');
  liveScheduler(f.store, async () => ({ cores: 16, memory: 64 }));
  const release = await acquireBuildSlot('earlier-task', new AbortController().signal, undefined, {
    shadow: { store: f.store, project: 'trial', kind: 'build' }, resource: await buildDirectory(f.store, await f.store.getProject('trial')),
  }); t.after(release);
  const command = `'${process.execPath.replaceAll("'", "'\\''")}' -e 'console.log(process.env.FOREMAN_BUILD_DIR)'`;
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [command], try: [{ name: 'stub', full: command }] });
  await f.start(); await f.state('checking');
  await release();
  const ready = await f.state('ready');
  assert.equal(ready.gates!.find((gate: import('../src/core/types.ts').Gate) => gate.key === 'check-0')!.status, 'passed');
  const log = await f.store.readRunLog(ready.id, ready.gates!.find((gate: import('../src/core/types.ts').Gate) => gate.key === 'check-0')!.log!);
  assert.ok(log.includes(join(f.store.root, 'cache/builds/trial')));
});

test('Build gate simulator builds use the Try it compilation cache and retry', async t => {
  for (const mode of ['simulator', 'retry', 'device', 'data-cache']) await t.test(mode, async t => {
    const f = await fixture(t, 'build-gate-native', true, '', undefined, { separateCache: mode !== 'data-cache' });
    await mkdir(join(f.repo, 'ios'));
    await writeFile(join(f.repo, 'ios', 'Foo.m'), 'original\n');
    const calls = join(f.root, 'xcconfig-calls');
    await writeFile(join(f.repo, 'compile.cjs'), `
      const config = process.env.XCODE_XCCONFIG_FILE || '';
      require('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify(config) + '\\n');
      if (${mode === 'retry'} && config.endsWith('/foreman.xcconfig')) {
        setTimeout(() => { console.log('error: CAS error encountered during compilation: corrupt object\\n** BUILD FAILED **'); process.exit(65); }, 600);
      }
    `);
    f.git('add', '.'); f.git('commit', '-qm', 'Add the build stub');
    const command = `"${process.execPath}" compile.cjs -sdk ${mode === 'device' ? 'iphoneos' : 'iphonesimulator'}`;
    await f.store.writeProject({ ...await f.store.getProject('trial'), try: [{ name: 'iPhone', full: command }], build_gate: { enabled: true, command } });
    await f.start();
    const task = await f.state('ready');
    const gate = task.gates!.find((gate: import('../src/core/types.ts').Gate) => gate.key === 'build')!;
    assert.equal(gate.status, 'passed');
    const configs = (await readFile(calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const config = await f.store.path('cache', 'xcode-cas', 'trial', 'foreman.xcconfig');
    const original = process.env.XCODE_XCCONFIG_FILE || '';
    const protectedCache = mode === 'data-cache' && Boolean(await checkSandbox(f.store.root, 49152));
    assert.deepEqual(configs, mode === 'retry' ? [config, original] : [mode === 'device' || protectedCache ? original : config]);
    const events = await f.store.readEvents(task.id);
    assert.equal(events.some(event => event.text.includes('inside the protected data folder')), protectedCache);
    const retries = events.filter(event => event.text.startsWith(cacheRetryMarker));
    assert.equal(retries.length, Number(mode === 'retry'));
    if (mode === 'retry') {
      assert.match(retries[0].text, /cleared this project's compilation cache/);
      for (const ms of [gate.ms, task.build_runs?.[0]?.ms]) {
        assert.ok(Number.isInteger(ms) && ms! >= 0 && ms! < 600, `Expected only the retry time, got ${ms}`);
      }
    }
  });
});

test('Build gate skips JavaScript, fixes compiler errors, and stops on machine errors', async t => {
  for (const mode of ['javascript', 'compiler', 'disk', 'release']) await t.test(mode, async t => {
    const f = await fixture(t, mode === 'javascript' ? 'Fix answer.js' : 'build-gate-native', true);
    await mkdir(join(f.repo, 'ios'));
    await writeFile(join(f.repo, 'ios', 'Foo.m'), 'original\n');
    const started = join(f.root, 'build-started'), resume = join(f.root, 'build-resume');
    const body = {
      javascript: 'throw new Error("JavaScript-only work must skip the build")',
      compiler: 'if (fs.readFileSync("ios/Foo.m", "utf8").trim() === "broken") { console.error("ios/Foo.m:1: error: broken"); process.exit(1); }',
      disk: 'console.error("No space left on device"); process.exit(1);',
      release: `if (!fs.existsSync(${JSON.stringify(resume)})) { fs.writeFileSync(${JSON.stringify(started)}, ""); setInterval(() => {}, 1000); }`,
    }[mode];
    await writeFile(join(f.repo, 'compile.cjs'), `const fs = require("node:fs"); if (!process.cwd().endsWith("/_build")) throw new Error("Expected the fixed build copy"); ${body}
`);
    f.git('add', '.'); f.git('commit', '-qm', 'Add the build stub');
    await f.store.writeProject({ ...await f.store.getProject('trial'), build_gate: { enabled: true, command: `"${process.execPath}" compile.cjs` } });
    const { acquireBuildSlot } = await import('../src/worker/build-queue.ts');
    if (mode === 'release') liveScheduler(f.store, async () => ({ cores: 9, memory: 32 }));
    const release = mode === 'release' ? await acquireBuildSlot('release', AbortSignal.timeout(10000), undefined, {
      kind: 'release', shadow: { store: f.store, project: null, kind: 'release' },
    }) : undefined;
    try {
      await f.start();
      if (release) {
        await until(async () => {
          const events = await f.store.readEvents(f.task.id);
          const build = events.findIndex(event => event.type === 'gate-started' && event.data.gate === 'build');
          return build >= 0 && events.slice(build).some(event => event.data.wait_kind === 'machine' && event.text === 'Waiting for a free core (the Mac is busy)');
        });
        assert.equal((await f.store.getTask(f.task.id)).build_runs, undefined);
        assert.equal(existsSync(started), false);
        await writeFile(resume, '');
      }
    } finally { await release?.(); }
    const task = await f.state(mode === 'disk' ? 'stuck' : 'ready');
    const gate = task.gates!.find((gate: import('../src/core/types.ts').Gate) => gate.key === 'build')!;
    if (mode === 'javascript') {
      assert.equal(gate.status, 'skipped');
      assert.match(gate.detail, /only JavaScript/);
      assert.equal(task.build_runs, undefined);
    } else if (mode === 'disk') {
      assert.match(task.needs_you_reason, /^Foreman's check failed at Build: .*disk space/);
      assert.equal(gate.rounds, 0);
      assert.deepEqual(task.build_runs?.map((run: { ok: boolean }) => run.ok), [false]);
    } else {
      assert.equal(gate.status, 'passed');
      assert.match(gate.detail, /^Built in/);
      assert.ok(gate.ms! >= 0);
      assert.match(gate.commit!, /^[a-f0-9]{40}$/);
      assert.equal(gate.rounds, mode === 'compiler' ? 1 : 0);
      assert.deepEqual(task.build_runs?.map((run: { ok: boolean }) => run.ok), mode === 'compiler' ? [false, true] : [true]);
      const baseline = JSON.parse(await readFile(await f.store.path('projects', 'trial', 'native-builds.json'), 'utf8'));
      assert.ok(baseline['build gate'].hash);
    }
  });
});
