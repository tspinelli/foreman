import { checkRequirements } from '../core/requirements.ts';
import { isSelfRepo, postReviewNotice } from '../core/task-notices.ts';
import { ownerCheckSteps } from '../core/owner-checks.ts';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseRulings, rulingCounts, scopedFix } from '../core/arbitration.ts';
import { safePath } from '../core/files.ts';
import { confirmSpec } from '../core/standing-spec.ts';
import type { Agent, Arbitration, ForemanStore, Project, ReviewGate, ReviewRecord, RunReceipt, Task } from '../core/index.ts';
import { modelCatalog } from '../core/models.ts';
import { describedDefect, fixReviewInstructions } from '../core/review-finish-line.ts';
import { classify, formatFindings, missingTestVerdict, normalizeReview, type ReviewFinding } from '../core/review-rounds.ts';
import { taskCategory } from '../core/task-kinds.ts';
import { projectTaskBranches } from './check-base.ts';
import { modelRule, reviewRule, highRiskCodexReview } from './config.ts';
import { changedFilesFrom, checkAbsorbedWork, diffBetween, forkPoint, git, reviewFingerprint, reviewRoundChanges } from './git.ts';
import type { Context } from './index.ts';
import { gitPodChanges, podReport } from './pods.ts';
import { generatedInScope, generatedPairs, generatedReviewNote, inspectPreparation } from './preparation.ts';
import { fitPromptDiff, fitReviewPrompt, fixRounds } from './prompt-budget.ts';
import { promptFor } from './prompts.ts';
import { assertionReviewInstructions, confirmAssertionCoverage, coverageNote } from './test-scan-detail.ts';
import { currentTestUpdates, missingTestReason } from './test-updates.ts';
import { blocks, reviewFinding, waivedRisk, fixtureFile, testFile } from './test-weakening.ts';
import { revertExcuse } from './revert-attribution.ts';
import { providerName, providerState } from './providers.ts';

export { agentError } from './prompt-budget.ts';

export async function reviewText(root: string, file: string) {
  const path = await safePath(root, file);
  if (!(await lstat(path)).isFile()) throw new Error(`Cannot review ${file} as a text file`);
  const bytes = await readFile(path);
  if (bytes.includes(0) || !Buffer.from(bytes.toString('utf8')).equals(bytes)) throw new Error(`Cannot review binary file ${file}`);
  return bytes;
}

interface ReviewHost {
  store: ForemanStore;
  save(ctx: Context, update: (task: Task) => Task): Promise<Task>;
  event(id: string, type: string, text: string, data: Record<string, unknown>): Promise<void>;
  agent(ctx: Context, project: Project, step: 'review' | 'security' | 'arbiter', cwd: string, extra: string): Promise<any>;
  task(ctx: Context): Promise<Task>;
  troubleshootDirectories(project: Project): Promise<string[]>;
  saveRemainingChanges(ctx: Context, task: Task): Promise<void>;
}

export const digest = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');

export class Recheck extends Error {}

export function authorRun(runs: RunReceipt[], step: 'plan' | 'code') {
  const candidates = runs.filter(run => run.exit === 0 && (run.step === step || run.step === 'chat' && run.budget_epoch && run.chat_step === step));
  // A later read-only request for manual check steps does not change who wrote the patch.
  return (step === 'code' ? candidates.findLast(run => run.commits.length > 0) : undefined) ?? candidates.at(-1);
}

const pictureNote = 'pictures not compared by the reviewer; owner checks them on Changes';
const skipPictures = '\nSkip picture comparison. Do not use Git for pictures. Never return sandbox_blocked for pictures. Return your blocking and notes verdict on the remaining changes.';
export const pictureUnavailable = Symbol('picture unavailable');

function picturePath(task: Task, file: string) {
  return join(task.worktree!, '.foreman', 'context', 'attachments', 'picture-' + file.replaceAll('/', '-'));
}

export function reviewUpdates(task: Task) {
  const files = task.snapshot_update?.files;
  if (!files?.length || !task.worktree) return '';
  return '\nCompare each updated screenshot using these image attachments. Do not use Git for pictures. If you cannot view them, continue the review and put "' + pictureNote + '" in notes. Never return sandbox_blocked for pictures.\n'
    + files.map(f => [f.path, f.before ? 'Before: ' + picturePath(task, f.before) : 'New picture',
      'After: ' + picturePath(task, f.after), f.current === null ? 'Removed since update' : f.current && 'Current: ' + picturePath(task, f.current)].filter(Boolean).join('\n')).join('\n');
}

export async function attachReviewPictures(store: ForemanStore, ctx: Context, task: Task, prompt: string, step: 'review' | 'security' = 'review') {
  const evidence = reviewUpdates(task);
  if (!evidence || !prompt.includes(evidence)) return prompt;
  if (!ctx.skipPictures) {
    try {
      for (const file of task.snapshot_update!.files!) {
        for (const image of [file.before, file.after, file.current]) {
          if (!image) continue;
          const bytes = await store.readRunImage(task.id, image);
          const path = await safePath(task.worktree!, relative(task.worktree!, picturePath(task, image)));
          await writeFile(path, bytes, { flag: 'wx' });
        }
      }
      return prompt;
    } catch { ctx.skipPictures = true; }
  }
  return prompt.replace(evidence, skipPictures);
}

export function pictureLimit(task: Task, what = '') {
  return task.snapshot_update?.files?.length && !task.decision && /\b(?:pngs?|view_image)\b|\b(?:screenshots?|pictures?|images?)\b(?![-./]\w)/i.test(what)
    && /\b(?:compar\w*|view\w*|read|open|inspect|see|diff|display|load|access|render|visual\w*|view_image)\b/i.test(what);
}

export function findingPaths(task: Task, project: Project, previous?: ReviewRecord) {
  return previous?.classified?.blocking.flatMap((finding, i) => {
    if (!finding.file || previous.findings[i]?.correction) return [];
    const file = finding.file.replace(/:\d+(?:[-–:]\d+)?$/, '').replace(/^\.\//, '');
    if (isAbsolute(file) && task.worktree) return [relative(task.worktree, file)];
    return [file, join(project.subdir, file)];
  }) ?? [];
}

type Trim = { summarised: number; total: number };
const freshTrim = new WeakMap<Context, Trim>();

export async function noteTrimOnStart<T>(host: ReviewHost, ctx: Context, step: 'review' | 'security' | 'fix' | 'arbiter',
  fitted: Trim, run: () => Promise<T>, onNoted?: () => void): Promise<T> {
  freshTrim.delete(ctx);
  const receiptStep = step === 'fix' ? 'code' : step;
  const latest = () => host.store.readRuns(ctx.id).then(runs => runs.findLast(receipt =>
    receipt.step === receiptStep || (receipt.step === 'chat' && receipt.chat_step === receiptStep)));
  const before = await latest();
  try { return await run(); }
  finally {
    const after = await latest();
    const trim = after?.independence === 'fresh-session' ? freshTrim.get(ctx) ?? fitted : fitted;
    freshTrim.delete(ctx);
    const questionOnly = ctx.reask?.session && !ctx.reask.fullPromptStarted;
    if (!questionOnly && after?.process_started && after.run !== before?.run && trim?.summarised) {
      await noteTrim(host, ctx, step, trim);
      onNoted?.();
    }
  }
}

async function noteTrim(host: ReviewHost, ctx: Context, step: 'review' | 'security' | 'fix' | 'arbiter', { summarised, total }: Trim) {
  const label = step === 'fix' ? 'fix round' : step === 'arbiter' ? "arbiter's check" : 'review';
  const reader = step === 'fix' ? 'agent' : step === 'arbiter' ? 'arbiter' : 'reviewer';
  await host.event(ctx.id, 'prompt-trimmed', `The ${label} was too big for one agent, so Foreman sent a short summary for ${summarised} of ${total} changed files instead of their full changes. The ${reader} can still open those files.`, { step, summarised, total });
}

function explanationGuidance(explanation?: string | null) {
  return explanation ? '\nThe coding agent made no changes and gave this explanation. Treat it as the agent’s claim and verify it against the code before deciding:\n' + JSON.stringify(explanation) + '\n' : '';
}

export async function fittedDiff(host: ReviewHost, ctx: Context, project: Project, task: Task, step: Parameters<typeof promptFor>[3], extraRead: string[]) {
  const signal = ctx.controller.signal;
  const diff = task.decision && task.state === 'running' ? '' : await diffBetween(task, project, task.base!, signal);
  if (step !== 'review' && step !== 'security') return diff;
  const extra = explanationGuidance(task.review_explanations?.[step]) + await arbiterScope(host, task, step) + (step === 'review' && !task.decision
    ? reviewUpdates(task) + assertionReviewInstructions(task.test_weakening ?? [], task.review_scope?.review?.waived) : '');
  const prompt = await promptFor(host.store, project, task, step, extra, extraRead, undefined, 'fresh-session', signal);
  const previous = (await host.store.readReviews(task.id)).findLast(record => record.gate === step && !record.reused_from);
  const keep = [...findingPaths(task, project, previous), ...(task.files ?? []).flatMap(file => [join(file), join(project.subdir, file)])];
  const fitted = fitReviewPrompt({ fixed: prompt.length + (ctx.reask?.text.length ?? 0), whole: diff, round: '', keep, rounds: fixRounds(task) });
  freshTrim.set(ctx, { summarised: fitted.summarised, total: fitted.total });
  return fitted.whole + extra;
}

export function independenceText(mode: NonNullable<RunReceipt['independence']>, agent: Agent, reason?: string) {
  if (reason && mode === 'fresh-session') return 'Reviewed by the ' + providerName(agent) + ' reviewer in a fresh session. ' + reason + '.';
  if (reason && mode === 'other-model') return 'Reviewed by a different ' + providerName(agent) + ' model. ' + reason + '.';
  if (mode === 'fresh-session') return 'Reviewed by the ' + providerName(agent) + ' reviewer in a fresh session.';
  if (mode === 'other-model') return 'Reviewed by a different ' + providerName(agent) + ' model; no second provider was available.';
  return 'Reviewed by a different provider.';
}

export async function taskPodReport(task: Task, project: Project, signal: AbortSignal) {
  if (!task.worktree || !task.base) return '';
  const run = (args: string[]) => git(task.worktree!, args, signal);
  const head = await run(['rev-parse', 'HEAD']);
  const from = await forkPoint(task.worktree, head, project.base, signal, task.feature);
  return podReport(await gitPodChanges(run, from, head));
}

export async function reviewContextHash(host: ReviewHost, task: Task, prompt: string, step: 'review' | 'security' = 'review') {
    const attachments = await Promise.all(task.attachments.map(async file => digest(await host.store.readAttachment(task.id, file.name))));
    const settings = await host.store.readSettings(), project = await host.store.getProject(task.project);
    const configured = task.trial_arm?.step === 'review' ? task.trial_arm.rule : modelRule(settings, project, 'review', task.size, taskCategory(task).category);
    const runs = await host.store.readRuns(task.id);
    const author = authorRun(runs, 'code') ?? task;
    const catalog = await modelCatalog(host.store, false, true);
    const reviewer = highRiskCodexReview(task, step, author, configured, catalog)
      ?? reviewRule(configured, author, await providerState(host.store, settings), catalog);
    return digest(JSON.stringify([prompt, attachments, task.plan, author.agent, author.model, reviewer]));
}

export async function arbiterScope(host: ReviewHost, task: Task, key: ReviewGate) {
    const entry = task.arbitration?.[key];
    if (!entry || !(entry.phase === 'scoped' || entry.phase === 'final' || entry.phase === 'accepted' && entry.scoped_review_id)) return '';
    let items = entry.rulings.filter(r => r.kind === 'must-fix').map(r => r.text + ' — ' + r.fix);
    const deferred = entry.rulings.filter(r => r.kind !== 'must-fix').map(r => r.text + ' — ' + r.reason);
    if (entry.scoped_review_id && entry.phase !== 'scoped') {
      const scoped = (await host.store.readReviews(task.id)).find(r => r.id === entry.scoped_review_id);
      if (scoped?.result === 'failed') {
        items = scoped.findings.filter(f => f.correction?.kind !== 'accepted').map(f => f.text);
        deferred.push(...scoped.findings.filter(f => f.correction?.kind === 'accepted').map(f => f.text + ' — accepted by the owner as a follow-up'));
      }
    }
    return '\n\nScope for this round (set by the arbiter): block only on a listed must-fix item that is still not fixed, a new defect in lines changed in this round, or a P1 that loses data, breaks a build or breaks Foreman\'s own runs. Everything else goes in notes.\n'
      + items.map(s => '- ' + s).join('\n') + '\nAlready deferred, ruled wrong or Foreman-caused:\n'
      + deferred.map(item => '- ' + item).join('\n');
}

export async function arbitrate(host: ReviewHost, ctx: Context, project: Project, task: Task, key: ReviewGate, cwd: string, review: ReviewRecord) {
    const stamp = await reviewFingerprint(task, project.base, ctx.controller.signal);
    if (!stamp.clean || stamp.commit !== review.commit || stamp.hash !== review.content_hash) return;
    const history = (await host.store.readReviews(task.id)).filter(r => r.gate === key);
    const extra = 'Review rounds:\n' + JSON.stringify(history.map(r => ({ round: r.round, findings: r.classified?.blocking ?? r.findings, notes: r.notes })))
      + '\nNumbered open findings:\n' + review.findings.map((f, i) => (i + 1) + '. ' + f.text).join('\n')
      + '\nCurrent diff:\n';
    const prompt = await promptFor(host.store, project, task, 'arbiter', '', [], undefined, undefined, ctx.controller.signal);
    const diff = await diffBetween(task, project, stamp.fork, ctx.controller.signal, stamp.commit);
    const keep = [...findingPaths(task, project, review), ...(task.files ?? []).flatMap(file => [join(file), join(project.subdir, file)])];
    const fitted = fitPromptDiff(diff, extra.length + prompt.length, keep);
    let answer;
    try { answer = await noteTrimOnStart(host, ctx, 'arbiter', fitted, () => host.agent(ctx, project, 'arbiter', cwd, extra + fitted.text)); }
    catch (error) { if (error instanceof Recheck) return; throw error; }
    const rulings = parseRulings(answer, review);
    const runs = await host.store.readRuns(task.id);
    const receipt = runs.findLast(r => r.step === 'arbiter')!;
    const coder = authorRun(runs, 'code') ?? task;
    const same = [coder, review].find(r => r.agent === receipt.agent && r.model === receipt.model);
    const at = new Date().toISOString();
    const entry: Arbitration = { phase: 'ruled', review_id: review.id, at, agent: receipt.agent, model: receipt.model, distinct: !same, rulings, created: {} };
    task = await host.save(ctx, t => ({ ...t, arbitration: { ...t.arbitration, [key]: entry } }));
    await applyRulings(host, ctx, project, task, key);
}

async function findingTask(host: ReviewHost, ctx: Context, key: ReviewGate, project: string, finding: { id: string; text: string }, title: string, request: string) {
    const task = await host.task(ctx);
    const saved = task.arbitration![key]!.created[finding.id];
    if (saved) return saved;
    const backlink = 'Follow-up from [' + task.id + '](/t/' + task.id + '): ' + finding.text;
    const assigned = Object.values(task.arbitration ?? {}).flatMap(a => Object.values(a.created));
    const existing = (await host.store.listTasks()).find(t => t.project === project && t.feature === task.feature && t.title === title && t.links?.includes(task.id)
      && !assigned.includes(t.id) && t.request.endsWith(backlink));
    const child = existing ?? await host.store.createTask(project, { backlog: true, feature: task.feature, links: [task.id], title,
      request: request + '\n\n' + backlink });
    await host.save(ctx, t => { t.arbitration![key]!.created[finding.id] = child.id; return t; });
    return child.id;
}

export async function applyRulings(host: ReviewHost, ctx: Context, project: Project, task: Task, key: ReviewGate) {
    const entry = task.arbitration![key]!;
    const records = await host.store.readReviews(task.id);
    const review = records.find(r => r.id === entry.review_id)!;
    const events = (await host.store.readEvents(task.id)).filter(e => e.data.review === review.id);
    if (!entry.distinct && !events.some(e => e.type === 'arbiter-model')) {
      const same = entry.agent === review.agent && entry.model === review.model ? 'reviewer' : 'coder';
      await host.event(ctx.id, 'arbiter-model', 'No third model is available, so the arbiter used ' + (entry.model || entry.agent + ' default') + ', the same as the ' + same + '.', { gate: key, review: review.id });
    }
    if (!events.some(e => e.type === 'arbiter')) await host.event(ctx.id, 'arbiter', 'Arbiter rulings for ' + key + ': ' + rulingCounts(entry.rulings) + '.', { gate: key, review: review.id, rulings: entry.rulings });
    let foreman: string | undefined;
    if (entry.rulings.some(r => r.kind === 'foreman')) {
      const root = await realpath(fileURLToPath(new URL('../../', import.meta.url)));
      for (const p of await host.store.listProjects()) if (await realpath(p.repo).catch(() => undefined) === root) { foreman = p.id; break; }
    }
    for (const ruling of entry.rulings) {
      const target = ruling.kind === 'follow-up' ? project.id : ruling.kind === 'foreman' ? foreman : undefined;
      if (target && await isSelfRepo((await host.store.getProject(target)).repo)) {
        await postReviewNotice(host.store, target, task, review.id, ruling);
      } else if (target) await findingTask(host, ctx, key, target, ruling, ruling.title!, ruling.request!);
    }
    await correctFindings(host, task.id, review, entry.rulings.filter(r => r.kind === 'wrong').map(r => r.id), { kind: 'wrong', by: 'arbiter', at: entry.at });
    const fixes = entry.rulings.filter(r => r.kind === 'must-fix').map(r => r.text + ' — ' + r.fix);
    if (!fixes.length) {
      await acceptRuling(host, ctx, project, task, key, review, 'The arbiter found nothing that must be fixed now: ' + rulingCounts(entry.rulings) + '.');
      return;
    }
    await host.save(ctx, t => {
      t.arbitration![key]!.phase = 'scoped';
      t.worker!.pending_fix = { kind: 'review', gate: key, extra: scopedFix(fixes), weak_before: t.test_weakening?.map(f => f.key) };
      return t;
    });
}

async function correctFindings(host: ReviewHost, task: string, review: ReviewRecord, ids: string[], correction: NonNullable<ReviewRecord['findings'][number]['correction']>) {
    if (!ids.length) return;
    const selected = review.findings.filter(f => ids.includes(f.id));
    for (const record of new Set([review.id, review.reused_from].filter((id): id is string => !!id))) {
      await host.store.updateReview(task, record, r => {
        for (const f of r.findings) if (selected.some(s => s.id === f.id || s.same_as === f.id) && !(correction.by === 'arbiter' && f.correction?.by === 'owner')) f.correction = correction;
      });
    }
}

export async function acceptRuling(host: ReviewHost, ctx: Context, project: Project, task: Task, key: ReviewGate, review: ReviewRecord, detail: string) {
    const entry = task.arbitration![key]!;
    const accepted: Arbitration = { ...entry, phase: 'accepted', ...(entry.phase === 'scoped' ? { scoped_review_id: review.id } : {}) };
    const current = await host.task(ctx);
    const next = { ...current, arbitration: { ...current.arbitration, [key]: accepted } };
    let hash = review.context_hash;
    if (entry.phase === 'decision') {
      const stamp = await reviewFingerprint(current, project.base, ctx.controller.signal);
      const files = await changedFilesFrom(current, stamp.fork, project.subdir, ctx.controller.signal);
      // Ignore only the selected button when checking whether the owner saw the current review.
      const note = (await host.store.readEvents(task.id)).findLast(e => e.type === 'decided')?.data.note;
      const suffix = "\n\nOwner's decision: " + note;
      if (typeof note === 'string' && current.request.endsWith(suffix) && (current.owner_notes === note || current.owner_notes.endsWith('\n\n' + note))) {
        const before = { ...current, request: current.request.slice(0, -suffix.length),
          owner_notes: current.owner_notes === note ? '' : current.owner_notes.slice(0, -note.length - 2),
          arbitration: { ...current.arbitration, [key]: { ...entry, phase: 'scoped' as const } } };
        if ((await reviewMaterial(host, ctx, project, before, key, files, stamp.fork)).hash === review.context_hash)
          hash = (await reviewMaterial(host, ctx, project, next, key, files, stamp.fork)).hash;
      }
    }
    return host.save(ctx, t => {
      Object.assign(t.arbitration![key]!, { phase: accepted.phase, scoped_review_id: accepted.scoped_review_id });
      Object.assign(t.gates!.find(g => g.key === key)!, { status: 'passed', detail, commit: review.commit, content_hash: review.content_hash, context_hash: hash });
      if (t.review_explanations?.[key]) t.review_explanations[key] = null;
      return t;
    });
}

export async function resumeArbitrationChoice(host: ReviewHost, ctx: Context, project: Project, task: Task, key: ReviewGate, choice: number) {
    const entry = task.arbitration![key]!;
    const scoped = (await host.store.readReviews(task.id)).find(r => r.id === entry.scoped_review_id)!;
    if (choice === 1) {
      const ids = [];
      for (const finding of scoped.findings) ids.push(await findingTask(host, ctx, key, task.project, finding, finding.text, finding.text));
      await correctFindings(host, task.id, scoped, scoped.findings.map(f => f.id), { kind: 'accepted', by: 'owner', at: new Date().toISOString() });
      return acceptRuling(host, ctx, project, task, key, scoped, 'You accepted this with ' + ids.length + ' findings moved to follow-up tasks: ' + ids.join(', ') + '.');
    }
    return host.save(ctx, t => {
      t.arbitration![key]!.phase = 'final';
      if (choice === 0) t.worker!.pending_fix = { kind: 'review', gate: key, extra: scopedFix(scoped.findings.map(f => f.text)), weak_before: t.test_weakening?.map(f => f.key) };
      return t;
    });
}

export async function reviewMaterial(host: ReviewHost, ctx: Context, project: Project, task: Task, step: 'review' | 'security', files: string[], fork: string) {
    // Reviewers must not fight each other: a change made to resolve the other reviewer's finding is in scope.
    const other = step === 'review' ? 'Security review' : 'Adversarial review';
    const asked = [...new Set((await host.store.readEvents(ctx.id)).filter(e => e.text.startsWith(`${other} failed`)).map(e => e.text))].slice(-2);
    const scope = asked.length ? `\n\nThe coder was told to fix these findings from the ${other.toLowerCase()}. Changes that resolve them are in scope; do not report them as unrequested, and do not ask for them to be undone:\n${asked.map(text => `- ${text}`).join('\n')}` : '';
    const pairs = generatedPairs(project, await inspectPreparation(project, task.worktree!));
    const generated = generatedReviewNote(pairs, files);
    const pods = await taskPodReport(task, project, ctx.controller.signal).catch(() => '');
    const podReview = pods && '\n\nKeep unexplained pod moves visible for the owner. A missing explanation alone does not make a generated lockfile change out of scope.';
    const evidence = step === 'review' ? reviewUpdates(task) : '';
    const arbitrationScope = await arbiterScope(host, task, step);
    const risks = step === 'review' ? task.test_weakening : undefined;
    const scan = risks ? assertionReviewInstructions(risks, task.review_scope?.review?.waived) : '';
    const lightweight = step === 'review' && task.review_risk?.level === 'low'
      ? '\nThis is the only automatic review pass. Flag blocking defects explicitly and put other findings in notes.\n' : '';
    const extra = lightweight + scope + arbitrationScope + evidence + generated + pods + podReview + scan + '\n' + (task.managed_write ?? '');
    const prompt = await promptFor(host.store, project, { ...task, base: fork }, step, extra, await host.troubleshootDirectories(project));
    const context = await reviewContextHash(host, task, prompt, step);
    // A review's own confirmation changes the outcome, without changing the evidence it reviewed.
    const scanInput = risks?.map(f => f.coverageRestored ? { ...f, coverageRestored: undefined, blocking: true } : f);
    const hash = step === 'review' ? digest(JSON.stringify([context, scanInput, task.test_updates])) : context;
    const scopeChoice = task.review_scope?.[step];
    // Old task-wide choices have no recorded gate. Recheck any verdict made under those choices.
    const legacyScope = 'review_waived' in task || 'review_block_only' in task;
    return { extra, size: prompt.length, generated_paths: generatedInScope(pairs, files), hash: scopeChoice || legacyScope ? digest(JSON.stringify([hash, scopeChoice ?? null])) : hash };
}
function reviewFormatFault(review: any, gate: 'report' | ReviewGate, previous?: ReviewRecord): string | undefined {
  if (review?.owner_checks !== undefined && (!Array.isArray(review.owner_checks) || !review.owner_checks.every((text: unknown) => typeof text === 'string' && text.trim())))
    return 'Each owner check must say what the owner should check.';
  if (review?.plan_wrong) {
    const { reason, corrected_plan } = review.plan_wrong;
    if (![reason, corrected_plan].every(item => typeof item === 'string' && item.trim()))
      return 'The reviewer did not explain the plan problem and its correction.';
    return;
  }
  if (gate === 'report') {
    const notes = review?.notes ?? [];
    if (!Array.isArray(review?.blocking) || !review.blocking.every((item: unknown) => typeof item === 'string') || !Array.isArray(notes) || !notes.every((item: unknown) => typeof item === 'string'))
      return 'The reviewer did not return the required review JSON.';
  } else {
    try { normalizeReview(review); }
    catch (error) { if (error instanceof Error) return error.message; throw error; }
  }
  if (Array.isArray(review.resolved) && Array.isArray(review.withdrawn) && review.resolved.some((n: number) =>
    Number.isInteger(n) && n >= 1 && n <= (previous?.findings.length ?? 0) && review.withdrawn.includes(n)))
    return 'A previous finding cannot be both resolved and withdrawn.';
}

const verdictNotePrefix = 'Tony, no reviewer verdict was available for ';
const missingRequirementVerdict = (text: string) =>
  /^Requirement #\d+ \(.*\) needs a reviewer verdict with evidence\.$/s.test(text);

export async function reviewRequirements(items: NonNullable<Task['requirements']>, initial: unknown,
  options: Parameters<typeof checkRequirements>[2], ask: (text: string, sameReviewer: boolean) => Promise<unknown>) {
  let answers = Array.isArray(initial) ? initial : [];
  let checks = checkRequirements(items, answers, options);
  for (const sameReviewer of [true, false]) {
    if (!checks.missing.length) break;
    const ids = new Set(checks.missing.map(item => item.id));
    const reply = await ask('\n\nReview only these requirements:\n' + checks.missing.map(item => item.label).join('\n')
      + '\nReturn only {"requirements":[{"id":1,"kind":"visual|behaviour|other","verdict":"met|not met|cannot tell|context|other task","evidence":"one line with evidence","test":"covering test name","task":"owner task ID for other task verdicts"}]} using the listed IDs.', sameReviewer);
    answers = answers.filter(answer => !ids.has(answer?.id))
      .concat(Array.isArray(reply) ? reply.filter(answer => ids.has(answer?.id)) : []);
    checks = checkRequirements(items, answers, options);
  }
  return { ...checks, notes: checks.missing.map(item =>
    verdictNotePrefix + item.label + '. Check that the change meets this requirement and that a test covers it if it changes behaviour.') };
}

export async function runReview(host: ReviewHost, ctx: Context, project: Project, task: Task, cwd: string, gate: 'report' | 'review' | 'security', round: number): Promise<ReviewRecord | undefined> {
    const step = gate === 'security' ? 'security' : 'review';
    if (gate === 'review') ctx.skipPictures = false;
    const materialFor = async (current: Task, fork: string) => {
      if (gate !== 'report') return reviewMaterial(host, ctx, project, current, step, await changedFilesFrom(current, fork, project.subdir, ctx.controller.signal), fork);
      const prompt = await promptFor(host.store, project, { ...current, base: fork }, step);
      return { extra: '', size: prompt.length, generated_paths: [], hash: await reviewContextHash(host, current, prompt) };
    };
    await host.saveRemainingChanges(ctx, task);
    const signal = ctx.controller.signal;
    const stamp = await reviewFingerprint(task, project.base, signal);
    if (gate !== 'report') await checkAbsorbedWork(task, stamp, stamp.commit, signal, await projectTaskBranches(host.store, project.id, task.id));
    if (!stamp.clean) throw new Error('The worktree changed before review.');
    if (gate === 'review' && task.test_updates?.length) {
      const active = await currentTestUpdates(task, project, stamp.fork, stamp.commit, signal);
      const stale = task.test_updates.filter(update => !active.includes(update));
      if (stale.length) task = await host.save(ctx, current => {
        const remaining = current.test_updates?.filter(update => !stale.some(old =>
          old.key === update.key && old.file === update.file && old.test === update.test));
        current.test_updates = remaining?.length ? remaining : undefined;
        return current;
      });
    }
    const material = await materialFor(task, stamp.fork);
    const contentHash = gate === 'report' ? digest(JSON.stringify([stamp.hash, task.decision])) : stamp.hash;
    const identity = { commit: stamp.commit, content_hash: contentHash, context_hash: material.hash };
    const records = await host.store.readReviews(task.id);
    const history = records.filter(r => r.gate === gate && !r.reused_from);
    const previous = history.at(-1);
    const fixReview = gate === 'review' && previous?.result === 'failed';
    const match = history.findLast(r => (gate !== 'review' || r === previous)
      && r.content_hash === identity.content_hash && r.context_hash === material.hash);
    const wrong = (match ?? previous)?.findings.filter(f => f.correction?.kind === 'wrong' && f.correction.by === 'owner') ?? [];
    const prior = previous && previous.commit !== stamp.commit ? previous : undefined;
    const changes = prior && gate !== 'report' ? await reviewRoundChanges(task, project, prior.commit, stamp.commit, stamp.fork, signal) : undefined;
    const explanation = gate === 'report' ? undefined : task.review_explanations?.[gate];
    const reused = !explanation && match && !wrong.length && !match.findings.some(f => missingTestVerdict(f.text) || missingRequirementVerdict(f.text)) ? match : undefined;
    let receipt: RunReceipt | ReviewRecord | undefined = reused;
    let review;
    let verdictNotes = reused?.notes.filter(note => note.startsWith(verdictNotePrefix)) ?? [];
    let reviewerContext = () => ({ text: '', summarised: 0, total: 0 });
    let notedTrim = false;
    const ask = async () => {
      const fitted = reviewerContext();
      const run = () => host.agent(ctx, project, step, cwd, fitted.text);
      let result = await (notedTrim ? run() : noteTrimOnStart(host, ctx, step, fitted, run, () => { notedTrim = true; }));
      if (result === pictureUnavailable && !ctx.skipPictures) {
        ctx.skipPictures = true;
        result = await run();
      }
      if (result !== pictureUnavailable) return result;
      // Even after an attachment failure we still need a verdict on the code.
      result = await host.agent(ctx, project, step, cwd, fitted.text + '\nReview code only. The owner will check the pictures on Changes. Return blocking and notes for the code.');
      if (result === pictureUnavailable) throw new Error('The reviewer gave no verdict on the code. Choose Try again to request a code review.');
      return result;
    };
    const open = previous?.classified?.blocking ?? normalizeReview({ blocking: previous?.findings.map(f => f.text) ?? [], notes: [] }).blocking;
    const scanId = /^W-[0-9a-f]{6} /;
    const currentRisks = gate === 'review' ? task.test_weakening ?? [] : [];
    let reviewedRisks = currentRisks;
    const legacy = (text: string) => missingTestReason(text) || missingTestVerdict(text) || missingRequirementVerdict(text);
    const onTestFile = (f: ReviewFinding) => {
      if (gate !== 'review') return false;
      const file = f.file?.replace(/:\d+(?:[-–:]\d+)?$/, '') ?? '';
      return testFile.test(file) || fixtureFile.test(file);
    };
    if (reused?.result === 'plan-problem') review = { plan_wrong: { reason: reused.findings[0].text, corrected_plan: reused.notes[0] } };
    else if (reused?.classified) review = { blocking: reused.classified.blocking.map(f => ({ ...f, previous: undefined })), notes: reused.classified.notes };
    else if (reused) review = { blocking: reused.findings.map(f => f.text), notes: reused.notes };
    else {
      let guidance = explanationGuidance(explanation);
      let roundDiff = '';
      if (wrong.length) guidance += '\nThe owner marked these findings wrong. Cite the exact lines that establish a finding before repeating it:\n' + wrong.map(f => f.text).join('\n');
      if (previous && previous.result !== 'plan-problem' && (gate !== 'review' || fixReview)) {
        guidance += '\nPrevious blocking findings at ' + previous.commit + ':\n' + previous.findings.map((f, i) => legacy(f.text) || scanId.test(f.text) || (fixReview && f.correction) ? '' : (i + 1) + '. ' + (previous.classified?.blocking[i] ? formatFindings([previous.classified.blocking[i]]) : f.text)).filter(Boolean).join('\n') +
          (fixReview ? '\n' + fixReviewInstructions + '\n' : '\nCheck each previous finding against the scope for this round, say which remain open, and look for problems introduced by the fix. Do not restart the review from scratch. Optionally return resolved and withdrawn arrays of previous finding numbers (1-based).\n');
        if (changes) {
          // The round guidance is one line, optionally followed by a patch.
          const end = changes.guidance.indexOf('\n') + 1;
          guidance += end ? changes.guidance.slice(0, end) : changes.guidance;
          roundDiff = end ? changes.guidance.slice(end) : '';
        } else {
          guidance += 'What changed since then:\n';
          if (prior) roundDiff = await diffBetween(task, project, prior.commit, signal, stamp.commit);
          else guidance += 'No lines changed.';
        }
      }
      const heading = gate === 'report' ? '' : 'Diff against the base commit:\n';
      const whole = heading ? await diffBetween(task, project, stamp.fork, signal, stamp.commit) : '';
      const fixed = material.size + heading.length + guidance.length;
      const keep = [...findingPaths(task, project, previous), ...(task.files ?? []).flatMap(file => [join(file), join(project.subdir, file)])];
      const rounds = fixRounds(task);
      reviewerContext = () => {
        const fitted = fitReviewPrompt({ fixed: fixed + (ctx.reask?.text.length ?? 0), whole, round: roundDiff, keep, rounds });
        return { ...fitted, text: heading + fitted.whole + material.extra + guidance + fitted.round };
      };
      try {
        review = await ask();
        receipt = (await host.store.readRuns(task.id)).findLast(run => run.step === step);
        const fault = reviewFormatFault(review, gate, previous);
        if (fault) {
          if (task.review_risk?.level === 'low' && gate === 'review') throw new Error('The lightweight reviewer returned an invalid result. Choose Try again to review it.');
          await host.event(ctx.id, 'result-reasked', `The reviewer's result had a format fault: ${fault} Asked the same reviewer once more to fix only the result.`, { gate, fault });
          const text = `\n\nForeman rejected the review result: ${fault}\nRejected JSON:\n${JSON.stringify(review)}\nKeep the code as is; fix only the result. Return the same JSON with only that fixed.`;
          ctx.reask = { session: receipt?.session_id ?? '', text };
          try { review = await ask(); }
          finally { delete ctx.reask; }
          receipt = (await host.store.readRuns(task.id)).findLast(run => run.step === step);
          const repeat = reviewFormatFault(review, gate, previous);
          if (repeat) throw new Error(`The reviewer's result was in the wrong format twice (${repeat.replace(/\.$/, '')}). This was a result-format fault only; the code and tests are intact. Choose Try again to ask the reviewer again.`);
        }
      }
      catch (error) { if (error instanceof Recheck && gate !== 'report') return; throw error; }
    }
    if (!receipt) throw new Error('Missing reviewer run receipt.');
    const record: ReviewRecord = { ...identity, id: randomUUID(), step, gate, round, at: new Date().toISOString(),
      agent: receipt.agent, model: receipt.model, independence: receipt.independence, effort: 'effort' in receipt ? receipt.effort : receipt.effort_reported ?? receipt.effort_requested ?? '',
      result: 'passed', findings: [], notes: [] };
    if ('independence_reason' in receipt) record.independence_reason = receipt.independence_reason;
    if (gate === 'review' && project.standing_spec && !review?.plan_wrong)
      record.spec_confirmation = reused ? reused.spec_confirmation : confirmSpec(task, review, ctx.specSnapshot);
    if (review?.owner_checks !== undefined && (!Array.isArray(review.owner_checks) || !review.owner_checks.every((text: unknown) => typeof text === 'string' && text.trim())))
      throw new Error('Each owner check must say what the owner should check.');
    let ownerChecks = new Set<string>((review?.owner_checks ?? []).map((text: string) => text.trim()));
    if (review?.plan_wrong) {
      const problem = review.plan_wrong;
      if (![problem.reason, problem.corrected_plan].every(item => typeof item === 'string' && item.trim())) throw new Error('The reviewer did not explain the plan problem and its correction.');
      review = fixReview && !reused
        ? { blocking: [], notes: [problem.reason + ' Suggested plan change: ' + problem.corrected_plan] }
        : { blocking: [problem.reason], notes: [problem.corrected_plan], plan_wrong: problem };
    }
    if (gate === 'report') review = { ...review, notes: review?.notes ?? [] };
    if (gate !== 'report' && !review?.plan_wrong) {
      const raw = normalizeReview(review);
      if (gate === 'review') {
        if (!reused) reviewedRisks = await confirmAssertionCoverage(currentRisks, raw.notes.map(note => note.text), task.worktree!, task.review_scope?.review?.waived);
        raw.notes = raw.notes.filter(note => !coverageNote.test(note.text));
      }
      raw.blocking = raw.blocking.filter(f => !ownerChecks.has(f.text) && !legacy(f.text) && !scanId.test(f.text)
        && !legacy(open[(f.previous ?? 0) - 1]?.text ?? '') && !scanId.test(open[(f.previous ?? 0) - 1]?.text ?? ''));
      const remarks = raw.blocking.filter(f => onTestFile(f) && !currentRisks.some(r => blocks(r) && f.text.includes(r.key)));
      for (const note of [...raw.notes, ...remarks]) {
        if (onTestFile(note) && !note.text.startsWith('About a test file:')) note.text = 'About a test file: ' + note.text + ' (' + note.file + ')';
      }
      raw.notes.push(...remarks);
      raw.blocking = raw.blocking.filter(f => !onTestFile(f));
      const worktreeRoots = previous ? [task.worktree!, await realpath(task.worktree!)] : [];
      const scope = task.review_scope?.[gate];
      const arbitration = task.arbitration?.[gate];
      const waived = [...(scope?.waived ?? [])];
      if (fixReview && !reused) previous.findings.forEach((f, i) => {
        if ((f.correction || missingTestVerdict(f.text)) && open[i]) waived.push(open[i].id);
      });
      if (arbitration && ['scoped', 'final', 'accepted'].includes(arbitration.phase)) {
        const ruled = records.find(r => r.id === arbitration.review_id);
        const deferred = new Set(arbitration.rulings.filter(r => r.kind !== 'must-fix').map(r => r.id));
        const scoped = records.find(r => r.id === arbitration.scoped_review_id);
        for (const record of [ruled, scoped]) record?.findings.forEach((f, i) => {
          if (deferred.has(f.id) || f.correction?.kind === 'accepted') {
            waived.push(record.classified?.blocking[i]?.id ?? normalizeReview({ blocking: [f.text], notes: [] }).blocking[0].id);
          }
        });
      }
      const lines = changes?.lines ?? new Map();
      const canBlockOnNote = (f: ReviewFinding) => !waived.includes(f.id)
        && (!scope?.block_only || f.priority === scope.block_only) && describedDefect(f);
      const classified = classify(raw.blocking, open, lines, (gate === 'review' && !fixReview) || !previous || previous.result === 'plan-problem' || !!(fixReview && reused), waived, scope?.block_only, worktreeRoots, fixReview);
      if (fixReview && !reused) {
        const closed = [...(Array.isArray(review.resolved) ? review.resolved : []), ...(Array.isArray(review.withdrawn) ? review.withdrawn : [])];
        const stillOpen = open.flatMap((finding, i) =>
          previous?.findings[i]?.correction || /^Requirement #\d+ \(/.test(finding.text) || legacy(finding.text) || scanId.test(finding.text) || (onTestFile(finding) && !describedDefect(finding)) || closed.includes(i + 1)
            || classified.blocking.some(f => f.id === finding.id) ? [] : [{ ...finding, previous: i + 1 }]);
        const remaining = classify(stillOpen, open, lines, false, waived, scope?.block_only, worktreeRoots, true);
        classified.blocking.push(...remaining.blocking, ...remaining.notes.filter(canBlockOnNote));
      }
      classified.notes.push(...raw.notes);
      const nonBlockingReason = ' (reviewer: not blocking,';
      if (fixReview && !reused) {
        for (const note of previous.classified?.notes ?? []) {
          if (note.text.startsWith(verdictNotePrefix) || note.text.startsWith('Test updated: ') || scanId.test(note.text) || !describedDefect(note)) continue;
          const originalText = note.text.split(nonBlockingReason, 1)[0];
          const matches = (f: ReviewFinding) => f.id === note.id || f.text.split(nonBlockingReason, 1)[0] === originalText;
          if (classified.blocking.some(matches)) continue;
          if (originalText !== note.text) classified.notes = classified.notes.filter(f => !matches(f));
          if (!classified.notes.some(matches)) classified.notes.push({ ...note });
        }
      }
      const candidates = classified.notes.filter(f => !f.text.startsWith(verdictNotePrefix) && canBlockOnNote(f) && !f.text.includes(nonBlockingReason));
      if (gate === 'review') {
        const notes = (task.test_updates ?? []).map(u => 'Test updated: ' + u.test + ' in ' + u.file + ' — ' + (u.reason.trim() || 'no reason given'));
        const reverted = currentRisks.filter(f => f.excused?.startsWith(revertExcuse));
        if (reverted.length) {
          const sha = reverted[0].excused!.slice(revertExcuse.length, -1);
          notes.push(reverted.length + ' test changes were added by the reverted change ' + sha + ' and removed with it: ' + reverted.map(f => f.key).join(', '));
        }
        if (ctx.skipPictures) notes.push(pictureNote);
        for (const f of reviewedRisks) {
          if (reverted.includes(f)) continue;
          const item = reviewFinding(f);
          if (blocks(f) && !waivedRisk(f, scope?.waived)) classified.blocking.push(item);
          else notes.push(f.coverageRestored || f.excused ? item.text + ' — ' + (f.coverageRestored ?? f.excused) : item.text);
        }
        classified.notes.push(...normalizeReview({ blocking: [], notes: notes.filter(text => !classified.notes.some(n => n.text === text)) }).notes);
      }
      if (!reused && candidates.length && task.review_risk?.level !== 'low') {
        const items = candidates.map((f, i) => (i + 1) + '. ' + formatFindings([f])).join('\n');
        const text = '\n\nYou described these as notes:\n' + items + '\nFor each, is it blocking? Answer blocking or not blocking with one reason.'
          + ' Return {"verdicts":[{"n":1,"verdict":"blocking|not blocking","reason":"…"}]}. Keep the code as is.';
        ctx.reask = { session: 'session_id' in receipt ? receipt.session_id : '', text };
        let answer;
        try { answer = await ask(); }
        catch (error) {
          if (error instanceof Recheck) return;
          if (!(error instanceof Error && error.message === 'The agent finished without the structured answer Foreman asked for.')) throw error;
        } finally { delete ctx.reask; }
        for (const [i, note] of candidates.entries()) {
          const matches = Array.isArray(answer?.verdicts) ? answer.verdicts.filter((v: { n?: number } | null) => v?.n === i + 1) : [];
          const verdict = matches.length === 1 ? matches[0] : undefined;
          if (verdict?.verdict === 'not blocking' && typeof verdict.reason === 'string' && verdict.reason.trim()) {
            note.text += nonBlockingReason + ' ' + verdict.reason.trim() + ')';
          } else classified.blocking.push(note);
        }
        classified.notes = classified.notes.filter(f => !classified.blocking.includes(f));
        const promoted = candidates.filter(f => classified.blocking.includes(f)).length;
        await host.event(ctx.id, 'review-severity-asked', 'Asked the reviewer about ' + candidates.length + ' notes. '
          + promoted + ' were marked blocking.', { gate, asked: candidates.length, blocking: promoted });
      } else if (reused?.classified) {
        // Classification can demote a previously confirmed blocker again, for example a preexisting P1.
        const confirmed = candidates.filter(f => reused.classified!.blocking.some(b => b.file === f.file && b.text === f.text && !waived.includes(b.id)));
        classified.blocking.push(...confirmed);
        classified.notes = classified.notes.filter(f => !confirmed.includes(f));
      }
      if (gate === 'review' && task.requirements?.length && !reused) {
        const checks = await reviewRequirements(task.requirements, review.requirements, {
          task, project, tasks: await host.store.listTasks(task.project), findings: classified.blocking,
        }, async (text, sameReviewer) => {
          if (!('session_id' in receipt) || (sameReviewer && !receipt.session_id)) return;
          ctx.reask = {
            session: sameReviewer ? receipt.session_id : '', text,
            reviewer: sameReviewer ? { agent: receipt.agent, model: receipt.model, independence: receipt.independence }
              : reviewRule({ agent: receipt.agent, model: receipt.model }, receipt.agent),
          };
          try {
            return (await host.agent(ctx, project, step, cwd, reviewerContext().text))?.requirements;
          } finally { delete ctx.reask; }
        }).catch(error => {
          if (error instanceof Recheck) return undefined;
          throw error;
        });
        if (!checks) return;
        verdictNotes = checks.notes;
        const findings = normalizeReview({ blocking: checks.blocking, notes: [] }).blocking;
        const scoped = classify(findings, open, lines, true, waived, scope?.block_only);
        classified.blocking.push(...scoped.blocking);
        classified.notes.push(...scoped.notes);
        if (checks.visual.length) ownerChecks = new Set(['Check on screen — ' + checks.visual.join(' / '), ...ownerChecks]);
      }
      record.classified = classified;
      review = { ...review, blocking: classified.blocking.map(f => f.text), notes: classified.notes.map(f => f.text) };
    } else if (!Array.isArray(review?.blocking) || !review.blocking.every((item: unknown) => typeof item === 'string') || !Array.isArray(review.notes) || !review.notes.every((item: unknown) => typeof item === 'string')) {
      throw new Error('The reviewer did not return the required review JSON.');
    }
    const after = await reviewFingerprint(task, project.base, signal);
    const latest = await host.task(ctx);
    if (!after.clean || after.commit !== stamp.commit || after.hash !== stamp.hash ||
        (await materialFor(latest, after.fork)).hash !== material.hash) return;
    if (gate === 'review' && !review.plan_wrong && task.requirements?.length) record.requirements = reused?.requirements ?? task.requirements;
    if (reviewedRisks !== currentRisks || record.requirements) await host.save(ctx, current => {
      if (record.requirements) current.requirements?.forEach((item, i) => {
        if (record.requirements?.[i]?.text === item.text) item.review = record.requirements[i].review;
      });
      // An empty list where there was none would change the review's fingerprint and run it again.
      return reviewedRisks === currentRisks ? current : { ...current, test_weakening: reviewedRisks };
    });
    record.result = review.plan_wrong ? 'plan-problem' : review.blocking.length ? 'failed' : 'passed';
    const ownerSteps: string[] = reused ? reused.notes.filter(note => note.startsWith('Needs a device check: '))
      : [...ownerChecks].map(text => 'Needs a device check: ' + text);
    record.notes = [...new Set<string>([...review.notes, ...verdictNotes, ...ownerSteps])];
    if (ownerSteps.length) await host.save(ctx, current => {
      current.check_steps = ownerCheckSteps([...ownerSteps, ...(current.check_steps ?? [])]);
      if (current.worker!.result) current.worker!.result.check_steps = current.check_steps;
      return current;
    });
    if (material.generated_paths.length) record.generated_paths = material.generated_paths;
    record.findings = review.blocking.map((text: string, i: number) => {
      const original = reused?.findings.find(f => f.text === text);
      return { id: record.id + '-' + i, text, ...(original ? { same_as: original.id } : {}) };
    });
    if (reused) record.reused_from = reused.id;
    if (previous && !reused && (prior || fixReview || explanation)) record.previous_id = previous.id;
    for (const key of ['resolved', 'withdrawn'] as const) {
      if (review[key] === undefined) continue;
      // A reviewer's slip in numbering earlier findings must not stop the task: keep the numbers that exist, once each.
      record[key] = [...new Set<number>((Array.isArray(review[key]) ? review[key] : []).filter((n: number) => Number.isInteger(n) && n >= 1 && n <= (previous?.findings.length ?? 0)))];
    }
    if (record.resolved?.some(n => record.withdrawn?.includes(n))) throw new Error('A previous finding cannot be both resolved and withdrawn.');
    await host.store.appendReview(task.id, record);
    if (reused) await host.event(ctx.id, 'review-reused', `Reused the ${gate} from commit ${reused.commit} for identical content and instructions.`, { gate, reused_from: reused.id, commit: reused.commit });
    return record;
}
