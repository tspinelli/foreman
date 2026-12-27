import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import type { Gate, ResearchReport, ResearchTeam, Task } from '../src/core/types.ts';
import { renderResearch } from '../src/core/research.ts';
import { existsSync } from 'node:fs';
import { createServer } from '../src/server/app.ts';
import { SelfUpdate } from '../src/server/self-update.ts';
import { TaskStages } from '../src/server/task-stages.ts';
import { stuckReason } from '../src/core/stuck-reasons.ts';
import { transition } from '../src/core/transitions.ts';
import { PLAN_VERSION } from '../src/worker/managed-paths.ts';
import { SECOND_OPINION_QUESTION } from '../src/worker/second-opinion.ts';
import { researchTurns } from '../src/worker/research-probes.ts';
import { unlandedFiles } from '../src/worker/git.ts';
import { lockEntries } from '../src/worker/lock-merge.ts';
import { budgetFromReading, liveScheduler, SchedulerAdmission, setSchedulerMachineReader } from '../src/worker/scheduler-admission.ts';
import { acquireBuildSlot, checkAdmission, reserveTryStart } from '../src/worker/build-queue.ts';
import { machineJobs } from '../src/worker/machine-jobs.ts';
import { admitLight, setMachineReader } from '../src/worker/machine.ts';
import { admitTaskStarts, finishTaskStart, taskStart, taskStartOrder } from '../src/worker/task-shadow.ts';
import { buildHold } from '../src/worker/build-hold.ts';
import { fixture, until, ownerCount } from './worker-fixture.ts';
import { processProbes } from '../src/worker/process-cleanup.ts';
import { Environment } from '../src/worker/environment.ts';
import { jobScope, type Job } from '../src/worker/job-needs.ts';
import { idleSchedulerReading } from './process-fixture.ts';

test('scenario: a queued landing fix starts ahead of newer work on the same file', async t => {
  const f = await fixture(t);
  const repair = await f.store.updateTask(f.task.id, task => ({
    ...task, state: 'queued', files: ['answer.js'], created: '2026-12-22T18:00:00Z',
    started_at: '2026-12-22T18:10:00Z', landing_queued_at: '2026-12-22T18:20:00Z',
    worker: { epoch: 'trial', spent_ms: 0, tokens: 0, landing_fix: { gate: 'tests', failure: 'FAIL answer', extra: '', base: 'base', command: 'node --test' } },
  }));
  const queued = await f.store.createTask('trial', { title: 'Change answer again', request: 'Edit answer.js' });
  const next = await f.store.updateTask(queued.id, task => ({ ...task, state: 'queued', files: ['answer.js'] }));
  const running: Task = { ...next, id: 'trial-running', state: 'running', started_at: '2026-12-22T18:10:00.500Z' };
  const tasks = [next, running, repair];
  assert.equal(taskStartOrder(tasks)[0].id, repair.id);
  assert.equal(await buildHold(f.store, repair, tasks, [], new Map(), () => {}), undefined);
  assert.equal(await buildHold(f.store, next, [next, repair], [], new Map(), () => {}),
    `Waiting for ${repair.id}: both change answer.js.`);
  assert.equal(await buildHold(f.store, next, [next, { ...repair, state: 'running' }], [], new Map(), () => {}),
    `Waiting for ${repair.id}: both change answer.js.`);
  const waitingRepair = { ...repair, after: [next.id] };
  assert.equal(await buildHold(f.store, next, [next, waitingRepair], [], new Map(), () => {}), undefined);
  const intermediate = { ...next, id: 'trial-intermediate', files: [], after: [next.id] };
  assert.equal(await buildHold(f.store, next, [next, intermediate, { ...repair, after: [intermediate.id] }], [], new Map(), () => {}),
    undefined);
});

test('scenario: live admission gives a landing fix the only slot ahead of waiting coding and checking tasks', async t => {
  const { store, task } = await fixture(t);
  setSchedulerMachineReader(async () => ({ cores: 0.5, memory: 1 }));
  const code = { ...task, state: 'queued' as const };
  const check = { ...task, id: 'trial-0002', state: 'checking' as const };
  const repair: Task = { ...code, id: 'trial-0003', worker: {
    epoch: 'trial', spent_ms: 0, tokens: 0,
    landing_fix: { gate: 'tests', failure: 'FAIL answer', extra: '', base: 'base', command: 'node --test' },
  } };
  t.after(() => {
    for (const candidate of [code, check, repair]) finishTaskStart(store, candidate.id);
    setSchedulerMachineReader(idleSchedulerReading);
  });
  const coding = taskStart(store, code);
  const checking = taskStart(store, check);
  const fixing = taskStart(store, repair);
  await Promise.all([coding.poll(), checking.poll(), fixing.poll()]);
  assert.equal(coding.claim(), false);
  assert.equal(checking.claim(), false);
  assert.equal(fixing.claim(), true);
});

test('scenario: release launch runs last, gets one fix round, then Accept anyway lands it', async t => {
  const f = await fixture(t, 'fix-round preserve-latest-export', true);
  const bin = join(f.repo, 'bin');
  await mkdir(bin);
  const script = join(bin, 'xcodebuild');
  await writeFile(script, `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = -derivedDataPath ]; then
    mkdir -p "$2/Build/Products/Release-iphonesimulator/Fake.app"
    exit $?
  fi
  shift
done
exit 1
`);
  await chmod(script, 0o755);
  f.git('add', 'bin');
  f.git('commit', '-qm', 'Add fake simulator build');
  await f.store.saveProject({ checks: [], gates: { tests: 'node --test {files}' }, release_launch_check: true, release_launch_command: './bin/xcodebuild -sdk iphonesimulator -configuration Release build' }, 'trial');
  let launches = 0;
  await f.start(false, { simulator: {
    create: async () => 'owned', exists: async () => true, shutdown: async () => {}, erase: async () => {}, boot: async () => {}, install: async () => {},
    bundleId: async () => 'com.example.fake',
    launch: async () => {
      const task = await f.store.getTask(f.task.id);
      assert.equal(task.gates?.find(gate => gate.key === 'tests')?.status, 'passed');
      assert.ok(task.gates?.every(gate => gate.key === 'launch' || ['passed', 'skipped'].includes(gate.status)));
      return ++launches;
    },
    alive: async () => true, crashReport: async () => 'Fixture crash: missing dynamic import', logTail: async () => 'Fixture simulator output',
  } });
  const stopped = await f.state('stuck');
  const gate = stopped.gates.find((gate: Gate) => gate.key === 'launch');
  assert.equal(launches, 2);
  assert.equal(gate.status, 'failed');
  assert.equal(gate.rounds, 1);
  assert.match(gate.detail, /Fixture crash: missing dynamic import/);
  const fix = (await f.store.readRuns(f.task.id)).findLast(run => run.step === 'code');
  assert.match((await f.store.readRunFiles(f.task.id, fix!.run)).prompt, /Fixture crash: missing dynamic import/);
  assert.match(stopped.needs_you_reason, /after one fix attempt/);
  assert.equal(stuckReason(stopped.needs_you_reason).key, 'fix-rounds');
  const events = await f.store.readEvents(f.task.id);
  const firstLaunch = events.findIndex(event => event.type === 'gate-started' && event.data.gate === 'launch');
  assert.ok(firstLaunch > events.findIndex(event => event.type === 'check-passed' && event.data.gate === 'tests'));
  assert.ok(events.slice(0, firstLaunch).some(event => event.type === 'check-failed' && event.data.gate === 'tests'));
  const accepted = await f.store.transition(f.task.id, 'accept-anyway');
  assert.ok(accepted.ok && accepted.task.state === 'landing');
});

test('scenario: Android release crash and build failure still allow Accept alongside the iOS gate', async t => {
  for (const status of ['crashed', 'did-not-build'] as const) {
    await t.test(status, async t => {
      const f = await fixture(t, 'Fix answer.js', true);
      await mkdir(join(f.repo, 'bin'));
      await mkdir(join(f.repo, 'android'));
      await writeFile(join(f.repo, 'bin', 'xcodebuild'), `#!/bin/sh
while [ "$#" -gt 1 ] && [ "$1" != -derivedDataPath ]; do shift; done
mkdir -p "$2/Build/Products/Release-iphonesimulator/Fake.app"
`, { mode: 0o755 });
      for (const file of ['settings.gradle', 'build.gradle']) await writeFile(join(f.repo, 'android', file), '');
      await writeFile(join(f.repo, 'android', 'gradlew'), status === 'did-not-build' ? '#!/bin/sh\necho "Fixture compile error" >&2\nexit 1\n' : `#!/bin/sh
set -e
output="$FOREMAN_ANDROID_OUTPUT/outputs/apk/release"
mkdir -p "$output"
touch "$output/app-release.apk"
printf '%s' '{"applicationId":"com.example.fake","variantName":"release","elements":[{"outputFile":"app-release.apk"}]}' > "$output/output-metadata.json"
`, { mode: 0o755 });
      f.git('add', 'bin', 'android');
      f.git('commit', '-qm', 'Add fake app builds');
      await f.store.saveProject({ checks: [], gates: { tests: 'node --test {files}' }, release_launch_check: true,
        release_launch_command: './bin/xcodebuild -sdk iphonesimulator -configuration Release build' }, 'trial');
      const device = { name: 'Closed_Pixel', serial: 'emulator-5556', started: { pid: 99, identity: 'fake-emulator' } };
      await f.start(false, {
        simulator: {
          create: async () => 'owned', exists: async () => true, shutdown: async () => {}, erase: async () => {}, boot: async () => {}, install: async () => {},
          bundleId: async () => 'com.example.fake', launch: async () => 1, alive: async () => true, crashReport: async () => undefined, logTail: async () => '',
        },
        androidLaunch: {
          tools: async () => ({
            emulator: '/fake/emulator', env: {}, phones: [], devices: [{ name: device.name, serial: undefined }], running: [],
            adb: async args => args.includes('install') ? 'Success' : args.includes('date') ? '12-19T15:01:00'
              : args.includes('resolve-activity') ? 'com.example.fake/.MainActivity' : args.includes('start') ? 'Status: ok'
                : 'E/AndroidRuntime(19): FATAL EXCEPTION: main\nE/AndroidRuntime(19): Process: com.example.fake, PID: 19',
          }),
          boot: async (_tools, _name, _cwd, _log, _signal, save) => {
            const checking = await f.store.getTask(f.task.id);
            assert.equal(checking.gates?.find(gate => gate.key === 'launch')?.status, 'passed');
            await save(device);
            return device.serial;
          },
          transport: async () => '27', stop: async () => {}, wait: async () => {},
        },
      });
      const ready = await f.state('ready');
      assert.equal(ready.android_launch_check?.status, status);
      assert.equal(ready.gates?.find((gate: Gate) => gate.key === 'launch')?.status, 'passed');
      assert.ok(ready.gates?.every((gate: Gate) => gate.rounds === 0));
      assert.equal(ready.worker.pending_fix, undefined);
      const accepted = await f.store.transition(f.task.id, 'accept');
      assert.ok(accepted.ok && accepted.task.state === 'landing');
    });
  }
});

test('scenario: Page layout stops only on new problems, retries, and allows Accept anyway', async t => {
  const request = 'Quick fixture full';
  const f = await fixture(t, request, true);
  await writeFile(join(f.repo, 'page.css'), 'main { display: grid; }\n');
  f.git('add', 'page.css');
  f.git('commit', '-qm', 'Add demo page');
  await f.store.saveProject({ checks: ['true'], try: [{ name: 'Demo', full: 'demo {port}' }] }, 'trial');
  const existing = { rule: 'touch-target', selector: 'button#start', label: 'Start', element: 'button#start "Start"', message: 'Touch target smaller than 44px' };
  const added = { ...existing, measurement: '40x38px, minimum 44x44px', selector: 'button#save', label: 'Save', element: 'button#save "Save"' };
  await f.start(false, { capturePage: async (_store, _project, task, _command, side, _temp, _signal, visit) => {
    const missingFix = side === 'after' && !(await readFile(join(task.worktree!, 'page.css'), 'utf8')).includes('/* Revised */');
    let width = 0, theme = '';
    await visit({ tree: f.repo, speed: async () => undefined, problems: () => [], tasks: async () => [],
      capture: async (_path, w, color) => { width = w; theme = color; return Buffer.from('screenshot'); },
      layout: () => width === 390 && theme === 'dark' ? missingFix ? [existing, added] : [existing] : [],
    });
  } });
  const stopped = await f.state('stuck');
  assert.match(stopped.needs_you_reason, /^Page layout fails: 1 new layout problem\. First: \/example at 390 wide, dark:.*Save/);
  assert.equal(stuckReason(stopped.needs_you_reason).key, 'layout');
  const failed = stopped.gates.find((gate: Gate) => gate.key === 'layout');
  assert.equal(failed.status, 'failed');
  assert.equal(failed.rounds, 1);
  const fixes = (await f.store.readRuns(f.task.id)).filter(run => run.fix_gate === 'layout');
  assert.equal(fixes.length, 1);
  const fix = await f.store.readRunFiles(f.task.id, fixes[0].run);
  assert.match(fix.prompt, /\/example.*Save.*button#save.*touch-target.*390px dark.*40x38px, minimum 44x44px/);
  assert.doesNotMatch(fix.prompt, /button#start/);
  assert.match(failed.detail, /^1 new problems:.*Save/);
  assert.doesNotMatch(failed.detail, /Start/);
  assert.ok(stopped.worker?.result);
  const plainRetry = transition(stopped, 'retry');
  assert.ok(plainRetry.ok && plainRetry.task.state === 'queued' && plainRetry.task.worker === undefined);
  const note = 'Keep the update and add a comment.';
  assert.ok((await f.store.transition(f.task.id, 'retry', note)).ok);
  const ready = await f.state('ready');
  const codingRuns = (await f.store.readRuns(f.task.id)).filter(run => run.step === 'code' && !run.fix_gate);
  assert.equal(codingRuns.length, 2);
  const { prompt } = await f.store.readRunFiles(f.task.id, codingRuns[1].run);
  assert.ok(prompt.includes(stopped.needs_you_reason) && prompt.includes(note));
  const passed = ready.gates.find((gate: Gate) => gate.key === 'layout');
  assert.equal(passed.status, 'passed');
  assert.equal((await f.store.readRuns(f.task.id)).filter(run => run.fix_gate === 'layout').length, 1);
  assert.equal(passed.detail, 'No new problems (1 were already there before this change).');
  assert.deepEqual(ready.page_check.layout.existing, [{ ...existing, page: '/example', width: 390, theme: 'dark' }]);
  assert.ok(ready.page_check.notes.includes('Already there before this change: /example at 390 wide, dark: Touch target smaller than 44px: button#start "Start"'));

  const second = await f.store.createTask('trial', { title: 'Check layout override', request });
  await f.store.updateTask(second.id, task => ({ ...task, state: 'queued', plan_version: PLAN_VERSION, size: 'small', plan: stopped.plan }));
  await until(async () => (await f.store.getTask(second.id)).state === 'stuck');
  const accepted = await f.store.transition(second.id, 'accept-anyway');
  assert.ok(accepted.ok && accepted.task.state === 'landing');
  assert.equal(accepted.task.gates?.find(gate => gate.key === 'layout')?.status, 'overridden');
});

test('research saves its confidence, method and files alongside its sources', async t => {
  const f = await fixture(t);
  await f.store.updateTask(f.task.id, task => ({ ...task, kind: 'research', steps: ['research'], request: 'How does answer.js work?' }));
  await f.start();
  const ready = await f.state('ready');
  const notes = await f.store.listNotes('trial');
  const saved = notes.find(n => n.file === ready.research.note);
  assert.match(saved?.content ?? '', /Confidence.*High\. The export is explicit\.[\s\S]+How it was found[\s\S]+Looked at[\s\S]+answer.js, line 1[\s\S]+Sources/);
});

test('a deep review uses its stored model and skips the project model trial', async t => {
  const f = await fixture(t);
  const projectRule = { agent: 'codex', model: 'gpt-6.1-sol' } as const;
  const trialRule = { agent: 'claude', model: 'opus' } as const;
  const deepReview = { agent: 'claude', model: 'fable' } as const;
  await writeFile(await f.store.path('models.json'), JSON.stringify({ agents: { claude: [{ id: trialRule.model }, { id: deepReview.model }], codex: [{ id: projectRule.model }] } }));
  await f.store.writeProject({ ...await f.store.getProject('trial'), model_rules: { research: projectRule },
    effort_trial: { step: 'plan', arms: [trialRule, projectRule], started: f.task.created } });
  await f.store.updateTask(f.task.id, task => ({ ...task, kind: 'research', steps: ['research'], deep_review: deepReview }));
  await f.start();
  const ready = await f.state('ready');
  assert.equal(ready.trial_arm, undefined);
  assert.match(ready.team!.reason, /fewer than two independent areas/);
  const run = (await f.store.readRuns(f.task.id)).find(run => run.step === 'research' && run.run !== ready.team?.split_run);
  assert.equal(run?.agent, deepReview.agent);
  assert.equal(run?.model, deepReview.model);
});

test('scenario: a deep review runs one second opinion, including when the first report is already saved', async t => {
  for (const resumed of [false, true]) await t.test(resumed ? 'resumed' : 'fresh', async t => {
    const f = await fixture(t);
    const deepReview = { agent: 'claude', model: 'fable' } as const;
    const secondOpinion = { agent: 'codex', model: 'gpt-6-astra' } as const;
    const allowance = { minutes: 50, tokens: 100_000 };
    const combined = { minutes: 100, tokens: 200_000 };
    await f.store.writeSettings({ ...await f.store.readSettings(), deep_review_budget: allowance });
    await f.store.updateTask(f.task.id, task => ({
      ...task, kind: 'research', steps: ['research'], deep_review: deepReview, second_opinion: secondOpinion, budget: allowance,
    }));
    if (resumed) {
      const report: ResearchReport = {
        question: 'How does answer.js work?', short_answer: 'It returns zero.', recommendation: 'Return 42.',
        findings: [{ title: 'Current answer', detail: 'The code exports zero.', sources: [{ title: 'Code', path: 'answer.js' }] }],
        proposals: [{ title: 'Fix answer', request: 'Return 42.', size: 'small', finding: 1 }], options: [], uncertain: [], flags: [],
      };
      const date = '2026-11-30';
      const result = renderResearch(report, { date, model: deepReview.model, task: f.task.id });
      const note = 'research/first-review.md';
      await f.store.writeNote(f.task.project, note, result + `\n## Follow-up: ${SECOND_OPINION_QUESTION.trim()} (${date})\nUncheckpointed append\n`);
      await f.store.updateTask(f.task.id, task => ({
        ...task, state: 'running', budget: combined, result, research: { report, note, follow_up: SECOND_OPINION_QUESTION },
      }));
    }
    await f.start();
    const ready = await f.state('ready');
    const runs = (await f.store.readRuns(ready.id)).filter(run => run.step === 'research' && run.run !== ready.team?.split_run);
    assert.deepEqual(runs.map(({ agent, model }) => ({ agent, model })), resumed ? [secondOpinion] : [deepReview, secondOpinion]);
    assert.equal(ready.research.follow_up, undefined);
    assert.deepEqual(ready.budget, combined);
    assert.deepEqual(ready.research.report.verdicts.map((v: { verdict: string }) => v.verdict), ['Confirmed', 'Unproven']);
    assert.match(ready.result, /It returns zero\.[\s\S]+## Follow-up:[\s\S]+## Second opinion verdicts/);
    assert.match(ready.result, /Current answer \\\| answer\.js/);
    assert.doesNotMatch(ready.result, /Uncheckpointed append/);
    assert.equal(ready.result.match(/^## Follow-up:/gm)?.length, 1);
    assert.equal((await f.store.readNote(ready.project, ready.research.note)).content, ready.result);
    assert.equal((await f.store.readAttachment(ready.id, 'research-report.md')).toString(), ready.result);
    const readyEvents = () => f.store.readEvents(ready.id).then(events => events.filter(event => event.type === 'report-ready').length);
    await until(readyEvents);
    assert.equal(await readyEvents(), 1);
  });
});

test('scenario: independent Deep review parts reconcile before an automatic second opinion', async t => {
  const f = await fixture(t, 'team-scenario. What does the module export? What does the test expect?');
  const deep = { agent: 'claude', model: 'fable' } as const;
  const other = { agent: 'codex', model: 'gpt-6-astra' } as const;
  await writeFile(await f.store.path('models.json'), JSON.stringify({ agents: { claude: [{ id: deep.model }], codex: [{ id: other.model }] } }));
  await f.store.writeProject({ ...await f.store.getProject('trial'), research_web: false });
  await f.store.updateTask(f.task.id, task => ({ ...task, kind: 'research', steps: ['research'], deep_review: deep }));
  await f.start();
  const ready = await f.state('ready');
  const team: ResearchTeam = ready.team!;
  const runs = await f.store.readRuns(f.task.id);
  assert.deepEqual(runs.map(run => run.run), [1, 2, 3, 4, 5]);
  assert.deepEqual(team.parts.map(part => part.state), ['done', 'done']);
  assert.deepEqual(team.parts.map(part => part.run).sort(), [2, 3]);
  assert.equal(team.phase, 'finished');
  assert.equal(team.split_run, 1);
  const tokens = runs.map(run => run.tokens.input + run.tokens.output);
  assert.equal(team.tokens_total, tokens.reduce((sum, count) => sum + count, 0));
  assert.equal(team.tokens_overhead, tokens[0] + tokens[3]);
  assert.equal((await f.store.readUsage()).filter(run => run.task === f.task.id).length, 5);
  assert.match((await f.store.readRunFiles(f.task.id, 4)).prompt, /FOREMAN_RESEARCH_RECONCILE/);
  assert.equal(team.automatic_second_opinion, true);
  assert.deepEqual(ready.second_opinion, other);
  assert.deepEqual(ready.budget, f.task.budget);
  assert.equal(ready.research.report.verdicts.length, 2);
});

test('scenario: a review the provider rejects as too long stops with the too-large reason', async t => {
  const f = await fixture(t, 'Fix answer.js prompt-too-long', true);
  await f.store.updateTask(f.task.id, task => ({ ...task, requested_gates: ['review'] }));
  await f.start();
  const stopped = await f.state('stuck');
  assert.match(stopped.needs_you_reason, /^This task has grown too large for one agent: 1 files, 0 fix rounds\./);
  assert.match(stopped.needs_you_reason, /Split this task/);
  assert.doesNotMatch(stopped.needs_you_reason, /unknown|Couldn't finish the task/);
  const runs = await f.store.readRuns(f.task.id);
  assert.ok(runs.some(run => run.step === 'review' && run.agent === 'claude' && run.exit === 1));
});

test("scenario: a large review keeps the task's planned files whole and notes the trim once", async t => {
  const f = await fixture(t, 'Fix answer.js review-trimmed', true);
  await f.store.updateTask(f.task.id, task => ({ ...task, files: ['answer.js'], requested_gates: ['review'] }));
  await f.start();
  const ready = await f.state('ready');
  const review = (await f.store.readReviews(ready.id)).find(record => record.step === 'review');
  assert.equal(review?.result, 'passed');
  const trims = (await f.store.readEvents(ready.id)).filter(event => event.type === 'prompt-trimmed');
  assert.deepEqual(trims.map(event => event.data), [{ step: 'review', summarised: 1, total: 3 }]);
});

test('scenario: a plan check the provider rejects as too long uses the original plan', async t => {
  const f = await fixture(t, 'Fix answer.js approval-needed critic-prompt-too-long');
  await f.store.writeProject({ ...await f.store.getProject('trial'), plan_critic: true });
  await f.start();
  const task = await f.state('plan-ready');
  assert.match(task.plan, /Fix answer\.js and run node --test\./);
  assert.equal(task.plan_findings, undefined);
  const events = await f.store.readEvents(task.id);
  assert.match(events.find(event => event.type === 'plan-critic')?.text ?? '', /Using the original plan\./);
  assert.ok((await f.store.readRuns(task.id)).some(run => run.step === 'critic' && run.exit === 1));
});

test('scenario: an invalid plan check preserves automatic queueing for a small plan', async t => {
  const f = await fixture(t, 'Fix answer.js broken-critic');
  await f.store.writeProject({ ...await f.store.getProject('trial'), plan_critic: true });
  await f.start();
  await f.state('ready');
  const events = await f.store.readEvents(f.task.id);
  assert.match(events.find(event => event.type === 'plan-critic')?.text ?? '', /Using the original plan\./);
  assert.ok(events.some(event => event.type === 'queued' && event.data.action === 'plan-ready'));
});

for (const failure of ['sent-back', 'missing-answer', 'invalid-areas', 'invalid-files']) test('scenario: task planning recovers from ' + failure, async t => {
  const f = await fixture(t);
  const sentBack = failure === 'sent-back';
  if (sentBack) await f.store.saveProject({ approve_plans_automatically: false }, 'trial');
  const draft = { outcome: 'code', size: 'medium', files: ['answer.js'], steps: ['code', 'check'], plan_markdown: 'Original plan.', done_when: 'The answer test passes.' };
  const invalid = failure === 'invalid-files' ? { ...draft, files: ['client/public/help/'] } :
    failure === 'invalid-areas' ? { ...draft, areas: { 'another.js': ['Change the answer'] } } : 'No structured answer.';
  const reason = failure === 'invalid-files' ? 'The planner returned invalid project-relative files.' :
    failure === 'invalid-areas' ? 'The planner returned invalid file areas.' : 'The agent finished without the structured answer Foreman asked for.';
  const answers = sentBack ? [draft, invalid, invalid, { ...draft, plan_markdown: 'Replacement plan.' }] : [invalid, invalid];
  const stub = join(f.root, 'plan-answers.mjs');
  await writeFile(stub, `import ${JSON.stringify(new URL('./fixtures/provider-status.mjs', import.meta.url).href)};
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
if (process.argv.includes('--help') || process.argv.includes('models')) process.exit(0);
const prompt = readFileSync(0, 'utf8');
const counter = ${JSON.stringify(join(f.root, 'plan-calls'))};
const call = existsSync(counter) ? Number(readFileSync(counter, 'utf8')) : 0;
writeFileSync(counter, String(call + 1));
const answers = ${JSON.stringify(answers)};
if (!prompt.includes('FOREMAN_STEP: plan') || call >= answers.length) throw new Error('Unexpected agent call.');
if (call === ${sentBack ? 2 : 1} && !prompt.includes(${JSON.stringify(reason)})) throw new Error('The retry did not explain the rejected answer.');
const result = typeof answers[call] === 'string' ? answers[call] : JSON.stringify(answers[call]);
if (process.argv.includes('-p')) {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', result, session_id: 'plan-fixture', usage: {}, is_error: false }));
} else {
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: result } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: {} }));
}
`);
  const settings = await f.store.readSettings();
  const cli = { command: process.execPath, args: [stub] };
  await f.store.writeSettings({ ...settings, worker: { ...settings.worker, executables: { claude: cli, codex: cli } } });
  const worker = await f.start();
  const settled = () => until(async () => !worker.live().active.includes(f.task.id));
  if (sentBack) {
    assert.match((await f.state('plan-ready')).plan, /Original plan/);
    await settled();
    assert.ok((await f.store.transition(f.task.id, 'change-plan', 'Revise the plan')).ok);
  }
  const stuck = await f.state('stuck');
  await settled();
  assert.ok(stuck.needs_you_reason.includes(reason), stuck.needs_you_reason);
  const events = () => f.store.readEvents(f.task.id);
  assert.equal((await events()).filter(event => event.type === 'plan-retry').length, 1);
  assert.deepEqual((await f.store.readRuns(f.task.id)).map(run => run.step), Array(sentBack ? 3 : 2).fill('plan'));
  if (sentBack) {
    assert.match(stuck.plan, /Original plan/);
    assert.ok((await f.store.transition(f.task.id, 'retry')).ok);
    assert.match((await f.state('plan-ready')).plan, /Replacement plan/);
    await settled();
    assert.deepEqual((await f.store.readRuns(f.task.id)).map(run => run.step), Array(4).fill('plan'));
    assert.ok(!(await events()).some(event => event.type === 'run-started'));
  }
});

test('scenario: an idle worker skips task scans and remembers settled proposals', async t => {
  const { saveProposal } = await import('../src/core/proposals.ts');
  const { store, task, start } = await fixture(t);
  const proposalId = 'a1';
  await saveProposal(store, {
    id: proposalId, project: task.project, kind: 'rule-add', title: 'Add a rule', why: 'Test settlement',
    path: 'AGENTS.md', before: null, after: 'Run the checks.', created: task.created, status: 'approved', task: task.id,
  });
  await store.updateTask(task.id, current => ({ ...current, state: 'done', proposal_id: proposalId, unlanded: 1 }));
  // Improvement checks include the seeded project and read proposals for their skill inventories.
  const improvementState = JSON.stringify({ retry_after: Date.now() + 60_000 });
  for (const project of await store.listProjects()) {
    await writeFile(await store.path('projects', project.id, 'improvement.json'), improvementState);
  }
  const scans = t.mock.method(store, 'listTasks').mock;
  const paths = t.mock.method(store, 'path').mock;
  const proposalReads = () => paths.calls.filter(call => call.arguments.at(-1) === proposalId + '.json').length;
  const worker = await start();
  const initialScans = scans.callCount();
  assert.equal(proposalReads(), 1);

  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(scans.callCount(), initialScans);
  assert.equal(proposalReads(), 1);

  await store.writeSettings({ ...await store.readSettings(), landing_batch_size: 2 });
  assert.ok(scans.callCount() > initialScans, 'a settings change wakes the worker immediately');
  assert.equal(await worker.pauseWhenIdle(), true);
  assert.equal(proposalReads(), 1, 'a new pass skips already settled proposals');
});

test('scenario: dependency bumps go through planning with quick changes enabled', async t => {
  const f = await fixture(t);
  await f.store.writeProject({ ...await f.store.getProject('trial'), fast_lane: { off: false } });
  const task = await f.store.createTask('trial', { title: 'Fix the answer', request: 'Bump the sqlite3 package to the fixed version.' });
  assert.equal(task.lane, 'full');
  const full = ['Add the lodash package', 'Remove the unused moment dependency', 'Upgrade React',
    'Update lodash to 4.17.21', 'Move express to 4.21.0', 'Move lodash to a fixed version'];
  const quick = ['Update the line height to 1.5', 'Move the button 2.5rem', 'Move the button to 2.5rem', 'Ping version 2.5', 'Movie version 2.5', 'Add a package size column'];
  for (const title of [...full, ...quick]) {
    const candidate = await f.store.createTask('trial', { title, request: '', backlog: true });
    assert.equal(candidate.lane, full.includes(title) ? 'full' : 'fast', title);
  }
  for (const edit of ['title', 'request', 'chat'] as const) {
    const candidate = await f.store.createTask('trial', { title: 'Fix the answer', request: '', backlog: true });
    assert.equal(candidate.lane, 'fast');
    if (edit === 'chat') assert.ok((await f.store.transition(candidate.id, 'quick')).ok);
    const updated = edit === 'chat' ? await f.store.amendTask(candidate.id, 'Move express to 4.21.0') :
      await f.store.editTask(candidate.id, { [edit]: 'Move express to 4.21.0' });
    assert.equal(updated.lane, 'full');
    assert.equal(updated.plan, '');
    assert.deepEqual(updated.steps, ['plan', 'code', 'check']);
  }
  await f.start();
  await until(async () => (await f.store.readRuns(task.id)).length > 0);
  assert.equal((await f.store.readRuns(task.id))[0].step, 'plan');
});

for (const missing of [false, true]) test(`scenario: db-0080 registry recovery ${missing ? 'asks for the missing fact' : 'replans and delivers the tarball file'}`, async t => {
  const f = await fixture(t, 'registry-recovery ' + (missing ? 'missing-fact' : 'Fix answer.js'), true);
  await f.store.updateTask(f.task.id, task => ({ ...task, lane: 'fast', lane_source: 'auto' }));
  const tar = Buffer.alloc(2048);
  const content = 'sqlite_version=3.52.0';
  tar.write('package/deps/common-sqlite.gypi');
  tar.write(content.length.toString(8).padStart(11, '0'), 124);
  tar.write(content, 512);
  const bytes = gzipSync(tar);
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
  const registry = new URL(process.env.npm_config_registry || 'https://registry.npmjs.org/');
  const tarball = new URL('sqlite3.tgz', registry).href;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url === tarball) return new Response(new Uint8Array(bytes));
    if (url === new URL('sqlite3', registry).href) return Response.json({ versions: {
      '6.0.1': { name: 'sqlite3', version: '6.0.1', dist: { tarball, integrity } },
    } });
    return new Response(null, { status: 404 });
  });
  await f.start();
  const task = await f.state(missing ? 'stuck' : 'ready');
  const events = await f.store.readEvents(task.id);
  assert.equal(task.lane, 'full');
  assert.equal(events.filter(event => event.type === 'package-replan' && event.data.to === 'planning').length, 1);
  assert.equal(events.filter(event => ['stuck', 'questions', 'plan-ready', 'decision-needed'].includes(event.type)).length, Number(missing));
  assert.deepEqual((await f.store.readRuns(task.id)).filter(run => ['code', 'plan'].includes(run.step)).map(run => run.step),
    missing ? ['code', 'plan'] : ['code', 'plan', 'code']);
  if (missing) assert.match(task.needs_you_reason, /Which sqlite3 release should be used\? Add the answer in a note/);
  else {
    assert.equal(task.package_plan_done, true);
    const revision = transition(task, 'request-changes', 'Use a different dependency.');
    assert.ok(revision.ok);
    assert.equal(revision.task.package_fact, undefined);
    assert.equal(revision.task.package_plan_done, undefined);

    const running = { ...revision.task, state: 'running' as const, lane_source: 'owner' as const };
    const recovery = transition(running, 'package-replan', 'Verify the new dependency release');
    assert.ok(recovery.ok);
    assert.equal(recovery.task.lane_source, 'owner');
    assert.deepEqual(recovery.task.replan?.files, running.files);

    for (const [lane, sameScope, risk, expected] of [
      ['full', false, 'normal', 'plan-ready'], ['full', true, 'normal', 'queued'], ['fast', undefined, 'normal', 'queued'], ['fast', undefined, 'low', 'queued'],
      ['full', true, 'high', 'plan-ready'], ['fast', undefined, 'high', 'plan-ready'], ['fast', undefined, undefined, 'plan-ready'],
    ] as const) {
      const replanned = transition({ ...running, lane, lane_source: 'auto', replan: undefined }, 'package-replan', 'Verify the release');
      assert.ok(replanned.ok);
      assert.equal(Boolean(replanned.task.replan), lane === 'full');
      const planned = transition({ ...replanned.task, size: expected === 'queued' ? 'large' : 'small', plan_risk: risk, plan_risk_approved: undefined,
        replan: replanned.task.replan && { ...replanned.task.replan, same_scope: sameScope } }, 'plan-ready');
      assert.ok(planned.ok);
      assert.equal(planned.task.state, expected, `${lane} ${sameScope} ${risk}`);
      assert.equal(planned.task.plan_risk_approved, expected === 'queued' ? risk : undefined);
    }

    const accepted = { id: 'change', head: 'abc' };
    const landing: Task = { ...task, state: 'landing', landing: { checks_pending: true },
      accepted_change: accepted, reviewed_change: accepted, carry_acceptance: true, since_accepted: [] };
    const stopped = transition(landing, 'stuck', 'Published package information is missing. Which sqlite3 release should be used?');
    assert.ok(stopped.ok);
    const retried = transition(stopped.task, 'retry', 'Use the published release.');
    assert.ok(retried.ok);
    assert.equal(retried.task.state, 'planning');
    for (const key of ['landing', 'accepted_change', 'reviewed_change', 'carry_acceptance', 'since_accepted'] as const)
      assert.equal(retried.task[key], undefined, key);
    const stoppedAgain = transition(retried.task, 'stuck', 'The project could not be prepared.');
    assert.ok(stoppedAgain.ok);
    const triedAgain = transition(stoppedAgain.task, 'retry');
    assert.ok(triedAgain.ok);
    assert.equal(triedAgain.task.state, 'queued');

    for (const special of [{ feature_work: { action: 'finish' } as Task['feature_work'] },
      { reverts: { task: task.id, commit: 'abc' } }, { proposal_id: 'proposal' }]) {
      const landing = { ...running, ...special, state: 'landing' as const };
      assert.equal(transition(landing, 'package-replan', 'Verify the release').ok, false);
      const stop = transition(landing, 'stuck', 'Published package information is missing. Verify the release.');
      assert.ok(stop.ok);
      const retry = transition(stop.task, 'retry', 'Use the published release.');
      assert.ok(retry.ok);
      assert.equal(retry.task.state, 'landing');
    }
  }
});

test('scenario: db-0080 registry recovery waits for approval when the plan is high risk', async t => {
  const f = await fixture(t, 'registry-recovery high-risk', true);
  await f.store.updateTask(f.task.id, task => ({ ...task, lane: 'fast', lane_source: 'auto' }));
  await f.start();
  const task = await f.state('plan-ready');
  assert.equal(task.plan_risk, 'high');
  assert.equal(task.plan_risk_approved, undefined);
  const events = await f.store.readEvents(task.id);
  assert.equal(events.filter(event => event.type === 'package-replan' && event.data.to === 'planning').length, 1);
  assert.ok(!events.some(event => ['stuck', 'questions'].includes(event.type)));
  assert.deepEqual((await f.store.readRuns(task.id)).filter(run => ['code', 'plan'].includes(run.step)).map(run => run.step), ['code', 'plan']);
  const approved = transition(task, 'approve');
  assert.ok(approved.ok);
  assert.equal(approved.task.state, 'queued');
  assert.equal(approved.task.plan_risk_approved, 'high');
});

test('scenario: db-0080 registry recovery with a sensitive operation still queues', async t => {
  const f = await fixture(t, 'registry-recovery sensitive-operation', true);
  await f.store.updateTask(f.task.id, task => ({ ...task, lane: 'fast', lane_source: 'auto' }));
  await f.start();
  const queued = async () => (await f.store.readEvents(f.task.id)).find(event => event.data.action === 'plan-ready');
  assert.equal((await until(queued, 15000)).data.to, 'queued');
  assert.equal((await f.store.getTask(f.task.id)).plan_risk, 'high');
});

test('scenario: an owner-chosen quick change can replan an npm registry block into a decision', async t => {
  const f = await fixture(t, 'registry-recovery release-decision', true);
  await f.store.writeProject({ ...await f.store.getProject('trial'), fast_lane: { off: false }, approve_plans_automatically: false });
  await f.store.updateTask(f.task.id, task => ({ ...task, lane: 'fast', lane_source: 'owner' }));
  await f.start();
  const waiting = await f.state('plan-ready');
  assert.equal(waiting.plan_risk, 'high');
  assert.equal(waiting.plan_risk_approved, undefined);
  assert.ok((await f.store.transition(waiting.id, 'approve')).ok);
  const task = await f.state('decision');
  assert.equal(task.lane, 'full');
  assert.match(task.decision!.report, /No sqlite3 release with the fix has been published/);
  const events = await f.store.readEvents(task.id);
  assert.equal(events.filter(event => event.type === 'package-replan').length, 1);
  assert.ok(!events.some(event => ['stuck', 'questions'].includes(event.type)));
});

for (const request of ['sandbox-blocked-plan', 'sandbox-blocked-code', 'sandbox-tool-denial']) test('scenario: db-0009 sandbox limit stops as Stuck, not a decision — ' + request, async t => {
  const f = await fixture(t, request, request !== 'sandbox-blocked-plan');
  await f.start();
  const task = await f.state('stuck');
  assert.match(task.needs_you_reason, /^The agent's sandbox stopped it: .*\.git\/objects/);
  assert.ok(task.agent_note.includes(request === 'sandbox-tool-denial'
    ? 'I could not finish the requested work.' : '"sandbox_blocked"'));
  assert.equal(task.result, '### What went wrong\n\n' + task.needs_you_reason + '\n\n### Agent’s final message\n\n' + task.agent_note);
  assert.equal(task.decision, undefined);
  assert.ok(!(await f.store.readEvents(task.id)).some(event => event.type === 'decision-needed'));
});

test('scenario: sandbox errors quoted in structured results do not stop the run', async t => {
  const report = await fixture(t, 'sandbox-prose', true);
  await report.start();
  assert.match((await report.state('decision')).decision.report, /EPERM in the sandbox: Operation not permitted/);
});

test('scenario: a sandbox refusal while running tests hands over to checks', async t => {
  const f = await fixture(t, 'sandbox-test-run', true);
  await f.start();
  const task = await f.state('ready');
  assert.match(task.result, /focused Node 26 worker tests\..*Foreman's checks run the tests\./);
});

test('scenario: a sandbox refusal creating a test fixture still stops as Stuck', async t => {
  const f = await fixture(t, 'sandbox-test-fixture', true);
  await f.start();
  const task = await f.state('stuck');
  assert.match(task.needs_you_reason, /^The agent's sandbox stopped it: .*create the signing fixture/);
});

test('scenario: a completion summary quoting a sandbox error gets normal no-change handling', async t => {
  const code = await fixture(t, 'sandbox-summary', true);
  await code.start();
  const task = await code.state('stuck');
  assert.equal(task.needs_you_reason, 'The agent finished without changing anything.');
  assert.match(task.agent_note, /could not read \.git\/objects in the sandbox/);
});

for (const stillBlocked of [false, true]) test('scenario: db-0012 retries a restricted Git read once — ' + (stillBlocked ? 'still blocked' : 'continues'), async t => {
  const f = await fixture(t, 'restricted-git-retry' + (stillBlocked ? ' still-blocked' : ''), true);
  await f.store.writeProject({ ...await f.store.getProject('trial'), share_agents: { '.gitignore': false } });
  await f.start();
  const task = await f.state(stillBlocked ? 'stuck' : 'ready');
  const runs = (await f.store.readRuns(task.id)).filter(run => run.step === 'code');
  assert.equal(runs.length, 2);
  for (const run of runs) {
    const { prompt } = await f.store.readRunFiles(task.id, run.run);
    assert.match(prompt, /git status, git log, git diff and git show will fail here/);
    assert.match(prompt, /Read and edit the files directly\. Foreman records and commits your changes/);
    assert.equal(prompt.includes('Foreman is retrying because the previous attempt reported a blocked Git read.'), run === runs[1]);
  }
  if (stillBlocked) assert.match(task.needs_you_reason, /sandbox stopped it: .*git status/);
  else assert.equal(await readFile(join(task.worktree, 'answer.js'), 'utf8'), 'export const answer = 42;\n');
});

test('scenario: a product decision about location permission reaches Decide', async t => {
  const f = await fixture(t, 'nearby-birds-decision', true);
  await f.start();
  const task = await f.state('decision');
  assert.deepEqual(task.decision.choices.map((choice: { label: string }) => choice.label), ['Choose a location', 'Show all birds']);
});

for (const newFinding of [false, true]) test(newFinding
  ? 'scenario: a new blocker alongside approved findings reaches Decide'
  : 'scenario: Foreman answers an approved decision once and the repeat reaches Decide', async t => {
  const f = await fixture(t, 'approved-finding-decision' + (newFinding ? ' new-finding' : ''), true);
  await f.store.updateTask(f.task.id, task => ({ ...task, state: 'plan-ready', outcome: 'code',
    plan: '## Before you approve\n\n- Keep the existing test. — Suggested fix: Edit answer.js only.\n- Use the existing answer screen. — Suggested fix: Keep the route.\n\n## Done when\n- The answer screen was removed after approval.\n',
  }));
  assert.ok((await f.store.transition(f.task.id, 'approve')).ok);
  await f.start();
  const task = await f.state('decision');
  assert.equal(task.decision.report.includes('The answer screen was removed after approval.'), newFinding);
  const events = await f.store.readEvents(task.id);
  assert.deepEqual(events.filter(event => event.type === 'approved-decision-answered').map(event => event.text),
    newFinding ? [] : ['Build the plan as approved']);
  assert.equal(events.filter(event => event.type === 'decision-needed').length, 1);
  const codingRuns = (await f.store.readRuns(task.id)).filter(run => run.step === 'code');
  assert.equal(codingRuns.length, newFinding ? 1 : 2);
  for (const [index, run] of codingRuns.entries()) {
    const { prompt } = await f.store.readRunFiles(task.id, run.run);
    assert.match(prompt, /The approved plan settles every item under Before you approve and Needs approval/);
    assert.equal(prompt.includes('Build the plan as approved'), index === 1);
  }
  if (!newFinding) {
    assert.ok((await f.store.transition(task.id, 'choose', 'Use 42 and keep the test.')).ok);
    const ready = await f.state('ready');
    assert.match(ready.request, /Owner's decision: Use 42 and keep the test\./);
  }
});

for (const request of ['unsupported-choice', 'one-usable-choice']) test('scenario: decision choices Foreman cannot carry out are dropped — ' + request, async t => {
  const f = await fixture(t, request, true);
  await f.start();
  const task = await f.state('stuck');
  assert.equal(task.decision, undefined);
  assert.equal(task.agent_note, 'Two approaches were considered.');
  if (request === 'unsupported-choice') {
    assert.match(task.needs_you_reason, /None of the agent's choices.*Choose how to proceed/);
  } else {
    assert.match(task.needs_you_reason, /only one choice.*"Change the answer"/);
    assert.ok((await f.store.transition(task.id, 'retry')).ok);
    assert.match((await f.state('ready')).request, /Owner's decision: Change the answer — Return 42/);
  }
});

for (const history of ['straight', 'clash', 'merge']) test('scenario: task from a branch gets its commits before coding — ' + history, async t => {
  const f = await fixture(t, 'verify-branch no-change', true, '', 'feature');
  f.git('switch', '-qc', 'feature');
  await writeFile(join(f.repo, 'first.txt'), 'first');
  f.git('add', 'first.txt'); f.git('commit', '-qm', 'First change');
  if (history === 'merge') f.git('switch', '-qc', 'side');
  await writeFile(join(f.repo, 'feature.txt'), 'feature');
  f.git('add', 'feature.txt'); f.git('commit', '-qm', 'Feature work');
  if (history === 'merge') {
    f.git('switch', '-q', 'feature'); f.git('merge', '--no-ff', '-qm', 'Merge side', 'side');
  }
  const head = f.git('rev-parse', 'feature');
  f.git('switch', '-q', 'main');
  if (history === 'clash') {
    await writeFile(join(f.repo, 'feature.txt'), 'base');
    f.git('add', 'feature.txt'); f.git('commit', '-qm', 'Conflicting base');
  }
  let first: string | undefined;
  if (history === 'straight') {
    const worktree = join(f.root, 'worktrees', 'trial', f.task.id);
    // Simulate a copy interrupted after its first commit, before Foreman recorded the import.
    f.git('worktree', 'add', '-b', 'foreman/' + f.task.id, worktree, 'main');
    f.git('-C', worktree, 'cherry-pick', '-x', 'feature^');
    first = f.git('-C', worktree, 'rev-parse', 'HEAD');
  }
  await f.start();
  const task = await f.state('stuck');
  const git = (...args: string[]) => f.git('-C', task.worktree, ...args);
  if (history === 'straight') {
    assert.equal(task.needs_you_reason, 'The agent finished without changing anything.');
    assert.deepEqual(task.from_branch_copied, { branch: 'feature', head, commits: 2 });
    const imported = git('rev-parse', 'HEAD');
    assert.equal(git('rev-parse', 'HEAD^'), first);
    assert.equal(await readFile(join(task.worktree, 'feature.txt'), 'utf8'), 'feature');
    assert.ok((await f.store.transition(task.id, 'retry', 'try now')).ok);
    await f.state('ready');
    assert.equal(git('rev-parse', 'HEAD^'), imported);
    assert.equal((await f.store.readEvents(task.id)).filter(e => e.type === 'from-branch').length, 1);
  } else {
    assert.match(task.needs_you_reason, history === 'merge' ? /Branch feature contains merge commits/ : /commit [a-f0-9]+ clashes in feature.txt/);
    assert.equal(task.from_branch_copied, undefined);
    assert.equal(git('rev-parse', 'HEAD'), task.base);
    assert.equal(git('status', '--porcelain'), '');
    assert.throws(() => git('rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD'));
    assert.equal((await f.store.readRuns(task.id)).length, 0);
  }
});

test('scenario: an unaffected older plan runs to Ready', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  await f.store.updateTask(f.task.id, task => ({ ...task, plan_version: PLAN_VERSION - 1 }));
  await f.start(); await f.state('ready');
  assert.equal(await ownerCount(f), 0);
});

test('scenario: provider capacity stop waits, then reruns the same step without spending an attempt', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const { store, task } = f;
  const settings = await store.readSettings(), cli = settings.worker!.executables!.codex!;
  const stub = join(f.root, 'capacity-once.mjs');
  await writeFile(stub, `import { existsSync, writeFileSync } from 'node:fs';
const marker = ${JSON.stringify(join(f.root, 'capacity-seen'))};
if (process.argv.includes('exec') && !existsSync(marker)) {
  writeFileSync(marker, '');
  const message = 'Selected model is at capacity. Please try a different model.';
  console.log(JSON.stringify({ type: 'error', message }));
  console.log(JSON.stringify({ type: 'turn.failed', error: { message } }));
  process.exitCode = 1;
} else await import(${JSON.stringify(cli.args![0])});
`);
  await store.writeSettings({ ...settings, worker: { ...settings.worker, executables: { ...settings.worker!.executables, codex: { ...cli, args: [stub] } } } });
  const scans = t.mock.method(store, 'listTasks').mock;
  const worker = await f.start();
  const paused = await until(async () => {
    const current = await store.getTask(task.id);
    assert.notEqual(current.state, 'stuck', current.needs_you_reason);
    return current.worker?.pause?.retry && !worker.live().active.includes(task.id) && current;
  });
  assert.equal(paused.state, 'running');
  assert.equal(paused.needs_you, false);
  assert.match(paused.worker.pause.reason, /^The model is at capacity; trying again at \d{1,2}:\d{2} [ap]m\.$/);
  const scanned = scans.callCount();
  await until(async () => scans.callCount() >= scanned + 3);
  assert.ok(Date.now() < paused.worker.pause.until);
  assert.deepEqual((await store.readRuns(task.id)).map(run => [run.step, run.exit]), [['code', 1]]);

  await store.updateTask(task.id, current => { current.worker!.pause!.until = Date.now(); return current; });
  const ready = await f.state('ready');
  assert.deepEqual((await store.readRuns(task.id)).filter(run => run.step === 'code').map(run => [run.agent, run.exit]), [['codex', 1], ['codex', 0]]);
  assert.equal(ready.escalation, undefined);
  assert.ok(!(await store.readEvents(task.id)).some(event => ['retried', 'stuck', 'escalated'].includes(event.type)));
});

test('scenario: foreman-0134 keeps the report after one stale-plan approval', async t => {
  const f = await fixture(t, 'foreman-0134', true);
  await f.store.updateTask(f.task.id, task => ({ ...task, outcome: 'decision', plan_version: PLAN_VERSION - 1, plan: 'Write one report note in `.foreman/context/notes/research/`.' }));
  await f.start(); assert.equal((await f.state('plan-ready')).plan_stale, true);
  await f.store.transition(f.task.id, 'approve');
  const task = await f.state('decision');
  assert.ok((await f.store.readNote(task.project, task.research.note)).content.includes(task.decision.report));
  assert.equal((await f.store.readEvents(task.id)).filter(event => event.type === 'decision-needed').length, 1);
  assert.equal(await ownerCount(f), 1);
});

test('an answered decision with uncommitted work is saved before the ask and then checked', async t => {
  // Preparation leaves the bump uncommitted; Foreman commits it before asking, so the repeat sees the same clean copy.
  const f = await fixture(t, 'ibird-0038', true, `printf '{"type":"module","dependencies":{"expo":"1.2.3"}}' > package.json`);
  await f.store.updateTask(f.task.id, task => ({ ...task, files: ['package.json'] }));
  await f.start();
  await f.state('decision');
  await f.store.transition(f.task.id, 'choose', 'Check the branch.');
  await f.state('ready');
  const asks = (await f.store.readEvents(f.task.id)).filter(event => event.data.ask?.kind === 'decide');
  assert.equal(asks[0].data.ask!.copy.dirty, false);
  assert.ok(asks.some(event => event.type === 'ask-default' && event.data.ask!.default === 'checks'));
});

test('scenario: the owner finishes the work in a terminal and retries once', async t => {
  const f = await fixture(t, 'no-change', true); await f.start();
  const task = await f.state('stuck');
  await writeFile(join(task.worktree, 'answer.js'), 'export const answer = 42;\n');
  execFileSync('git', ['-C', task.worktree, 'commit', '-qam', 'Finish the answer']);
  await f.store.transition(task.id, 'retry'); await f.state('ready');
  assert.equal(await ownerCount(f), 1);
});

test('login handover pauses queued starts but refuses to pause an active worker', async t => {
  const f = await fixture(t, 'hang', true);
  const worker = await f.start(true);
  await new Promise(r => setTimeout(r, 100));
  assert.equal((await f.store.getTask(f.task.id)).state, 'queued');
  assert.equal((await f.store.readRuns(f.task.id)).length, 0);
  worker.resume();
  await f.state('running');
  assert.equal(await worker.pauseWhenIdle(), false);
  assert.equal((await f.store.getTask(f.task.id)).state, 'running');
});

test('inbox reaches ready with independent checks, receipts, usage, learnings, diff and accept cleanup', async t => {
  const f = await fixture(t);
  const oldFacts = await f.store.writeNote('trial', 'trial-0000-facts.md', '# Earlier project facts\n');
  const settings = await f.store.readSettings();
  await f.store.writeSettings({ ...settings, model_rules: { ...settings.model_rules, plan: { agent: 'claude', model: 'opus', effort: 'medium' } } });
  const worker = await f.start(); const ready = await f.state('ready');
  assert.equal(ready.needs_you, true); assert.match(ready.plan, /Done when/);
  assert.deepEqual(ready.check_steps, ['Open the answer screen. Expect 42.']);
  assert.deepEqual(ready.watch_for, ['Other answers still open.']);
  assert.equal(ready.change_report?.file_reasons[0]?.reason, 'Set the correct answer.');
  assert.match(ready.result, /How to check it/); assert.match(ready.result, /Also watch for/);
  assert.match(ready.result, /Corrected the answer/); assert.match(ready.result, /passed/);
  assert.equal((await readFile(join(ready.worktree, 'answer.js'), 'utf8')).trim(), 'export const answer = 42;');
  assert.equal(f.git('show', 'main:answer.js').trim(), 'export const answer = 0;');
  const runs = await f.store.readRuns(f.task.id); assert.equal(runs.length, 2);
  assert.ok(runs.every(r => r.ended && r.exit === 0 && r.tokens.input === 100 && r.session_id));
  const claudeRun = runs.find(r => r.agent === 'claude')!;
  assert.equal(claudeRun.effort_requested, 'medium');
  assert.equal(claudeRun.effort_reported, null);
  assert.equal(claudeRun.usage?.total_cost_usd, 0.012);
  assert.equal(claudeRun.usage?.num_turns, 2);
  assert.equal(claudeRun.usage?.duration_ms, 1234);
  assert.equal(claudeRun.usage?.subtype, 'success');
  assert.equal(claudeRun.usage?.cost_is_estimate, true);
  assert.equal(claudeRun.model, 'opus');
  assert.deepEqual(claudeRun.usage?.modelUsage, { 'claude-fixture': { inputTokens: 80, outputTokens: 10, cacheReadInputTokens: 20, cacheCreationInputTokens: 0, costUSD: 0.012 } });
  const usage = await f.store.readUsage();
  assert.equal(usage.length, 2);
  assert.deepEqual(usage.find(r => r.agent === 'claude')?.usage, claudeRun.usage);
  const files = await f.store.readRunFiles(f.task.id, 2); assert.match(files.prompt, /no push/i); assert.match(files.transcript, /file_change/);
  const factNotes = (await f.store.listNotes('trial')).filter(note => note.file.startsWith('topic-') || note.file.endsWith('-facts.md'));
  assert.deepEqual(factNotes, [oldFacts]);
  const lessons = await readFile(await f.store.path('projects', 'trial', 'lessons.jsonl'), 'utf8');
  assert.ok(!lessons.trim().split('\n').some(line => JSON.parse(line).kind === 'learned'));
  await f.store.transition(f.task.id, 'accept');
  await until(async () => (await f.store.readEvents(f.task.id)).some(e => e.type === 'worktree-removed'));
  assert.deepEqual((await f.store.getTask(ready.id)).change_report, ready.change_report);
  assert.ok(f.git('branch', '--list', ready.branch));
  assert.ok((await f.store.readEvents(f.task.id)).some(e => e.text === 'This project has no remote, so nothing was pushed.'));
  await assert.rejects(readdir(ready.worktree), /ENOENT/);
  await worker.stop();
});

test('a code result wrapped in a JSON fence still reaches the project checks', async t => {
  const f = await fixture(t, 'wrapped-code', true); await f.start();
  const task = await f.state('ready');
  assert.match(task.result, /Corrected the answer/);
});

for (const step of ['plan', 'code']) test(`wrong-project ${step} stops unresolved without allowing acceptance`, async t => {
  const f = await fixture(t, `wrong-project-${step}`, step === 'code'); await f.start();
  const task = await f.state('stuck');
  assert.match(task.needs_you_reason, /Wrong project: this work belongs in other/);
  assert.deepEqual(task.mismatch, { project: 'other', reason: 'The implementation lives there.' });
  assert.equal(task.needs_you, true);
  if (step === 'plan') assert.equal(task.plan, '');
  assert.equal(transition(task, 'accept').ok, false);
  assert.equal(transition({ ...task, needs_you_reason: 'The agent finished without changing anything.' }, 'accept').ok, false);
});

test('planning, coding, fixing and research leave preparation and builds to Foreman', async t => {
  const f = await fixture(t);
  const { promptFor } = await import('../src/worker/prompts.ts');
  const project = await f.store.getProject('trial');
  for (const step of ['plan', 'code', 'fix', 'research'] as const) {
    const base = await promptFor(f.store, project, f.task, step);
    const prompt = step === 'research' ? (await researchTurns(false, base, new AbortController().signal,
      async turn => ({ exit: 0, parser: { final: turn.prompt! } }))).parser.final : base;
    assert.match(prompt, /must not build, run, install or launch apps, simulators, emulators or dev servers/);
    assert.match(prompt, /Never call build\/simulator MCP tools/);
    assert.match(prompt, /Foreman's job and is already approved/);
    assert.match(prompt, /Needs a device check/);
    assert.match(prompt, /You will check/);
    assert.doesNotMatch(prompt, /run the same build step again|derivedDataPath|switch to a folder/);
  }
});

test('a plan that calls several code steps "staged" is accepted as a code plan', async () => {
  const { validatePlan } = await import('../src/worker/index.ts');
  const plan: any = { size: 'medium', steps: ['code', 'check'], plan_markdown: 'Two steps.', done_when: 'It works.', outcome: 'staged', stages: [{ outcome: 'code', what: 'Stage 1' }, { outcome: 'code', what: 'Stage 2' }] };
  validatePlan(plan);
  assert.equal(plan.outcome, 'code'); assert.equal(plan.stages, undefined);
  const three: any = { ...plan, outcome: 'staged', stages: [{ outcome: 'decision', what: 'Report' }, { outcome: 'code', what: 'A' }, { outcome: 'code', what: 'B' }] };
  validatePlan(three);
  assert.deepEqual(three.stages.map((stage: any) => stage.outcome), ['decision', 'code']);
  assert.throws(() => validatePlan({ ...plan, outcome: 'staged', stages: [{ outcome: 'code', what: 'A' }, { outcome: 'decision', what: 'B' }] }), /invalid stages/);
});

test('code prompts require a decision when files will stay unchanged and the work is unfinished', async t => {
  const f = await fixture(t);
  const { promptFor } = await import('../src/worker/prompts.ts');
  const prompt = await promptFor(f.store, await f.store.getProject('trial'), f.task, 'code');
  assert.match(prompt, /If the requested work is already in the task copy, return the normal result/);
  assert.match(prompt, /Once the request is met, never ask about optional tuning or extra documentation\. List those ideas as notes in the summary\./);
  assert.match(prompt, /Otherwise, if you will leave the files unchanged, return \{"decision":/);
  assert.match(prompt, /Foreman stops any code run that ends with no file changes and no decision as 'The agent finished without changing anything\.'/);
  assert.doesNotMatch(prompt, /should plan normally/);
});

test('a report-first pilot request saves its four choices without code gates', async t => {
  const f = await fixture(t, 'foreman-0134: Can an agent run the owner check steps? Report first.');
  await f.start();
  const task = await f.state('decision');
  assert.equal(task.outcome, 'decision');
  assert.equal(task.decision.choices.length, 4);
  assert.ok(task.research.note.startsWith('research/'));
  assert.ok((await f.store.readNote(task.project, task.research.note)).content.includes(task.decision.report));
  assert.ok(!(await f.store.readEvents(task.id)).some(event => event.type === 'gate-started'));
  assert.deepEqual((await f.store.readRuns(task.id)).map(run => run.step), ['plan', 'code', 'review']);
});

test('scenario: foreman-0311 closes a report decision after a written answer without another agent run', async t => {
  const f = await fixture(t, 'foreman-0134 close-report');
  await f.start();
  const first = await f.state('decision');
  assert.equal(first.outcome, 'decision');
  const answered = await f.store.transition(first.id, 'choose', 'Keep the pilot report and review the handoff.');
  assert.ok(answered.ok);
  assert.equal(answered.task.state, 'queued');
  const task = await f.state('decision');
  assert.equal(task.outcome, 'code');
  const runCount = (await f.store.readRuns(task.id)).length;
  const choice = task.decision.choices.find((choice: { action?: string }) => choice.action === 'none')!;

  const closed = await f.store.transition(task.id, 'choose', choice.label + ' — ' + choice.effect);
  assert.ok(closed.ok);
  assert.equal(closed.task.stopping, true);
  const done = await f.state('done');
  assert.equal(done.result, task.decision.headline + '\n\n' + task.decision.report);
  assert.equal((await f.store.readRuns(task.id)).length, runCount);
  assert.equal((await f.store.readEvents(task.id)).filter(event => event.type === 'decision-needed').length, 2);
});

test('an impossible plan replans once before returning to the owner', async t => {
  const f = await fixture(t, 'plan-wrong review-needed');
  await f.start();
  const task = await f.state('plan-ready');
  assert.equal(task.plan, task.plan_problem.corrected_plan);
  const events = await f.store.readEvents(task.id);
  assert.equal(events.filter(event => event.type === 'replan').length, 1);
  assert.equal(events.filter(event => event.type === 'plan-problem').length, 2);
  assert.equal((await f.store.readRuns(task.id)).filter(run => run.step === 'code').length, 2);
});

test('scenario: db-0008 an already-done reply on a task with changes goes to checks', async t => {
  const f = await fixture(t, 'already-present', true);
  const branch = 'foreman/' + f.task.id, worktree = join(f.root, 'worktrees', 'trial', f.task.id);
  f.git('worktree', 'add', '-b', branch, worktree);
  const task = await f.store.updateTask(f.task.id, task => ({ ...task, branch, worktree, base: f.git('rev-parse', 'main') }));
  const count = () => unlandedFiles(f.repo, 'main', task, AbortSignal.timeout(5000));
  await writeFile(join(worktree, 'answer.js'), 'export const answer = 42;\n');
  assert.equal(await count(), 1);
  f.git('-C', worktree, 'commit', '-qam', 'Already implemented');
  assert.equal(await count(), 1);
  await f.start();
  const ready = await f.state('ready'), events = await f.store.readEvents(task.id);
  assert.equal(events.some(event => event.type === 'decision-needed'), false);
  assert.ok(ready.gates.some((gate: Gate) => gate.status === 'passed'));
  assert.deepEqual(ready.options?.map((option: { title: string; request: string }) => option.request), ['Use a number — Show 42.', 'Use words — Spell out the answer.']);
  await writeFile(join(f.repo, 'answer.js'), 'export const answer = 42;\n');
  f.git('commit', '-qam', 'Same result on main');
  assert.equal(await count(), 0);
});

for (const reply of ['decision', 'completed-summary']) test('scenario: foreman-0209 already-finished work goes to checks from a ' + reply, async t => {
  const f = await fixture(t, 'foreman-0209-' + reply, true);
  const branch = 'foreman/' + f.task.id, worktree = join(f.root, 'worktrees', 'trial', f.task.id);
  f.git('worktree', 'add', '-b', branch, worktree);
  const task = await f.store.updateTask(f.task.id, task => ({ ...task, branch, worktree, base: f.git('rev-parse', 'main') }));
  const count = () => unlandedFiles(f.repo, 'main', task, AbortSignal.timeout(5000));
  await writeFile(join(worktree, 'answer.js'), 'export const answer = 42;\n');
  assert.equal(await count(), 1);
  f.git('-C', worktree, 'commit', '-qam', 'Already implemented');
  assert.equal(await count(), 1);
  await f.start();
  const ready = await f.state('ready'), events = await f.store.readEvents(task.id);
  assert.equal(events.some(event => event.type === 'decision-needed'), false);
  assert.ok(ready.gates.some((gate: Gate) => gate.status === 'passed'));
  assert.deepEqual(ready.options?.map((option: { title: string; request: string }) => option.title) ?? [], reply === 'decision'
    ? ['Use a 15-second safety interval', 'Document what can still wake an idle worker'] : []);
  await writeFile(join(f.repo, 'answer.js'), 'export const answer = 42;\n');
  f.git('commit', '-qam', 'Same result on main');
  assert.equal(await count(), 0);
});

test('scenario: foreman-0209 a blocking question waits for the owner', async t => {
  const f = await fixture(t, 'foreman-0209-blocking-decision', true);
  await f.start();
  const waiting = await f.state('decision');
  assert.equal(waiting.needs_you, true);
  assert.match(waiting.decision.report, /needs your decision/);
  assert.equal(waiting.options?.length ?? 0, 0);
  await new Promise(resolve => setTimeout(resolve, 1100));
  const after = await f.store.getTask(f.task.id);
  assert.equal(after.state, 'decision');
  assert.equal(after.worker!.spent_ms, waiting.worker!.spent_ms);
});

for (const action of ['stop-here', 'finish-unlanded'] as const) test('scenario: db-0008 ' + (action === 'stop-here' ? 'stop here on a code decision with changes goes to checks' : 'a task finished without landing can go back to checks'), async t => {
  const f = await fixture(t, 'unlanded-decision', true);
  await f.start();
  const waiting = await f.state('decision');
  const codeRuns = async () => (await f.store.readRuns(waiting.id)).filter(run => run.step === 'code').length;
  const before = await codeRuns();
  assert.equal(waiting.unlanded, 1);
  assert.deepEqual(waiting.decision.choices.map((choice: { action?: string }) => choice.action), ['code', 'code']);
  const stop = await f.store.transition(waiting.id, action);
  assert.ok(stop.ok);
  if (action === 'finish-unlanded') {
    assert.equal(stop.task.state, 'done'); assert.equal(stop.task.unlanded, 1);
    const land = await f.store.transition(waiting.id, 'land');
    assert.ok(land.ok); assert.equal(land.task.state, 'queued');
  } else assert.equal(stop.task.state, 'queued');
  const ready = await f.state('ready');
  assert.ok(ready.gates.some((g: Gate) => g.status === 'passed'));
  assert.equal(await codeRuns(), before);
});

for (const request of ['report-decision', 'report-options']) test(request + ' waits for the owner', async t => {
  const f = await fixture(t, request, true);
  await f.start();
  const waiting = await f.state('decision');
  assert.equal(waiting.needs_you, true);
  assert.equal(waiting.decision.choices.length, 2);
  assert.equal(waiting.decision.choices[1].effect, 'Build it now');
  assert.equal(transition(waiting, 'choose', ' ').ok, false);
  const answer = await f.store.transition(waiting.id, 'choose', 'Run a pilot');
  assert.ok(answer.ok);
  assert.equal(answer.task.id, waiting.id);
  assert.equal(answer.task.state, 'queued');
  assert.equal(answer.event.type, 'decided');
  assert.match(answer.task.request, /Owner's decision: Run a pilot$/);
  const repeated = await f.state('decision');
  assert.match(repeated.circling_warning, /^Foreman is going in circles/);
  assert.equal(transition(repeated, 'choose', 'Build it now').ok, true);
  const stop = await f.store.transition(waiting.id, 'stop-here');
  assert.ok(stop.ok);
  assert.equal(stop.task.state, 'queued');
  assert.equal(stop.task.needs_you, false);
  assert.ok((await f.state('done')).result.includes(waiting.decision.report));
  assert.ok((await f.store.readEvents(waiting.id)).some(e => e.data.action === 'nothing-to-land'));
});
test('scenario: a full landing queue holds new builds while planning continues', async t => {
  const { store, task: build, start } = await fixture(t, 'Fix answer.js', true);
  const project = await store.getProject(build.project);
  await store.writeProject({ ...project, gates: { landing_limit: 2 }, fast_lane: { off: false } });
  const ready = [];
  for (const title of ['First ready task', 'Second ready task']) {
    const task = await store.createTask(project.id, { title, request: 'Fix answer.js', lane: 'full' });
    ready.push(await store.updateTask(task.id, current => ({ ...current, created: new Date(ready.length).toISOString(), state: 'ready', needs_you: true, needs_you_reason: 'Ready for review.' })));
  }
  const fast = await store.createTask(project.id, { title: 'Quick change', request: 'Fix answer.js', lane: 'fast' });
  const plan = await store.createTask(project.id, { title: 'Plan a change', request: 'Fix answer.js', lane: 'full' });

  const worker = await start();
  await until(async () => (await store.readRuns(plan.id)).some(run => run.step === 'plan'), 15000);
  const stages = new TaskStages(store, id => worker.live().active.includes(id));
  const line = 'Waiting: 2 tasks are built and not yet landed, and the limit is 2. On a Ready task, choose Accept and land or Ask for changes to free a slot.';
  const named = `Waiting: 2 tasks are built and not yet landed, and the limit is 2. On ${ready[0].title} (${ready[0].id}) at Ready, choose Accept and land or Ask for changes to free a slot.`;
  const records = await store.listTasks(project.id);
  const board = await stages.board({ needs_you: ready, recent: [] }, task => ({ id: task.id }), records, 0);
  for (const task of [build, fast]) {
    const current = await store.getTask(task.id);
    assert.equal(current.state, task.state);
    assert.ok(!worker.live().active.includes(task.id));
    assert.ok(!liveScheduler(store).waitingTasks().includes(task.id));
    assert.equal(machineJobs(store).find(job => job.task === task.id && job.waiting)?.reason, line);
    assert.equal(board.running.find(row => row.id === task.id)?.stages.find(stage => stage.current)?.waiting_reason, named);
    const { staged } = await stages.detail(current);
    assert.equal(staged.stages.find(stage => stage.name === 'Build')?.waiting_reason, line);
    assert.deepEqual(staged.landing_wait_tasks, ready.map(({ id, title }) => ({ id, title })).reverse());
  }

  await store.updateTask(ready[0].id, current => ({ ...current, state: 'done', needs_you: false, needs_you_reason: '' }));
  await until(async () => (await store.getTask(build.id)).started_at, 15000);
});

test('scenario: a pending restart lets queued work start while a command runs (new)', async t => {
  const f = await fixture(t, 'Fix answer.js', true, 'case "$PWD" in *-0001) touch .fake-setup-started; until test -f .fake-setup-continue; do sleep 0.05; done;; esac');
  liveScheduler(f.store, async () => ({ cores: 4, memory: 16 }));
  const worker = await f.start();
  const updater = new SelfUpdate(f.store, { enabled: false });
  const server = createServer(f.store, { worker, workerEnabled: false, selfUpdate: updater });
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await until(async () => {
    const { worktree } = await f.store.getTask(f.task.id);
    return worktree && existsSync(join(worktree, '.fake-setup-started'));
  });
  const job = machineJobs(f.store).find(job => job.label === 'Task ' + f.task.id);
  assert.equal(job?.waiting, false);
  assert.equal(await updater.options.idle!(false), false);
  assert.equal(worker.live().paused, false);
  const queued = await f.store.createTask('trial', { title: 'Waiting task', request: 'Fix answer.js' });
  await f.store.updateTask(queued.id, task => ({ ...task, state: 'queued', plan_version: PLAN_VERSION, size: 'small', plan: 'Fix the answer.' }));
  await until(async () => worker.live().active.includes(queued.id), 5000);
  assert.equal(await updater.options.idle!(true), true);
  assert.equal(worker.live().paused, true);
  const { worktree } = await f.store.getTask(f.task.id);
  assert.equal(worktree, join(f.root, 'worktrees', 'trial', f.task.id));
  assert.deepEqual([...worker.live().active].sort(), [f.task.id, queued.id].sort());
  await writeFile(join(worktree, '.fake-setup-continue'), '');
  await f.state('ready');
  assert.equal((await f.store.readRuns(f.task.id)).filter(run => run.step === 'code').length, 1);
});

test('scenario: eight preparations start during a test, including setup for another project', async t => {
  const { store } = await fixture(t);
  liveScheduler(store, async () => ({ cores: 6, memory: 16 }));
  const signal = AbortSignal.timeout(5000);
  const releaseTest = await acquireBuildSlot('trial-check', signal, undefined, {
    shadow: { store, project: 'trial', kind: 'test' }, kind: 'task-check', project: 'trial',
  });
  const preparations = Array.from({ length: 8 }, async (_, index) => {
    const project = index === 7 ? 'other' : 'trial';
    const release = await acquireBuildSlot('prepare-' + index, signal, undefined, {
      shadow: { store, project, kind: 'prepare' }, kind: 'prepare', project, resource: 'prepare:' + project,
    });
    await release();
  });
  try {
    await Promise.all(preparations);
  } finally {
    await Promise.allSettled(preparations);
    await releaseTest();
  }
});

test('scenario: a pending restart holds new-scheduler checks until the hold clears', async t => {
  const { store } = await fixture(t);
  liveScheduler(store, async () => ({ cores: 4, memory: 16 }));
  checkAdmission.set(store.root, () => true);
  try {
    const signal = AbortSignal.timeout(5000);
    const options = { shadow: { store, project: 'trial', kind: 'test' as const }, checkScope: store.root };
    await assert.rejects(acquireBuildSlot('trial-check', signal, undefined, {
      ...options, rejectOnRestart: true,
    }), { status: 409 });
    const paused = Promise.withResolvers<void>();
    const ready = acquireBuildSlot('trial-check', signal, undefined, {
      ...options, onWait: reason => { if (reason.includes('restart')) paused.resolve(); },
    });
    void ready.then(release => { t.after(release); paused.reject(new Error('Check started before the restart hold cleared')); }, paused.reject);
    await paused.promise;
    checkAdmission.delete(store.root);
    const release = await ready;
    assert.deepEqual(machineJobs(store).map(job => [job.label, job.kind, job.waiting]), [['a build for trial-check', 'test', false]]);
    await release();
  } finally { checkAdmission.delete(store.root); }
});

test('scenario: an accepted task starts while queued checks spend no time budget', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  let cores = 4;
  const scheduler = liveScheduler(f.store, async () => ({ cores, memory: 16 }));
  const worker = await f.start();
  await f.state('ready');
  cores = 1.5;
  const hold = await acquireBuildSlot('other-check', AbortSignal.timeout(20000), undefined, {
    shadow: { store: f.store, project: 'other', kind: 'test' },
  });
  const queued = await f.store.createTask('trial', { title: 'Another change', request: f.task.request });
  try {
    await f.store.updateTask(queued.id, task => ({ ...task, state: 'queued', plan: f.task.plan, plan_version: PLAN_VERSION, size: 'small' }));
    await until(async () => (await f.store.getTask(queued.id)).state === 'checking' && scheduler.waitingTasks().includes(queued.id));
    const before = await f.store.getTask(queued.id);
    await f.store.updateTask(queued.id, task => ({ ...task, budget: { ...task.budget, minutes: (before.worker!.spent_ms + 500) / 60000 } }));
    await f.store.transition(f.task.id, 'accept');
    await until(async () => worker.live().active.includes(f.task.id) || (await f.store.getTask(f.task.id)).state === 'done', 5000);
    await new Promise(resolve => setTimeout(resolve, 600));
    const waiting = await f.store.getTask(queued.id);
    assert.equal(waiting.state, 'checking');
    assert.equal(waiting.worker?.spent_ms, before.worker?.spent_ms);
    await f.store.updateTask(queued.id, task => ({ ...task, budget: before.budget }));
  } finally { await hold(); }
  await f.state('done');
  await until(async () => (await f.store.getTask(queued.id)).state === 'ready');
  assert.equal((await f.store.readRuns(queued.id)).filter(run => run.step === 'code').length, 1);
});

test('scenario: a fix marked Land this first lands ahead of waiting quick and regular changes', async t => {
  const f = await fixture(t, 'fix-round');
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote);
  f.git('push', '-qu', 'origin', 'main');
  await f.store.writeProject({ ...await f.store.getProject('trial'), base: 'main',
    gates: { tests: 'node --test {files}', tests_full_at_landing: true },
  });
  liveScheduler(f.store, async () => ({ cores: 4, memory: 16 }));
  const ids: string[] = [];
  for (const [index, title] of ['Regular change', 'Quick change', 'Fix the landing checks'].entries()) {
    const task = index === 0 ? f.task : await f.store.createTask('trial', { title, request: 'Add a file' });
    const base = f.git('rev-parse', 'HEAD'), branch = 'foreman/' + task.id;
    const worktree = join(f.root, task.id);
    f.git('worktree', 'add', '-qb', branch, worktree, base);
    await writeFile(join(worktree, task.id + '.txt'), title);
    f.git('-C', worktree, 'add', '.');
    f.git('-C', worktree, 'commit', '-qm', title);
    await f.store.updateTask(task.id, current => ({ ...current, title, state: 'ready', base, branch, worktree, reviewed_change: { id: 'fixture', head: f.git('-C', worktree, 'rev-parse', 'HEAD') }, lane: index === 1 ? 'fast' : 'full' }));
    assert.ok((await f.store.transition(task.id, 'accept', undefined, undefined, { land_first: index === 2 })).ok);
    ids.push(task.id);
  }
  const landed: string[] = [];
  f.store.changes.on('transition', (task, event) => {
    if (event.data.action === 'landed') landed.push(task.id);
  });
  await f.start();
  await until(async () => landed.length === ids.length, 30_000);
  assert.deepEqual(landed, ids.toReversed());
  for (const id of ids) {
    assert.ok((await f.store.readEvents(id)).some(event => event.type === 'gate-started' && event.data.landing));
  }
});

test('scenario: the Tests gate keeps its active time across retries and gets its own extension', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const minutes = 1 / 60;
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [], gates: { tests: 'sleep 2' } });
  await f.store.updateTask(f.task.id, task => ({ ...task, tests_budget_minutes: minutes }));
  const worker = await f.start();
  const stopped = await f.state('stuck');
  assert.equal(stopped.needs_you_reason, 'The Tests gate ran out of its time budget. Running sleep 2');
  assert.ok(stopped.tests_spent_ms! >= 1000);
  assert.ok(stopped.worker?.result);

  assert.ok((await f.store.transition(f.task.id, 'retry')).ok);
  const retried = await f.state('stuck');
  assert.equal(retried.tests_spent_ms, stopped.tests_spent_ms);
  assert.deepEqual(retried.budget, stopped.budget);
  assert.equal(retried.worker?.spent_ms, stopped.worker?.spent_ms);

  await worker.stop();
  const oldSpent = 44 * 60000;
  await f.store.updateTask(f.task.id, task => ({ ...task, tests_spent_ms: oldSpent }));
  await f.start();
  assert.ok((await f.store.transition(f.task.id, 'retry')).ok);
  const restarted = await f.state('stuck');
  assert.equal(restarted.needs_you_reason, stopped.needs_you_reason);
  assert.ok(restarted.tests_spent_ms! >= 1000 && restarted.tests_spent_ms! < oldSpent);

  const extended = await f.store.transition(f.task.id, 'more-budget');
  assert.ok(extended.ok);
  assert.equal(extended.task.tests_budget_minutes, minutes + 45);
  assert.deepEqual(extended.task.budget, stopped.budget);
  const ready = await f.state('ready');
  assert.ok(ready.tests_spent_ms! > restarted.tests_spent_ms!);
  assert.equal(ready.worker?.spent_ms, stopped.worker?.spent_ms);
  assert.equal((await f.store.readRuns(ready.id)).filter(run => run.step === 'code').length, 1);

  const exhausted = extended.task.tests_budget_minutes! * 60000;
  const revised = transition({ ...ready, tests_spent_ms: exhausted }, 'request-changes', 'Revise the answer.');
  assert.ok(revised.ok);
  assert.deepEqual([revised.task.tests_spent_ms, revised.task.tests_budget_minutes], [undefined, undefined]);
  await f.store.writeProject({ ...await f.store.getProject('trial'), gates: { tests: 'node --test {files}', tests_full_at_landing: true } });
  await f.store.updateTask(ready.id, task => ({ ...task, tests_spent_ms: exhausted }));
  assert.ok((await f.store.transition(ready.id, 'accept')).ok);
  const done = await f.state('done');
  assert.equal(done.tests_spent_ms, exhausted);
  assert.ok((await f.store.readEvents(done.id)).some(event => event.type === 'gate-started' && event.data.gate === 'tests' && event.data.landing));
});

test('scenario: a release leaves room for other work and the owner can move a waiter to the front', async t => {
  const { store } = await fixture(t);
  const scheduler = liveScheduler(store, async () => ({ cores: 9, memory: 16 }));
  const signal = AbortSignal.timeout(5000);
  const release = await acquireBuildSlot('release', signal, undefined, {
    shadow: { store, project: 'trial', kind: 'release' }, kind: 'release',
  });
  const testJob = (label: string, onWait?: () => void) => acquireBuildSlot(label, signal, undefined, {
    shadow: { store, project: 'other', kind: 'test' }, label, onWait,
  });
  try {
    const first = await testJob('a check for other-0001');
    try {
      const waiting = Promise.withResolvers<void>();
      const order: string[] = [];
      const run = async (id: string) => {
        const finish = await testJob('a check for ' + id, waiting.resolve);
        order.push(id);
        await finish();
      };
      const older = run('other-0002');
      const newer = run('other-0003');
      await waiting.promise;
      assert.ok(scheduler.moveToFront('other-0003'));
      await first();
      await Promise.all([older, newer]);
      assert.deepEqual(order, ['other-0003', 'other-0002']);
    } finally { await first(); }
  } finally { await release(); }
});

test('scenario: large release and Build gate jobs start on a smaller Mac, with owner Try it protected', async t => {
  const { store } = await fixture(t);
  let pressure: 'normal' | 'warn' | 'critical' = 'normal';
  liveScheduler(store, async () => ({
    cores: pressure === 'normal' ? 1.7 : 0, memory: 8,
    ...(pressure !== 'normal' && { hold: pressure }),
    ...(pressure === 'critical' && { criticalHold: pressure }),
  }));
  const release = await acquireBuildSlot('release', AbortSignal.timeout(5000), undefined, {
    kind: 'release', shadow: { store, project: null, kind: 'release' },
  });
  await release();
  const releaseStart = reserveTryStart('trial-0001');
  const controller = new AbortController();
  t.after(() => { releaseStart(); controller.abort(); });
  const waiting = Promise.withResolvers<string>();
  const check = acquireBuildSlot('gate', AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]), undefined, {
    kind: 'task-check', shadow: { store, project: 'trial', kind: 'build' }, onWait: waiting.resolve,
  });
  assert.match(await Promise.race([waiting.promise, check.then(async finish => {
    await finish();
    throw new Error('The Build gate started before owner Try it.');
  })]), /Waiting for Try it to start/);
  pressure = 'critical';
  const tryWaiting = Promise.withResolvers<string>();
  const trying = acquireBuildSlot('trial-0001', AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]), undefined, {
    kind: 'try-owner', shadow: { store, project: 'trial', kind: 'build' }, onWait: tryWaiting.resolve,
  });
  assert.match(await Promise.race([tryWaiting.promise, trying.then(async finish => {
    await finish();
    throw new Error('Owner Try it started under critical memory pressure.');
  })]), /critical/);
  pressure = 'warn';
  const finish = await trying;
  try {
    assert.deepEqual(machineJobs(store).map(job => [job.label, job.kind, job.waiting]), [
      ['a build for gate', 'build', true],
      ['a build for trial-0001', 'build', false],
    ]);
  }
  finally { await finish(); }
  pressure = 'normal';
  releaseStart();
  await (await check)();
});

test('scenario: a busy Mac reading holds a new-scheduler check and says why', async t => {
  const { store } = await fixture(t);
  const controller = new AbortController();
  t.after(() => { controller.abort(); setSchedulerMachineReader(idleSchedulerReading); });
  setSchedulerMachineReader(async () => ({ cores: 0, memory: 16, hold: 'The Mac is busy (warn memory pressure).' }));
  const waiting = Promise.withResolvers<string>();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);
  const check = acquireBuildSlot('check for trial-0001', signal, undefined, {
    kind: 'task-check', shadow: { store, project: 'trial', kind: 'test' }, onWait: waiting.resolve,
  });
  assert.match(await Promise.race([waiting.promise, check.then(async release => {
    await release();
    throw new Error('The check started while the Mac was busy.');
  })]), /busy/);
  setSchedulerMachineReader(idleSchedulerReading);
  const release = await check;
  try { assert.deepEqual(machineJobs(store).map(job => [job.task, job.kind, job.waiting]), [['trial-0001', 'test', false]]); }
  finally { await release(); }
});

test('scenario: an idle Mac reading starts a new-scheduler check at once', async t => {
  const { store } = await fixture(t);
  t.after(() => setSchedulerMachineReader(idleSchedulerReading));
  const release = await acquireBuildSlot('check for trial-0001', AbortSignal.timeout(5000), undefined, {
    kind: 'task-check', shadow: { store, project: 'trial', kind: 'test' },
    onWait: reason => assert.fail('The idle Mac reported a wait: ' + reason),
  });
  try { assert.deepEqual(machineJobs(store).map(job => [job.task, job.kind, job.waiting]), [['trial-0001', 'test', false]]); }
  finally { await release(); }
});

test('scenario: warn admits a plan and a task start while a test check waits', async t => {
  const { store, task } = await fixture(t);
  const signal = AbortSignal.timeout(5000);
  const warn = budgetFromReading({ pressure: 'warn', allowed: { cores: 0, memoryBytes: 0 } });
  const idle = { cores: 4, memory: 16 * 1024 ** 3, load: [0, 0, 0] };
  setSchedulerMachineReader(async () => warn);
  setMachineReader(() => ({ ...idle, pressure: 'warn', freePercent: 20 }));
  t.after(() => { setSchedulerMachineReader(idleSchedulerReading); setMachineReader(() => idle); });

  const finish = await admitLight('plan', 'plan for ' + task.id, signal,
    reason => assert.fail('The plan waited at warn with 20% free: ' + reason),
    undefined, { store, project: task.project, kind: 'plan' });
  try {
    const started: string[] = [];
    await admitTaskStarts(store, [{ ...task, state: 'planning' }], async task => { started.push(task.id); });
    assert.deepEqual(started, [task.id]);
    const waiting = Promise.withResolvers<string>();
    const check = acquireBuildSlot(task.id, signal, undefined, {
      kind: 'task-check', shadow: { store, project: task.project, kind: 'test' }, onWait: waiting.resolve,
    });
    assert.equal(await Promise.race([waiting.promise, check.then(async release => {
      await release();
      throw new Error('The test check started at warn.');
    })]), warn.hold);
    setSchedulerMachineReader(idleSchedulerReading);
    await (await check)();
  } finally {
    finish();
    finishTaskStart(store, task.id);
  }
});

test('scenario: changing resource readings produce one plain wait message per reason', async t => {
  const { store } = await fixture(t);
  let readings = 0;
  liveScheduler(store, async () => {
    readings++;
    return { cores: readings <= 3 ? -readings / 10 : 16, memory: readings <= 6 ? -readings / 10 : 16 };
  });
  const messages: string[] = [];
  const release = await acquireBuildSlot('check for trial-0001', AbortSignal.timeout(5000), undefined, {
    kind: 'task-check', shadow: { store, project: 'trial', kind: 'test' },
    onWait: reason => { messages.push(reason); },
  });
  await release();
  assert.deepEqual(messages, [
    'Waiting for a free core (the Mac is busy)',
    'Waiting for free memory (the Mac is busy)',
  ]);
});

test('scenario: consecutive failed machine readings send one outage notice and one recovery', async () => {
  let now = 0;
  let failure: string | undefined = 'Process list unavailable';
  const notices: { text: string; kind: string; recovered?: boolean }[] = [];
  const scheduler = new SchedulerAdmission({
    now: () => now,
    budget: async () => {
      if (failure) throw new Error(failure);
      return { cores: 4, memory: 16 };
    },
    notice: (text, kind, recovered) => { notices.push({ text, kind, recovered }); },
  });
  const needs = { cores: 1, memory: 1, rank: 2 } as const;
  scheduler.register('build', 'Release build', needs).start();
  const job = scheduler.register('job', 'Waiting check', needs);

  await job.poll();
  assert.match(scheduler.readingError() ?? '', /Process list unavailable/);
  assert.equal(job.claim(), false);
  failure = undefined;
  await job.poll();
  assert.equal(scheduler.readingError(), undefined);
  assert.deepEqual([...notices], []);

  now = 5_000;
  failure = 'Process list unavailable';
  await job.poll();
  now += 119_999;
  failure = 'Process list timed out';
  await job.poll();
  assert.match(scheduler.readingError() ?? '', /Process list timed out/);
  assert.equal(job.claim(), false);
  assert.deepEqual([...notices], []);

  now++;
  await Promise.all([job.poll(), job.poll()]);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].kind, 'machine-reading');
  assert.ok(notices[0].text.includes(new Date(5_000).toLocaleString()));
  assert.match(notices[0].text, /Waiting check/);
  assert.doesNotMatch(notices[0].text, /Release build/);

  now += 120_000;
  failure = 'Memory reading unavailable';
  await job.poll();
  assert.equal(notices.length, 1);
  failure = undefined;
  await job.poll();
  await job.poll();
  assert.equal(scheduler.readingError(), undefined);
  assert.deepEqual(notices.slice(1), [{ text: 'Machine readings are back.', kind: 'machine-reading', recovered: true }]);
  assert.equal(job.claim(), true);
});

test('scenario: an idle scheduler warns once after a missed reading', async () => {
  let now = 0;
  const notices: string[] = [];
  let visible: string | undefined;
  const scheduler = new SchedulerAdmission({
    now: () => now,
    budget: async () => {
      if (now === 0) throw new Error('machine reading unavailable');
      return { cores: 0, memory: 16 };
    },
    notice: text => { notices.push(text); visible = text; },
    clearNotice: () => { visible = undefined; },
  });
  const job = scheduler.register('job', 'Waiting check', { cores: 1, memory: 1, rank: 2 });
  assert.equal(await job.poll(), 'new');
  assert.deepEqual(notices, []);
  now = 120_000;
  assert.equal(await job.poll(), 'new');
  assert.match(notices[0], /two minutes.*Waiting check.*Waiting for a free core \(the Mac is busy\)/);
  now = 600_000;
  assert.equal(await job.poll(), 'new');
  assert.equal(notices.length, 1);
  assert.equal(visible, notices[0]);
  job.start();
  assert.equal(visible, undefined);
});

test('scenario: ten minutes of all work held by memory pressure sends one notice and recovery', async () => {
  let now = 0;
  const warn = budgetFromReading({ pressure: 'warn', allowed: { cores: 0, memoryBytes: 0 } });
  let budget = warn;
  const notices: { text: string; recovered?: boolean }[] = [];
  const scheduler = new SchedulerAdmission({
    now: () => now,
    budget: async () => budget,
    notice: (text, kind, recovered) => { if (kind === 'machine-hold') notices.push({ text, recovered }); },
  });
  const needs = { cores: 1, memory: 1, rank: 2 } as const;
  const running = scheduler.register('running', 'Running check', needs);
  running.start();
  const waiting = scheduler.register('waiting', 'Waiting check', needs);
  await waiting.poll();
  now += 600_000;
  await waiting.poll();
  assert.deepEqual(notices, []);
  running.finish();
  await waiting.poll();
  now += 599_999;
  await waiting.poll();
  assert.deepEqual(notices, []);
  now++;
  await waiting.poll();
  now += 600_000;
  await waiting.poll();
  assert.deepEqual(notices, [{ text: 'Foreman has held all waiting work for 10 minutes because the Mac is under warn memory pressure. Waiting: Waiting check.', recovered: undefined }]);
  budget = { cores: 4, memory: 16 };
  await waiting.poll();
  await waiting.poll();
  assert.deepEqual(notices.slice(1), [{ text: 'Work can start again: the memory pressure eased or a job started.', recovered: true }]);
});

test('scenario: a sensitive landing conflict directs the owner to Merge review', async t => {
  const f = await fixture(t, 'Fix answer.js plan-files');
  await f.store.writeProject({ ...await f.store.getProject('trial'), gates: { sensitive: ['answer'] } });
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
  await f.start();
  await f.state('ready');
  await writeFile(join(f.repo, 'answer.js'), 'export const answer = 7;\n');
  f.git('add', '.'); f.git('commit', '-qm', 'Conflicting newer work', '-m', 'Foreman task trial-0099'); f.git('push', '-q');
  await f.store.transition(f.task.id, 'accept');
  const stuck = await f.state('stuck');
  assert.equal(stuck.merge_with, 'trial-0099');
  assert.match(stuck.needs_you_reason, /trial-0099.*marked sensitive.*Open Merge review below/);
  assert.ok(Array.isArray(stuck.merge_review?.checks?.passed));
  assert.equal(stuck.merge_review.checks.failed, undefined);
});

for (const manager of ['yarn', 'pnpm']) {
  const lock = manager === 'yarn' ? 'yarn.lock' : 'pnpm-lock.yaml';
  test(`scenario: a sensitive landing conflict regenerates ${lock} and keeps it from the merge agent`, async t => {
    const f = await fixture(t);
    const lockText = (task: boolean, incoming: boolean) => {
      const packages = [...(task ? ['a'] : []), ...(incoming ? ['b'] : [])];
      if (manager === 'yarn') return '# yarn lockfile v1\n\n' + packages.map(name => `${name}@^1.0.0:\n  version "1.0.0"\n\n`).join('');
      const importer = (name: string, changed: boolean) => changed ? `{dependencies: {${name}: {specifier: '1.0.0', version: '1.0.0'}}}` : '{}';
      const section = (name: string, entry: string) => packages.length
        ? `${name}:\n` + packages.map(pkg => `  ${pkg}@1.0.0: ${entry}\n`).join('') : `${name}: {}\n`;
      return `lockfileVersion: '9.0'\nimporters:\n  .: ${importer('a', task)}\n  packages/b: ${importer('b', incoming)}\n` +
        section('packages', '{resolution: {integrity: hash}}') + section('snapshots', '{}');
    };
    await writeFile(join(f.repo, lock), lockText(false, false));
    await writeFile(join(f.repo, '.gitignore'), '.fake-*\nnode_modules/\n');
    f.git('add', '.'); f.git('commit', '-qm', 'Add lockfile');
    const base = f.git('rev-parse', 'HEAD'), branch = f.task.id, worktree = join(f.root, 'worktrees', branch);
    const remote = join(f.root, 'remote.git'), bin = join(f.root, 'bin'), calls = join(f.root, 'calls');
    execFileSync('git', ['init', '-q', '--bare', remote]);
    f.git('remote', 'add', 'origin', remote); f.git('push', '-q', '-u', 'origin', 'main');
    f.git('worktree', 'add', '-qb', branch, worktree, base);
    await writeFile(join(worktree, lock), lockText(true, false));
    await writeFile(join(worktree, 'answer.js'), 'export const answer = 42;\n');
    f.git('-C', worktree, 'commit', '-qam', 'Add A and update answer');
    await writeFile(join(f.repo, lock), lockText(false, true));
    await writeFile(join(f.repo, 'answer.js'), 'export const answer = 7;\n');
    await writeFile(join(f.repo, 'incoming.js'), 'export const incoming = true;\n');
    f.git('add', '.'); f.git('commit', '-qm', 'Add B and update answer'); f.git('push', '-q');
    const regenerated = lockText(true, true), mergedLock = join(f.root, 'merged-lock'), seed = join(f.root, 'seed-lock');
    await mkdir(bin);
    await writeFile(mergedLock, regenerated);
    await writeFile(join(bin, manager), `#!/bin/sh\nset -e\ntest -n "$(git ls-files -u -- '${lock}')"\ncp '${lock}' '${seed}'\ncp '${mergedLock}' '${lock}'\necho ran >> '${calls}'\n`, { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    t.after(() => { process.env.PATH = path; });
    await f.store.writeProject({ ...await f.store.getProject('trial'), base: 'main', gates: { sensitive: ['answer'] },
      prepare: { install_command: 'mkdir -p node_modules' } });
    await f.store.updateTask(f.task.id, task => ({ ...task, state: 'ready', base, branch, worktree, reviewed_change: { id: 'fixture', head: f.git('-C', worktree, 'rev-parse', 'HEAD') } }));
    assert.ok((await f.store.transition(f.task.id, 'accept')).ok);
    await f.start();
    const stuck = await f.state('stuck');
    assert.deepEqual(stuck.merge_review?.files, ['answer.js'], stuck.needs_you_reason);
    const [attempt] = await f.store.readRuns(f.task.id);
    const { prompt } = await f.store.readRunFiles(f.task.id, attempt.run);
    assert.match(prompt, /^Conflicted files: answer\.js$/m);
    assert.match(prompt, /^These files were merged without conflicts but you may edit them if the merged result needs it:\nincoming\.js\nDo NOT stage/m);
    assert.equal(f.git('-C', worktree, 'show', ':' + lock), regenerated.trim());
    assert.equal(f.git('-C', worktree, 'ls-files', '-u', '--', lock), '');
    assert.equal(await readFile(calls, 'utf8'), 'ran\n');
    assert.deepEqual(lockEntries(lock, await readFile(seed, 'utf8')), lockEntries(lock, regenerated));
  });
}

test('scenario: a conflict resolved at landing comes back to Ready', async t => {
  const f = await fixture(t);
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-qu', 'origin', 'main');
  await f.start();
  await f.state('ready');
  await writeFile(join(f.repo, 'answer.js'), 'export const answer = 7;\n');
  f.git('commit', '-qam', 'Conflicting newer work'); f.git('push', '-q');
  const base = f.git('rev-parse', 'HEAD');
  assert.ok((await f.store.transition(f.task.id, 'accept')).ok);
  const ready = await f.state('ready');
  assert.equal(ready.base, base);
  assert.match(ready.result, /An agent merged newer work into answer\.js\. Review the change in Changes, then choose Accept and land/);
  assert.match(f.git('ls-remote', 'origin', 'refs/heads/main'), new RegExp('^' + base));
  const events = await f.store.readEvents(ready.id);
  const resolved = events.findIndex(event => event.type === 'landing-resolved');
  assert.ok(resolved >= 0);
  assert.ok(events.slice(resolved + 1).some(event => event.type === 'check-passed'));
  assert.ok((await f.store.transition(ready.id, 'accept')).ok);
  const done = await f.state('done');
  assert.match(f.git('ls-remote', 'origin', 'refs/heads/main'), new RegExp('^' + done.landed_commit));
  assert.equal(f.git('show', done.landed_commit + ':answer.js'), 'export const answer = 42;');
});

for (const mode of ['worktree only', 'cached packages', 'changed packages']) test(`scenario: setup with ${mode} takes the same-project test lane only for an install`, async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  let cores = 4;
  liveScheduler(f.store, async () => ({ cores, memory: 16 }));
  const installs = join(f.root, 'installs');
  if (mode !== 'worktree only') {
    const project = { ...await f.store.getProject('trial'), prepare: { install_command: `mkdir -p node_modules; echo install >> '${installs}'` } };
    await f.store.writeProject(project);
    await writeFile(join(f.repo, '.gitignore'), '.fake-*\nnode_modules/\n');
    await writeFile(join(f.repo, 'package-lock.json'), '{}\n');
    f.git('add', '.gitignore', 'package-lock.json');
    f.git('commit', '-qm', 'Add package lock');
    const seed = join(f.root, 'seed');
    f.git('worktree', 'add', '--detach', seed);
    const { prepareCopy } = await import('../src/worker/preparation.ts');
    await prepareCopy(f.store, project, seed);
    if (mode === 'changed packages') {
      await writeFile(join(f.repo, 'package-lock.json'), '{"lockfileVersion":3}\n');
      f.git('commit', '-qam', 'Change package lock');
    }
  }
  cores = mode === 'changed packages' ? 2.5 : 1.5;
  const release = await acquireBuildSlot('trial-check', AbortSignal.timeout(10000), undefined, {
    kind: 'task-check', project: 'trial', label: 'a check for Trial', shadow: { store: f.store, project: 'trial', kind: 'test' },
  });
  try {
    await f.start();
    const waiting = 'Waiting for a free core (the Mac is busy)';
    const events = await until(async () => {
      const events = await f.store.readEvents(f.task.id);
      return events.some(event => event.text === waiting) && events;
    }, 15000);
    assert.equal((await f.store.getTask(f.task.id)).state, mode === 'changed packages' ? 'running' : 'checking');
    if (mode !== 'worktree only') assert.equal(await readFile(installs, 'utf8'), 'install\n');
    if (mode !== 'changed packages') assert.ok(!events.some((event: { text: string }) => event.text.includes('after the test run')));
  } finally { await release(); }
  await f.state('ready');
  if (mode === 'changed packages') assert.equal(await readFile(installs, 'utf8'), 'install\ninstall\n');
});

test('scenario: an untracked type-check cache is removed before review', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  await f.store.writeProject({ ...await f.store.getProject('trial'), gates: {
    types: 'echo cache > tsconfig.tsbuildinfo', types_strict: true,
  } });
  await f.store.updateTask(f.task.id, task => ({ ...task, requested_gates: ['review'] }));
  await f.start();
  const ready = await f.state('ready');
  assert.equal(ready.gates?.find((gate: Gate) => gate.key === 'review')?.status, 'passed');
  assert.equal(existsSync(join(ready.worktree, 'tsconfig.tsbuildinfo')), false);
  const events = await f.store.readEvents(ready.id);
  const cleanup = events.filter(event => event.type === 'check-cleanup');
  assert.equal(cleanup.length, 1);
  assert.match(cleanup[0].text, /tsconfig\.tsbuildinfo/);
});

test('scenario: check cleanup preserves tracked files and previously ignored work', async t => {
  const f = await fixture(t, 'Fix answer.js', true, 'echo preserved > .fake-work');
  await f.store.writeProject({ ...await f.store.getProject('trial'), gates: {
    types: 'test -f .fake-work && : > .gitignore && echo cache > tsconfig.tsbuildinfo', types_strict: true,
  } });
  await f.store.updateTask(f.task.id, task => ({ ...task, requested_gates: ['review'] }));
  await f.start();
  const stuck = await f.state('stuck');
  assert.match(stuck.needs_you_reason, /worktree changed before review/i);
  assert.equal(await readFile(join(stuck.worktree, '.fake-work'), 'utf8'), 'preserved\n');
  assert.equal(await readFile(join(stuck.worktree, '.gitignore'), 'utf8'), '');
  assert.equal(existsSync(join(stuck.worktree, 'tsconfig.tsbuildinfo')), false);
});

test('scenario: a base that moves during checks is not re-checked before accept; landing merges it', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-qu', 'origin', 'main');
  const base = f.git('rev-parse', 'HEAD');
  const check = join(f.root, 'checked');
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: [
    `if test -f upstream.txt; then echo merged; else echo original; fi >> '${check}'; ${process.execPath} --test answer.test.js`,
  ] });
  liveScheduler(f.store, async () => ({ cores: 1.5, memory: 16 }));
  const release = await acquireBuildSlot('trial-check', AbortSignal.timeout(10000), undefined, {
    kind: 'task-check', project: 'trial', label: 'a check for Trial', shadow: { store: f.store, project: 'trial', kind: 'test' },
  });
  try {
    await f.start();
    await until(async () => (await f.store.readEvents(f.task.id)).some(event => event.text === 'Waiting for a free core (the Mac is busy)'));
    const checking = await f.store.getTask(f.task.id);
    assert.equal(checking.state, 'checking');
    await writeFile(join(f.repo, 'upstream.txt'), 'already on main');
    f.git('add', 'upstream.txt'); f.git('commit', '-qm', 'Advance main'); f.git('push', '-q');
  } finally { await release(); }
  const ready = await f.state('ready');
  assert.equal(ready.base, base);
  assert.equal(existsSync(join(ready.worktree, 'upstream.txt')), false);
  assert.equal(await readFile(check, 'utf8'), 'original\n');
  const waiting = await f.store.createTask('trial', { title: 'Previously first in line', request: 'Add a file' });
  await f.store.updateTask(waiting.id, task => ({ ...task, state: 'ready', base_check_priority: task.created }));
  assert.ok((await f.store.transition(ready.id, 'accept')).ok);
  const done = await f.state('done');
  assert.equal((await f.store.getTask(waiting.id)).state, 'ready');
  assert.equal(f.git('show', done.landed_commit + ':upstream.txt'), 'already on main');
  assert.equal(f.git('show', done.landed_commit + ':answer.js'), 'export const answer = 42;');
  assert.equal(await readFile(check, 'utf8'), 'original\nmerged\n');
  const events = await f.store.readEvents(ready.id);
  assert.ok(!events.some(event => event.type === 'check-merge' || event.data.hiccup === 'base-moved'));
});

test('scenario: a low-risk task lands without stopping at Ready when the project switch is on', async t => {
  const f = await fixture(t, 'Fix the calculation', true);
  await mkdir(join(f.repo, 'server'));
  f.git('mv', 'answer.js', 'answer.test.js', 'server');
  f.git('commit', '-qm', 'Put the calculation in the server folder');
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-qu', 'origin', 'main');
  await f.store.writeProject({ ...await f.store.getProject('trial'), fast_lane: { off: false }, subdir: 'server', checks: [], gates: { tests: `${process.execPath} --test` } });
  liveScheduler(f.store, idleSchedulerReading);
  await f.start();
  const ready = await f.state('ready');
  assert.equal(ready.low_risk, undefined);
  assert.ok((await f.store.transition(ready.id, 'cancel')).ok);

  await writeFile(await f.store.path('projects', 'trial', 'low-risk.json'), JSON.stringify({ on: true, folders: ['server'] }));
  const next = await f.store.createTask('trial', { title: ready.title, request: ready.request });
  assert.equal(next.lane, 'fast');
  assert.equal(next.outcome, undefined);
  const done = await until(async () => {
    const task = await f.store.getTask(next.id);
    assert.ok(!['ready', 'stuck', 'decision'].includes(task.state), task.needs_you_reason);
    return task.state === 'done' && task;
  });
  assert.equal(done.low_risk?.lines, 2);
  const event = (await f.store.readEvents(next.id)).find(event => event.type === 'low-risk-landing');
  assert.equal(event?.data.from, 'checking');
  assert.equal(event?.data.to, 'landing');
  assert.equal(f.git('show', done.landed_commit + ':server/answer.js'), 'export const answer = 42;');
});

test('scenario: project chat reports the test queue while a read-only question skips preparation', async t => {
  const f = await fixture(t, 'unused', false, 'touch .fake-prepared');
  await f.store.transition(f.task.id, 'cancel');
  const { acquireBuildSlot } = await import('../src/worker/build-queue.ts');
  let cores = 4;
  liveScheduler(f.store, async () => ({ cores, memory: 16 }));
  const release = await acquireBuildSlot('trial-previous', new AbortController().signal, undefined, {
    shadow: { store: f.store, project: 'trial', kind: 'test', parallelFiles: 2 },
    kind: 'task-check', project: 'trial', label: 'a check for trial-previous',
  });
  const replies = async (id: string) => (await f.store.readChat('project', 'trial')).find(m => m.role === 'agent' && m.reply_to === id);
  let editId: string;
  try {
    await f.start();
    for (const text of [
      'what is the workflow for a ticket',
      "What is the typical workflow for a ticket? I'd like to consider a UI to go\nthrough the steps. Don't build this yet, ideate and report back",
    ]) {
      const question = await f.store.sendChat('project', 'trial', text);
      const answer = await until(() => replies(question.message.id), 15000);
      assert.equal(answer.state, 'answered');
      assert.equal(await f.store.readChatSession('trial'), undefined);
      assert.equal(f.git('worktree', 'list', '--porcelain').includes('/trial/chat'), false);
      assert.equal(existsSync(join(f.repo, '.fake-prepared')), false);
    }

    const waiting: string[] = [];
    f.store.changes.on('change', change => {
      const message = change.chat?.message;
      if (message?.waiting_reason?.startsWith('Waiting for a test run')) waiting.push(message.waiting_reason);
    });
    cores = 1.5;
    const edit = await f.store.sendChat('project', 'trial', 'Fix answer.js to return 42.');
    editId = edit.message.id;
    await until(async () => (await f.store.readChat('project', 'trial')).some(m => m.id === editId && m.waiting_reason?.startsWith('Waiting for a test run')), 15000);
    assert.deepEqual(waiting, ['Waiting for a test run to finish (usually about 6 minutes).']);
    assert.equal(await replies(editId), undefined);
  } finally { await release(); }
  assert.equal((await until(() => replies(editId), 15000)).state, 'answered');
});

test('scenario: a sensitive operation on a normal path waits for approval', async t => {
  const f = await fixture(t, 'Fix answer.js normal-risk-plan sensitive-operation');
  await f.start();
  const task = await f.state('plan-ready');
  assert.equal(task.plan_risk, 'high');
  assert.match(task.plan, /## Sensitive operations\n\n- Delete saved answers/);
});

test('scenario: a small plan with a sensitive operation still queues', async t => {
  const f = await fixture(t, 'Fix answer.js sensitive-operation');
  await f.start();
  const stopped = await f.state('stuck');
  assert.equal(stopped.plan_risk, 'high');
  assert.equal(stopped.plan_risk_approved, 'normal');
  assert.equal(stopped.plan_risk_pending, 'high');
  assert.match(stopped.needs_you_reason, /Approve to continue/);
  const approved = transition(stopped, 'retry');
  assert.ok(approved.ok);
  assert.equal(approved.task.plan_risk_approved, 'high');
  assert.ok((await f.store.readEvents(f.task.id)).some(event => event.type === 'queued' && event.data.action === 'plan-ready'));
});

test('scenario: normal plans queue automatically and a risk increase waits before review', async t => {
  const normal = await fixture(t, 'Fix answer.js normal-risk-plan');
  await normal.start();
  const ready = await normal.state('ready');
  assert.match(ready.plan, /Fix answer.js/);
  for (const state of ['queued', 'running'] as const) {
    const stopped = transition({ ...ready, state }, 'change-plan', 'Keep the plan focused on answer.js.');
    assert.ok(stopped.ok);
    assert.equal(stopped.task.state, 'planning');
    assert.equal(stopped.task.worker, undefined);
  }
  assert.ok((await normal.store.readEvents(normal.task.id)).some(event => event.text === 'Plan approved automatically: normal risk'));
  const planning: Task = { ...ready, state: 'planning', plan_risk: 'high', plan_auto_approved: false };
  for (const overrides of [
    { outcome: 'code', size: 'small' },
    { outcome: 'decision', size: 'small' },
    { outcome: 'research', auto_plan: true },
    { outcome: 'staged', auto_plan: true },
    { auto_plan: true },
    { replan: { size: planning.size, plan: planning.plan, same_scope: true } },
  ] as Partial<Task>[]) {
    const queued = transition({ ...planning, ...overrides }, 'plan-ready');
    assert.ok(queued.ok);
    assert.equal(queued.task.state, 'queued');
    const held = transition({ ...planning, ...overrides }, 'plan-ready', undefined, { requirePlanApproval: true });
    assert.ok(held.ok);
    assert.equal(held.task.state, 'plan-ready');
  }


  const escalated = await fixture(t, 'plan-risk-escalates');
  await escalated.start();
  const stopped = await escalated.state('stuck');
  assert.equal(stopped.plan_risk, 'low');
  assert.equal(stopped.plan_risk_pending, 'normal');
  assert.match(stopped.needs_you_reason, /Approve to continue/);
  assert.ok(!(await escalated.store.readRuns(escalated.task.id)).some(run => run.step === 'review'));
  assert.equal(transition(stopped, 'retry', undefined, { auto: true }).ok, false);
  assert.ok((await escalated.store.transition(escalated.task.id, 'retry')).ok);
  assert.equal((await escalated.state('ready')).plan_risk, 'normal');
  assert.equal((await escalated.store.readRuns(escalated.task.id)).filter(run => run.step === 'code').length, 1);
});

test('scenario: high-risk plans and project opt-outs wait for plan approval', async t => {
  for (const [request, auto, risk] of [
    ['ibird-0038', true, 'high'], ['Fix answer.js normal-risk-plan', false, 'normal'],
  ] as const) {
    const f = await fixture(t, request);
    await f.store.saveProject({ approve_plans_automatically: auto }, 'trial');
    await f.start();
    assert.equal((await f.state('plan-ready')).plan_risk, risk);
    assert.deepEqual((await f.store.readRuns(f.task.id)).map(run => run.step), ['plan']);
  }
});

test('scenario: a low-risk replan keeps the tier already approved for coded changes', async t => {
  const f = await fixture(t, 'plan-risk-escalates');
  await f.store.saveProject({ plan_critic: true, gates: { sensitive: ['answer'] } }, 'trial');
  await f.start();
  assert.equal((await f.state('stuck')).plan_risk_pending, 'high');
  assert.ok((await f.store.transition(f.task.id, 'retry')).ok);
  assert.equal((await f.state('ready')).plan_risk, 'high');

  assert.ok((await f.store.transition(f.task.id, 'request-changes', 'Clarify the README wording.')).ok);
  const revised = await f.state('ready', 30000);
  assert.equal(await readFile(join(revised.worktree!, 'README.md'), 'utf8'), 'The answer is 42.\n');
  assert.equal(revised.plan_risk, 'high');
  const events = await f.store.readEvents(f.task.id);
  assert.equal(events.filter(event => event.text === 'Plan approved automatically: low risk').length, 2);
  assert.equal(events.filter(event => event.text.startsWith('This turned out to touch higher-risk work')).length, 1);
});

test('scenario: a small plan waits for approval when the owner chose Full process', async t => {
  const { store, task: automatic } = await fixture(t);
  const owner = await store.createTask('trial', { title: 'Fix the answer', request: automatic.request, lane: 'full' });
  for (const [task, expected] of [[owner, 'plan-ready'], [automatic, 'queued']] as const) {
    assert.equal(task.lane, 'full');
    assert.ok((await store.transition(task.id, 'start-planning')).ok);
    await store.updateTask(task.id, current => ({ ...current, size: 'small' }));
    assert.ok((await store.transition(task.id, 'plan-ready')).ok);
    assert.equal((await store.getTask(task.id)).state, expected);
  }
});

test('scenario: an ordered suggestion waits for landing and asks for approval even for a small plan', async t => {
  const f = await fixture(t);
  await f.store.saveProject({ approve_plans_automatically: false }, 'trial');
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-qu', 'origin', 'main');
  const initial = f.git('rev-parse', 'HEAD');
  const earlier = join(f.root, 'earlier-copy');
  f.git('worktree', 'add', '--detach', earlier, initial);
  await writeFile(join(earlier, 'landed.txt'), 'earlier task');
  f.git('-C', earlier, 'add', 'landed.txt'); f.git('-C', earlier, 'commit', '-qm', 'Earlier task');
  const commit = f.git('-C', earlier, 'rev-parse', 'HEAD');
  const first = await f.store.createTask('trial', { title: 'First suggestion', request: '' },
    task => ({ ...task, state: 'done', unlanded: 1 }));
  const legacy = await f.store.createTask('trial', { title: 'Already finished', request: '' },
    task => ({ ...task, state: 'done', branch: `foreman/${task.id}` }));
  await f.store.updateTask(f.task.id, task => ({ ...task, after: [first.id, legacy.id],
    suggested_from: { source: 'test', index: 1, selection: '[[], "ordered", null, null]', position: 2, total: 2 } }));
  await f.start();
  await until(async () => (await f.store.getTask(f.task.id)).after?.join() === first.id);
  assert.equal((await f.store.getTask(f.task.id)).state, 'inbox');
  assert.deepEqual(await f.store.readRuns(f.task.id), []);
  assert.equal((await f.store.getTask(f.task.id)).worktree, undefined);
  await f.store.updateTask(first.id, task => ({ ...task, unlanded: undefined, landed_commit: commit }));
  await until(async () => (await f.store.readEvents(f.task.id)).some(event => event.text === `Waiting for ${first.id} to reach main before starting this task.`));
  assert.equal((await f.store.getTask(f.task.id)).worktree, undefined);
  f.git('-C', earlier, 'push', '-q', 'origin', 'HEAD:main');
  const planned = await f.state('plan-ready');
  assert.equal(planned.size, 'small');
  assert.equal(f.git('rev-parse', 'main'), initial);
  assert.equal(planned.base, commit);
  assert.equal(await readFile(join(planned.worktree, 'landed.txt'), 'utf8'), 'earlier task');
  assert.equal(planned.after, undefined);
  assert.deepEqual((await f.store.readRuns(f.task.id)).map(run => run.step), ['plan']);
});

test('scenario: an environment failure at push waits and resumes landing without another coding turn', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  const remote = join(f.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  f.git('remote', 'add', 'origin', remote); f.git('push', '-qu', 'origin', 'main');
  await f.start();
  const ready = await f.state('ready');
  const run = jobScope.run.bind(jobScope);
  let pushes = 0;
  t.mock.method(jobScope, 'run', (job: Job, work: () => unknown) => {
    if (job.store === f.store && job.kind === 'push' && ++pushes === 1) {
      throw new Environment({ message: 'Foreman cannot run Node. Restore Node 26 and restart Foreman.' });
    }
    return run(job, work);
  });
  assert.ok((await f.store.transition(ready.id, 'accept')).ok);
  const stopped = await until(async () => {
    const task = await f.store.getTask(ready.id);
    return (task.worker?.environment || task.state === 'stuck') && task;
  });
  assert.equal(stopped.state, 'landing');
  assert.match(stopped.worker.environment.message, /cannot run Node/);
  await f.store.updateTask(ready.id, task => { task.worker!.environment!.until = 0; return task; });
  const done = await f.state('done');
  assert.equal(pushes, 2);
  assert.equal(f.git('--git-dir=' + remote, 'rev-parse', 'main'), done.landed_commit);
  assert.equal((await f.store.readRuns(ready.id)).filter(run => run.step === 'code').length, 1);
});

test('scenario: a busy test server port stops at Try again without a fix round', async t => {
  let held = true;
  t.mock.method(processProbes, 'listeners', async (port: number) => held && port === 4390 ? [99999999] : []);
  const f = await fixture(t, 'Fix answer.js', true);
  // The coding turn recovers from the same port problem before the tests encounter it again.
  await f.store.updateTask(f.task.id, task => ({ ...task, worker: {
    epoch: 'retry', spent_ms: 0, tokens: 0, environment_retry: 'Port 4390 is busy. Stop the server using it.',
  } }));
  await f.store.saveProject({ checks: [], gates: { tests: "printf '%s\\n' 'ok 1 - saved an answer' '[help-demo] Port 4390 is in use' '  at startup (help.js:10)'; exit 1" } }, 'trial');
  await f.start();
  const stopped = await until(async () => {
    const task = await f.store.getTask(f.task.id);
    return task.worker?.environment && task;
  });
  const gate = stopped.gates.find((gate: Gate) => gate.key === 'tests');
  assert.equal(stopped.state, 'checking');
  assert.match(stopped.worker.environment.message, /Port 4390 is busy/);
  assert.equal(gate.status, 'pending');
  assert.equal(gate.rounds, 0);
  assert.equal(stopped.tests_spent_ms ?? 0, 0);
  held = false;
  await f.store.saveProject({ checks: [], gates: { tests: 'true' } }, 'trial');
  await f.store.updateTask(f.task.id, task => { task.worker!.environment!.until = 0; return task; });
  assert.equal((await f.state('ready')).worker?.environment_retry, undefined);
  assert.equal((await f.store.readRuns(f.task.id)).filter(run => run.step === 'code').length, 1);
});

test('scenario: a checking task whose copy cannot be recreated waits on the Mac', async t => {
  const f = await fixture(t, 'Fix answer.js', true);
  await f.start();
  const ready = await f.state('ready');
  // A regular file in the folder path makes git worktree add fail.
  const blocker = join(f.root, 'blocker');
  await writeFile(blocker, 'not a folder');
  await f.store.updateTask(ready.id, task => ({ ...task, state: 'checking', worktree: join(blocker, ready.id) }));
  const stopped = await until(async () => {
    const task = await f.store.getTask(ready.id);
    return (task.worker?.environment || task.state !== 'checking') && task;
  });
  assert.equal(stopped.state, 'checking');
  assert.equal(stopped.worker.environment.folder, join(blocker, ready.id));
  assert.match(stopped.worker.environment.message, /task folder is missing/);
  assert.ok(!(await f.store.readEvents(ready.id)).some(event => event.type === 'setup-failed'));
});
