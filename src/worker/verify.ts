import { checkLifetime } from './build-queue.ts';
import { dirname, join } from 'node:path';
import { unlink } from 'node:fs/promises';
import { safePath } from '../core/files.ts';
import { arbitrationChoices, arbitrationReport } from '../core/arbitration.ts';
import { choicesFromNote } from '../core/decision.ts';
import type { Action, CodeResult, Gate, Project, ReviewGate, Task } from '../core/index.ts';
import { ownerChecks, ownerCheckSteps } from '../core/owner-checks.ts';
import { checkSetupStop } from '../core/stuck-reasons.ts';
import { reviewRounds, stalled, repeatedThrice, suggestSplit, reviewDecisionChoices, formatFindings } from '../core/review-rounds.ts';
import { buildCommand } from './check-runner.ts';
import { sortedFix } from './checks.ts';
import { checkFiles, filteredCheck, fastLaneExit } from './config.ts';
import { reviewRiskWithMinimum, riskIncreased, taskDiffRisk } from './review-risk.ts';
import { taskForkPoint } from './feature-updates.ts';
import { git, snapshot, changedFiles, diffBetween, reviewFingerprint, diffStats, type DiffStats } from './git.ts';
import type { Context, CheckOrigin } from './index.ts';
import { codeGates, firstLine, Interrupted } from './landing.ts';
import { batchFailureContext } from './landing-bisect.ts';
import { acceptRuling, applyRulings, arbitrate, findingPaths, noteTrimOnStart, taskPodReport } from './reviews.ts';
import { fitPromptDiff } from './prompt-budget.ts';
import { promptFor } from './prompts.ts';
import { testRisks } from './test-risk.ts';
import { assertionFixInstructions } from './test-scan-detail.ts';
import { legacyFindingText } from './test-weakening.ts';
import { recordTestUpdates } from './test-updates.ts';
import { testsLimit } from './task-budget.ts';
import { evaluateGate } from './verify-gate.ts';
import { Paused, verifyJobs } from './verify-jobs.ts';
import { recordLaunchCheck } from './launch-check.ts';
import { recordAndroidLaunch, type AndroidLaunchRunner } from './launch-android.ts';
import { launchEnabled, launchGates } from './launch-gate.ts';
export { unrunNote } from './unrun-tests.ts';

interface VerifyHost extends Omit<Parameters<typeof evaluateGate>[0], 'buildCommand'> {
  androidLaunch: AndroidLaunchRunner;
  gateOutcomes(task: Task): string;
  task(ctx: Context): Promise<Task>;
  save(ctx: Context, update: (task: Task) => Task): Promise<Task>;
  move(ctx: Context, action: Action, note?: string): Promise<Task>;
  prepareTaskCopy(ctx: Context, project: Project, task: Task, origin?: CheckOrigin): Promise<void>;
  saveRemainingChanges(ctx: Context, task: Task): Promise<void>;
  codingResult(ctx: Context, project: Project, step: 'code' | 'fix', cwd: string, extra?: string): Promise<CodeResult>;
  refreshScreenshotEvidence(ctx: Context, task: Task): Promise<Task>;
  reviewHost(): Parameters<typeof applyRulings>[0];
  reviewMaterial(ctx: Context, project: Project, task: Task, step: ReviewGate, files: string[], fork: string): Promise<{ hash: string }>;
}

function recordProofStep(task: Task, proof?: string) {
  const steps = task.check_steps?.filter(step => !step.startsWith('Proof:')) ?? [];
  task.check_steps = ownerCheckSteps(proof ? [proof, ...steps] : steps);
  if (task.worker?.result) task.worker.result.check_steps = task.check_steps;
  return task;
}

function retireReviewExplanations(task: Task): Task {
  for (const key of ['review', 'security'] as const) {
    if (task.review_explanations?.[key]) task.review_explanations[key] = null;
  }
  return task;
}

export async function retireWaitingReviewExplanations(host: Pick<VerifyHost, 'save'>, ctx: Context, task: Task): Promise<Task> {
  return task.review_explanations?.review || task.review_explanations?.security
    ? host.save(ctx, retireReviewExplanations)
    : task;
}

export async function fixGate(host: VerifyHost, ctx: Context, project: Project, cwd: string): Promise<void> {
    let task = await host.task(ctx);
    let pending = task.worker!.pending_fix!;
    if (!pending.before_commit) {
      await host.saveRemainingChanges(ctx, task);
      const before_commit = await git(task.worktree!, ['rev-parse', 'HEAD'], ctx.controller.signal);
      const before = pending.before ?? await snapshot(task, ctx.controller.signal);
      pending = { ...pending, before_commit, before };
      await host.save(ctx, current => { current.worker!.pending_fix = pending; return current; });
    }
    const reviewState = async () => {
      const records = await host.store.readReviews(task.id);
      const latest = records.findLast(record => record.gate === pending.gate);
      const original = latest?.reused_from ? records.find(record => record.id === latest.reused_from) : latest;
      return { latest, corrected: original?.findings.some(f => f.correction?.kind === 'wrong' && f.correction.by === 'owner') };
    };
    let extra = pending.extra;
    let fitted: ReturnType<typeof fitPromptDiff> | undefined;
    if (pending.kind === 'review') {
      const { latest, corrected } = await reviewState();
      if (corrected) {
        await host.save(ctx, current => {
          delete current.worker!.pending_fix;
          current.gates!.find(g => g.key === pending.gate)!.status = 'pending';
          return current;
        });
        return;
      }
      if (pending.gate === 'review' && extra.includes('Fewer assertions:')) {
        if (!task.test_weakening?.some(f => f.assertionChange)) task = await recordWeakening(host, ctx, project, task, 'fix', pending);
        extra += assertionFixInstructions(task.test_weakening ?? [], extra);
      }
      const { signal } = ctx.controller;
      const reviewHost = host.reviewHost();
      const extraRead = await reviewHost.troubleshootDirectories(project);
      const prompt = await promptFor(host.store, project, task, 'fix', '', extraRead, undefined, undefined, signal);
      const diff = await diffBetween(task, project, await taskForkPoint(project, task, signal), signal);
      const keep = [...findingPaths(task, project, latest), ...(task.files ?? []).flatMap(file => [join(file), join(project.subdir, file)])];
      extra += '\nDiff against the base commit:\n';
      fitted = fitPromptDiff(diff, extra.length + prompt.length, keep);
      extra += fitted.text;
    }
    const run = () => host.codingResult(ctx, project, 'fix', cwd, extra);
    const result = fitted?.summarised ? await noteTrimOnStart(host.reviewHost(), ctx, 'fix', fitted, run) : await run();
    await host.prepareTaskCopy(ctx, project, task);
    const changed = pending.before !== await snapshot(task, ctx.controller.signal);
    await recordWeakening(host, ctx, project, task, 'fix', pending);
    const { files } = await verificationFiles(task, project, ctx.controller.signal);
    const fork = await taskForkPoint(project, task, ctx.controller.signal);
    const updates = await recordTestUpdates(task, project, pending.before_commit!, fork, result, true, ctx.controller.signal);
    const phase = task.arbitration?.[pending.gate as ReviewGate]?.phase;
    const parallel = true;
    const key = pending.gate!;
    const reviewGate = key === 'review' || key === 'security' ? key : undefined;
    const unchangedReview = !changed && pending.kind === 'review' && !(await reviewState()).corrected;
    const explanation = (result.fix_explanation ?? result.summary ?? '').trim();
    let decision = unchangedReview ? choicesFromNote(explanation) : undefined;
    if (unchangedReview && !decision) {
      const latest = reviewRounds(await host.store.readEvents(ctx.id), key).at(-1);
      if (latest?.findings.length && latest.findings.every(f => /^W-[0-9a-f]{6} /.test(f.text))) {
        const gate = task.gates!.find(g => g.key === key)!;
        const headline = gate.name + ' still blocks on ' + latest.findings.length + ' test-scan findings only you can waive';
        decision = { gate: gate.key, headline, report: formatFindings(latest.findings), choices: reviewDecisionChoices(latest) };
      }
    }
    const retry = unchangedReview && reviewGate && explanation && !decision && task.review_explanations?.[reviewGate] === undefined;
    const stop = unchangedReview && !retry && (decision || phase !== 'scoped' && phase !== 'final');
    const launch = changed ? await launchGates(project, task, files) : undefined;
    await host.save(ctx, task => {
      task.test_updates = updates.length ? updates : undefined;
      const gate = task.gates!.find(g => g.key === pending.gate)!;
      if (gate.key === 'tests' && ctx.testsSpent >= testsLimit(task)) ctx.testsSpent = 0;
      if (gate.key === 'layout') {
        task.worker!.layout_fix = true;
        result.screenshot_path ??= task.worker!.result?.screenshot_path;
      }
      gate.rounds++; gate.status = stop ? 'failed' : 'pending';
      if (retry && reviewGate) (task.review_explanations ??= {})[reviewGate] = explanation;
      if (changed) retireReviewExplanations(task);
      if (launch) {
        for (const earlier of task.gates!.slice(0, parallel ? undefined : task.gates!.indexOf(gate))) earlier.status = 'pending';
        // A fix may introduce sensitive files; additions to policy must also be enforced.
        const required = [...codeGates(project, task, files), ...launch];
        for (const previous of task.gates!) if (previous.key !== 'launch' && !required.some(g => g.key === previous.key)) required.push(previous);
        task.gates = required.map(next => task.gates!.find(g => g.key === next.key) ?? next);
      }
      task.worker!.result = result;
      task.change_report = result.change_report ?? task.change_report;
      task.check_steps = result.check_steps; task.watch_for = result.watch_for;
      task.worker![pending.kind === 'check' ? 'check_fix' : 'review_fix'] = true;
      delete task.worker!.pending_fix;
      return task;
    });
    if (stop) {
      if (decision) {
        await host.save(ctx, task => ({ ...task, decision, agent_note: decision.report }));
        await host.move(ctx, 'decide');
        throw new Interrupted('The review fix changed nothing.');
      }
      await stopUnchangedReview(host, ctx, project, task.gates!.find(g => g.key === key)!, result, explanation);
    }
}

async function stopUnchangedReview(host: VerifyHost, ctx: Context, project: Project, gate: Gate, result: CodeResult, explanation: string, rereviewed = false): Promise<never> {
    const task = await host.task(ctx);
    const pods = await taskPodReport(task, project, ctx.controller.signal).catch(() => '');
    await host.save(ctx, task => ({ ...task, agent_note: explanation, result: `${result.summary}${pods}\n\n${ownerChecks(result)}\n\nBranch: \`${task.branch}\`\nWorktree: \`${task.worktree}\`\n\nGates:\n${host.gateOutcomes(task)}` }));
    const finding = gate.detail.match(/^\d+ blocking findings?/)?.[0] ?? firstLine(gate.detail);
    const reason = rereviewed ? 'Foreman stopped after the reviewer considered the explanation' : 'Foreman stopped before another review';
    await host.move(ctx, 'stuck', `${gate.name} still fails, and the fix attempt changed nothing, so ${reason}: ${finding}. ${explanation ? "The agent's explanation is shown below. " : ''}Reply with what it needs, then Try again.`);
    throw new Interrupted('The review fix changed nothing.');
}
async function recordChangeSize(host: VerifyHost, ctx: Context, project: Project, task: Task, stats?: DiffStats, reason?: string) {
    const { signal } = ctx.controller;
    // The tightening comparison uses the diff at first Ready.
    const wasReady = (await host.store.readEvents(ctx.id)).some(e => e.data.to === 'ready' || e.type === 'ready');
    if (!wasReady) stats ??= await diffStats(task, project.subdir, signal, await taskForkPoint(project, task, signal));
    const size = !wasReady && stats?.ok ? { lines: stats.files.reduce((sum, f) => sum + f.added + f.removed, 0), files: stats.files.length } : undefined;
    const changed = size && (size.lines !== task.change_size?.lines || size.files !== task.change_size?.files);
    if (!changed && !reason) return task;
    return host.save(ctx, t => ({ ...t, ...(changed ? { change_size: size } : {}), ...(reason ? { lane: 'full', lane_exit: reason } : {}) }));
}

export async function checkLane(host: VerifyHost, ctx: Context, project: Project, task: Task) {
    if (task.lane !== 'fast') return task;
    const fork = await taskForkPoint(project, task, ctx.controller.signal);
    const stats = await diffStats(task, project.subdir, ctx.controller.signal, fork);
    const reason = fastLaneExit(project, task, stats);
    const updated = await recordChangeSize(host, ctx, project, task, stats, reason);
    if (reason) await host.event(ctx.id, 'lane-changed', 'Left the quick lane: ' + reason + '. It gets the full checks from here.');
    return updated;
}
export async function recordWeakening(host: VerifyHost, ctx: Context, project: Project, task: Task, source: string, pending = task.worker?.pending_fix) {
    const findings = await testRisks(task, project, ctx.controller.signal);
    if (findings.some(f => f.blocking)) {
      const events = await host.store.readEvents(ctx.id);
      const seen = new Set(events.filter(e => e.type === 'test-weakening').flatMap(e => Array.isArray(e.data.keys) ? e.data.keys : []));
      const keys = findings.filter(f => f.blocking).map(f => f.key).filter(key => !seen.has(key) && !pending?.weak_before?.includes(key));
      if (keys.length) await host.event(ctx.id, 'test-weakening', 'Flagged changes that weaken tests or checks.', {
        keys, source, round: pending ? { kind: pending.kind, gate: pending.gate } : null,
      });
    }
    if (JSON.stringify(findings) === JSON.stringify(task.test_weakening ?? [])) return task;
    return host.save(ctx, current => ({ ...current, test_weakening: findings }));
}
export const verificationFiles = (task: Task, project: Project, signal: AbortSignal) =>
  checkFiles(project, task, signal, () => changedFiles(task, project, signal));

export async function verify(host: VerifyHost, ctx: Context, project: Project, cwd: string, source: string): Promise<void> {
    let task = await host.task(ctx);
    if (!task.gates) {
      const { files } = await verificationFiles(task, project, ctx.controller.signal);
      const launch = await launchGates(project, task, files);
      task = await host.save(ctx, task => ({ ...task, gates: [...codeGates(project, task, files), ...launch] }));
    }
    for (const key of ['review', 'security'] as const) {
      const entry = task.arbitration?.[key];
      if (entry?.phase === 'ruled') await applyRulings(host.reviewHost(), ctx, project, task, key);
      if (entry?.phase === 'decision' && task.decision) {
        await host.move(ctx, 'decide');
        throw new Interrupted();
      }
    }
    task = await host.task(ctx);
    if (task.worker!.pending_fix) await fixGate(host, ctx, project, cwd);
    for (;;) {
      task = await host.task(ctx);
      task = await host.refreshScreenshotEvidence(ctx, task);
      task = await recordWeakening(host, ctx, project, task, source);
      const pendingChat = (await host.store.readChat('task', ctx.id)).some(m => m.role === 'you' && ['sent', 'waiting'].includes(m.state));
      if (pendingChat) {
        task = await retireWaitingReviewExplanations(host, ctx, task);
        const result = await host.codingResult(ctx, project, 'code', cwd);
        await host.prepareTaskCopy(ctx, project, task);
        const { files } = await verificationFiles(task, project, ctx.controller.signal);
        const launch = await launchGates(project, task, files);
        task = await host.save(ctx, task => { task.worker!.result = result; task.change_report = result.change_report ?? task.change_report; task.check_steps = result.check_steps; task.watch_for = result.watch_for; task.gates = [...codeGates(project, task, files), ...launch].map(gate => ({ ...gate, rounds: task.gates?.find(g => g.key === gate.key)?.rounds ?? 0 })); return task; });
        source = 'chat';
        task = await host.refreshScreenshotEvidence(ctx, task);
        task = await recordWeakening(host, ctx, project, task, source);
        await host.saveRemainingChanges(ctx, task);
        await host.event(ctx.id, 'check-restarted', 'Checking again after your message.');
      }
      const diffRisk = await taskDiffRisk(project, task, ctx.controller.signal);
      const risk = reviewRiskWithMinimum(task, diffRisk);
      if (task.plan_risk && riskIncreased(task.plan_risk_approved ?? task.plan_risk, diffRisk.level)) {
        await host.save(ctx, current => ({ ...current, plan_risk_pending: diffRisk.level, review_risk: risk }));
        await host.move(ctx, 'stuck', `This turned out to touch higher-risk work (${diffRisk.reason}). Approve to continue.`);
        throw new Interrupted();
      }
      const dropSecurity = risk.level === 'low' && !task.worker?.landing_fix && task.gates!.some(g => g.key === 'security');
      if (dropSecurity || JSON.stringify(risk) !== JSON.stringify(task.review_risk)) {
        task = await host.save(ctx, current => ({ ...current, review_risk: risk,
          gates: dropSecurity ? current.gates!.filter(g => g.key !== 'security') : current.gates }));
      }
      const { files, error: readError } = await verificationFiles(task, project, ctx.controller.signal);
      const measured = task.lane === 'fast';
      task = await checkLane(host, ctx, project, task);
      if (!launchEnabled(project) && task.gates!.some(g => g.key === 'launch'))
        task = await host.save(ctx, current => ({ ...current, gates: current.gates!.filter(g => g.key !== 'launch') }));
      const additional = [...codeGates(project, task, files), ...await launchGates(project, task, files)].filter(required => !task.gates!.some(g => g.key === required.key));
      if (additional.length) task = await host.save(ctx, current => ({ ...current, gates: [...current.gates!, ...additional] }));
      for (const passed of task.gates!.filter(g => g.status === 'passed')) {
        if (passed.key !== 'review' && passed.key !== 'security') continue;
        const stamp = await reviewFingerprint(task, project.base, ctx.controller.signal);
        const material = await host.reviewMaterial(ctx, project, task, passed.key, files, stamp.fork);
        if (!stamp.clean || stamp.commit !== passed.commit || stamp.hash !== passed.content_hash || material.hash !== passed.context_hash) {
          task = await host.gateSave(ctx, passed.key, { status: 'pending' });
        }
      }
      let pending = task.gates!.filter(g => g.key !== 'layout' && !['passed', 'skipped'].includes(g.status));
      if (readError) {
        pending = pending.filter(g => filteredCheck(project, g));
        if (!pending.length) throw readError;
      }
      if (!pending.length) {
        if (!measured) await recordChangeSize(host, ctx, project, task);
        await recordLaunchCheck(host, ctx, project, task, files, cwd);
        await recordAndroidLaunch(host, ctx, project, task, files, cwd);
        return;
      }
      if (pending.length > 1) pending = pending.filter(g => g.key !== 'launch');
      const gateHost = { ...host, buildCommand };
      const parallel = true;
      const firstReview = pending.find(g => g.key === 'review' || g.key === 'security');
      const hasChecks = pending.some(g => g.key !== 'review' && g.key !== 'security');
      // Check commands can create files while review is measuring the worktree.
      const deferReview = firstReview && hasChecks;
      if (deferReview) await host.store.activity(ctx.id, 'The review starts after the checks finish', true);
      const gates = parallel ? pending.filter(g => !['review', 'security'].includes(g.key) || !deferReview && g === firstReview) : pending.slice(0, 1);
      let preparation: Promise<unknown> | undefined;
      const prepare = (check: Context) => preparation ??= host.prepareTaskCopy(check.parallelParent ?? check, project, task, 'task-check');
      using lifetimes = new DisposableStack();
      const siblings: ReturnType<typeof checkLifetime>[] = [];
      const run = async (gate: Gate, check: Context, fail?: () => Promise<void>) => {
        if (gate.key === 'tests' && task.check_steps?.some(step => step.startsWith('Proof:')))
          await host.save(check, current => recordProofStep(current));
        const lifetime = lifetimes.use(checkLifetime(() => {
          // verifyJobs saves results together. A held sibling must yield so the others can finish saving.
          if (check.parallelParent && siblings.some(other => other.started())) check.controller.abort(new Paused());
        }));
        siblings.push(lifetime);
        return lifetime.run(() => evaluateGate(gateHost, check, project, task, cwd, files, gate, prepare, fail));
      };
      const root = task.worktree!;
      const signal = ctx.controller.signal;
      const untracked = ['ls-files', '--others', '--exclude-standard', '-z'];
      // A check can change ignore rules, so include ignored paths in the snapshot.
      const before = hasChecks ? new Set((await git(root, ['ls-files', '--others', '--cached', '-z'], signal)).split('\0')) : undefined;
      const results = parallel ? await verifyJobs(ctx, gates.map(gate => (check, fail) => run(gate, check, fail)), result => Boolean(result?.failure)) : [{ index: 0, value: await run(gates[0], ctx) }];
      if (before) {
        const removed: string[] = [];
        try {
          for (const file of (await git(root, untracked, signal)).split('\0')) {
            if (!file || before.has(file) || file.endsWith('/') || file.includes('\uFFFD')) continue;
            const parent = dirname(file);
            if (parent !== '.') await safePath(root, parent);
            await unlink(join(root, file));
            removed.push(file);
          }
        } finally {
          if (removed.length) await host.event(ctx.id, 'check-cleanup',
            'Removed files created by checks: ' + removed.map(file => JSON.stringify(file)).join(', '), { files: removed });
        }
      }
      for (const result of results) if ('cancelled' in result) await host.gateSave(ctx, gates[result.index].key, { status: 'pending' });
      const screenshotCommit = parallel && (await host.task(ctx)).snapshot_update?.commit;
      for (const result of results) {
        if ('error' in result) throw result.error;
        if (!('value' in result) || !result.value) continue;

        const { gate, model, landingFix, command, event, testFields, detail, failure, sorted, headline, log, projectProblem, unrelated, loadRelated, reviewed, proofLine } = result.value;
        if (screenshotCommit && screenshotCommit !== task.snapshot_update?.commit && !log?.endsWith('-full.log')) {
          await host.gateSave(ctx, gate.key, { status: 'pending' }); continue;
        }
        if (failure && reviewed) await host.save(ctx, current => ({ ...current, review_risk_blocked: true }));
        // Command gates finish before steering; discard their stale outcome, including failures.
        if ((await host.store.readChat('task', ctx.id)).some(m => m.role === 'you' && ['sent', 'waiting'].includes(m.state))) continue;
        const explanation = reviewed && task.review_explanations?.[gate.key as ReviewGate];
        if (reviewed?.result === 'plan-problem' && !explanation) {
          const problem = { reason: reviewed.findings[0].text, corrected_plan: reviewed.notes[0] };
          const repeated = Boolean(task.plan_problem);
          await host.save(ctx, t => ({ ...t, plan_problem: problem, plan: repeated ? problem.corrected_plan : t.plan }));
          await host.event(ctx.id, 'plan-problem', problem.reason);
          await host.move(ctx, repeated ? 'plan-wrong' : 'replan');
          throw new Interrupted();
        }
        const status = failure ? 'failed' : !model && !command ? 'skipped' : 'passed';
        const phase = task.arbitration?.[gate.key as ReviewGate]?.phase;
        if (reviewed && !failure && (phase === 'scoped' || phase === 'final'))
          await acceptRuling(host.reviewHost(), ctx, project, task, gate.key as ReviewGate, reviewed, detail);
        else {
          const update = { ...testFields, status, detail, load_related: loadRelated, ...(gate.key === 'build' && !command ? { ms: undefined, built_at: undefined, commit: undefined, log: undefined } : gate.key === 'launch' ? { log, command } : log ? { log } : {}) } satisfies Partial<Gate>;
          if (proofLine) await host.save(ctx, current => {
            Object.assign(current.gates!.find(item => item.key === gate.key)!, update);
            return recordProofStep(current, proofLine);
          });
          else if (explanation) await host.save(ctx, current => {
            Object.assign(current.gates!.find(item => item.key === gate.key)!, update);
            current.review_explanations![gate.key as ReviewGate] = null;
            return current;
          });
          else await host.gateSave(ctx, gate.key, update);
        }
        await host.event(ctx.id, !model && command ? failure ? 'check-failed' : 'check-passed' : 'gate-finished', `${gate.name} ${status}: ${detail}`, { ...event, status,
          ...(reviewed?.classified ? { findings: reviewed.classified.blocking, notes: reviewed.classified.notes, model: reviewed.model || reviewed.agent + ' default', round: reviewed.round, reused: Boolean(reviewed.reused_from) } : {}) });
        // A paused sibling sorts after the failure that starts a repair.
        if (failure || result === results.at(-1)) lifetimes.dispose();
        const blockers = reviewed?.classified?.blocking;
        const onlyRemovalsAfterFix = gate.key === 'review' && gate.rounds >= 1 && blockers?.length &&
          blockers.every(f => /^W-[0-9a-f]{6} Test removed: /.test(f.text));
        if (failure && onlyRemovalsAfterFix && phase !== 'scoped' && phase !== 'final') {
          const decision = { gate: gate.key, headline: gate.name + ' still blocks on test removals after a fix attempt',
            report: formatFindings(blockers), choices: reviewDecisionChoices({ findings: blockers }) };
          await host.save(ctx, current => ({ ...current, decision, agent_note: decision.report, result: task.worker!.result!.summary }));
          await host.move(ctx, 'decide');
          throw new Interrupted(decision.headline);
        }
        if (explanation && failure && phase !== 'scoped' && phase !== 'final')
          await stopUnchangedReview(host, ctx, project, { ...gate, detail }, task.worker!.result!, explanation, true);
        const rounds = failure && reviewed && !reviewed.reused_from ? reviewRounds(await host.store.readEvents(ctx.id), gate.key) : undefined;
        if (failure && reviewed && task.review_risk?.level === 'low') {
          const latest = reviewRounds(await host.store.readEvents(ctx.id), gate.key).at(-1);
          if (latest?.findings.some(f => /^W-[0-9a-f]{6} /.test(f.text))) {
            const decision = { gate: gate.key, headline: gate.name + ' found blocking test changes',
              report: formatFindings(latest.findings), choices: reviewDecisionChoices(latest) };
            await host.save(ctx, current => ({ ...current, decision, agent_note: decision.report }));
            await host.move(ctx, 'decide');
          } else {
            await host.move(ctx, 'stuck', 'The low-risk review found a blocking issue: ' + firstLine(failure) + '. Raise the review risk or send a fix instruction before trying again.');
          }
          throw new Interrupted();
        }
        if (reviewed && (gate.key === 'review' || gate.key === 'security')) {
          const key = gate.key;
          const entry = task.arbitration?.[key];
          if (entry?.phase === 'scoped' || entry?.phase === 'final') {
            if (!failure) continue;
            const report = arbitrationReport(entry, reviewed);
            if (entry.phase === 'final') {
              await host.save(ctx, t => ({ ...t, result: report }));
              await host.move(ctx, 'stuck', gate.name + " still fails after the arbiter's scoped round and your extra round: " + reviewed.findings[0].text + ". The arbiter's sorting is in the report.");
            } else {
              const decision = { headline: "The review still fails after the arbiter's scoped round", report, choices: arbitrationChoices };
              await host.save(ctx, t => {
                Object.assign(t.arbitration![key]!, { phase: 'decision', scoped_review_id: reviewed!.id });
                return { ...t, decision, result: report };
              });
              await host.move(ctx, 'decide');
            }
            throw new Interrupted();
          }
          if (failure && task.review_risk?.level !== 'low' && !projectProblem && gate.rounds >= 2 && !entry && !reviewed.findings.some(f => /^W-[0-9a-f]{6} /.test(f.text)) && !(rounds && repeatedThrice(rounds))) {
            await arbitrate(host.reviewHost(), ctx, project, task, key, cwd, reviewed);
            if ((await host.task(ctx)).worker!.pending_fix) await fixGate(host, ctx, project, cwd);
            continue;
          }
        }
        if (!failure) continue;
        if (rounds) {
          const latest = rounds.at(-1)!;
          const previous = rounds.at(-2)?.findings ?? [];
          const newRepairInstructions = task.test_weakening?.some(f => f.description &&
            latest.findings.some(item => item.text === f.description && previous.some(old => old.id === item.id && old.text === legacyFindingText(f))));
          if (!newRepairInstructions && (stalled(rounds) || repeatedThrice(rounds))) {
            const headline = gate.name + ' is not converging: ' + latest.findings.length + ' blocking findings after ' + rounds.length + ' rounds';
            const groups = ['P1', 'P2', 'P3'].map(priority => {
              const findings = latest.findings.filter(f => f.priority === priority);
              return findings.length ? '### ' + priority + '\n' + formatFindings(findings) : '';
            });
            const report = [...groups,
              latest.notes.length ? 'Notes\n' + formatFindings(latest.notes) : '',
              ['| Round | Model | Blocking | Fixed | Repeated | New |', '|---|---|---|---|---|---|',
                ...rounds.map(r => '| ' + [r.round, r.model, r.findings.length, r.fixed, r.repeated, r.new].join(' | ') + ' |')].join('\n'),
              suggestSplit(rounds[0]) ? 'Consider splitting this work across files.' : '', 'What Try it would show\n' + ownerChecks(task.worker!.result!)].filter(Boolean).join('\n\n');
            await host.save(ctx, t => ({ ...t, decision: { gate: gate.key, headline, report, choices: reviewDecisionChoices(latest) }, result: task.worker!.result!.summary }));
            await host.move(ctx, 'decide');
            throw new Interrupted(headline);
          }
        }
        if (landingFix || projectProblem || gate.rounds >= (gate.key === 'launch' ? 1 : 2)) {
          const result = (await host.task(ctx)).worker!.result!;
          const pods = await taskPodReport(task, project, ctx.controller.signal).catch(() => '');
          await host.save(ctx, task => ({ ...task, result: `${result.summary}${pods}\n\n${ownerChecks(result)}\n\nBranch: \`${task.branch}\`\nWorktree: \`${task.worktree}\`\n\nGates:\n${host.gateOutcomes(task)}` }));
          await host.move(ctx, 'stuck', headline?.startsWith(checkSetupStop) ? headline : detail.startsWith("The check itself couldn't run:") ? detail : landingFix
            ? `The checks failed after merging newer work: ${gate.name} still fails after the landing fix. ${(headline ?? firstLine(detail)).replace(/[.!]+$/, '')}.${batchFailureContext(landingFix.batch_with)}`
            : projectProblem ? detail : `${gate.name} still fails after ${gate.key === 'launch' ? 'one fix attempt' : 'two fix attempts'}: ${reviewed ? reviewed.findings.length + ' blocking findings' : firstLine(detail)}.${unrelated ? ' Some failures here also fail without this change or passed when re-run; Try again re-runs the checks.' : ''}`);
          throw new Interrupted('A required gate still fails.');
        }
        // Save before launching the fixer, so subscription pauses and restarts resume the same attempt.
        let extra = model ? `Blocking ${gate.name.toLowerCase()} findings:\n${failure}` : !log ? failure : `Failing checks (worker verified):\n${command}\n${failure}\nFull output: ${join(dirname(await host.store.taskFile(ctx.id)), 'runs', log!)}`;
        extra += '\n' + (model ? 'Resolve only these findings. If you changed a test, include its file, name and reason in test_updates.' : sorted || sortedFix('', failure, []));
        if (gate.key === 'types') {
          extra += '\nAccount for every confirmed TypeScript diagnostic at its reported location. Inspect related uses of the same value or fixture, and read the full check log if a diagnostic message is clipped.';
        }
        if (gate.key === 'lint') extra += '\nFix only the reported problems on lines this task changed. You may use auto-fix on those files only. Preserve unrelated lines and never run auto-fix on the whole project.';
        await host.save(ctx, task => { task.worker!.pending_fix = { kind: model ? 'review' : 'check', gate: gate.key, extra, weak_before: task.test_weakening?.map(f => f.key) ?? [] }; return task; });
        await fixGate(host, ctx, project, cwd);
      }
    }
}
