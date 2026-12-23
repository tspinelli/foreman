import { InvalidPlanningAnswer, planningRetry, specPlanningRetry } from './plan-answer.ts';
import { InvalidSpec, planSpec } from '../core/standing-spec.ts';
import { NodeRuntimeRemoved } from '../core/node-runtime.ts';
import { mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { ForemanError, type ForemanStore, type Project } from '../core/index.ts';
import { batchPlan, InvalidResearchReport, object } from '../core/validation.ts';
import { withLock } from '../core/files.ts';
import { modelCatalog } from '../core/models.ts';
import type { Agent, ModelRule, ResearchPart, ResearchReport, ResearchTeam, RunReceipt, Task } from '../core/types.ts';
import { deepReviewRule, modelRule } from './config.ts';
import { latestTaskBase } from './check-base.ts';
import { git, workdir } from './git.ts';
import type { Context } from './index.ts';
import { overloaded, readMachine } from './machine.ts';
import { providerLevels } from './provider-levels.ts';
import { routingState } from './providers.ts';
import { SECOND_OPINION_QUESTION, researchWithRetry, storeResearchReport } from './second-opinion.ts';
import { agentAttemptBudget } from './agent-network.ts';
import { BudgetStop, checkpointTime } from './task-budget.ts';
import { taskCategory } from '../core/task-kinds.ts';

const cap = 3;
const reserve = 0.25;
const minimumShare = 0.15;
const usage = (receipt: RunReceipt) => receipt.tokens.input + receipt.tokens.output;

export function teamReason(project: Pick<Project, 'research_team'>, task: Pick<Task, 'team_choice' | 'deep_review' | 'request' | 'also_read'>) {
  if (task.team_choice === 'one') return 'You chose One agent.';
  if (task.team_choice === 'team') return;
  if (project.research_team === false) return 'Research teams are off for this project.';
  const questions = new Set((task.request.match(/[^?\n]+\?(?=\s|$)/g) ?? []).map(question => question.trim().toLowerCase())).size;
  if (!task.deep_review && questions < 3 && !task.also_read?.length) return 'This question did not need a team.';
}

const shortText = (value: unknown, limit: number) => typeof value === 'string' ? value.trim().slice(0, limit) : '';

export function researchParts(value: unknown): ResearchPart[] {
  const parts: ResearchPart[] = [];
  if (!object(value) || !Array.isArray(value.parts)) return parts;
  const overlaps = (a: string, b: string) => a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
  for (const part of value.parts.slice(0, 12)) {
    if (!object(part)) continue;
    const question = shortText(part.question, 300), reason = shortText(part.reason, 300);
    const areas: string[] = Array.isArray(part.areas) ? [...new Set<string>(part.areas.slice(0, 8)
      .map((area: unknown) => shortText(area, 200).replace(/^\.\//, '').replace(/\/+$/, ''))
      .filter((area: string) => area && area !== '.' && area !== '*' && !area.startsWith('/') && !area.split('/').includes('..')))] : [];
    if (question && reason && areas.length && !parts.some(other => other.question === question)
      && areas.some(area => !parts.some(other => other.areas.some(existing => overlaps(area, existing))))) {
      parts.push({ question, areas, reason, state: 'starting' });
    }
    if (parts.length === cap) break;
  }
  return parts;
}

export function teamShares(parts: number, free: number, tokenLimit: number, tokensLeft: number, timeLeft: number, timeLimit: number) {
  const tokens = Math.floor(tokensLeft - reserve * tokenLimit);
  const time = Math.floor(timeLeft - reserve * timeLimit);
  const size = Math.min(parts, cap, free, Math.floor(tokens / (minimumShare * tokenLimit)));
  return size >= 2 && time >= size ? { size, tokens: Math.floor(tokens / size), ms: Math.floor(time / size) } : undefined;
}

export function needsSecondOpinion(task: Pick<Task, 'deep_review' | 'second_opinion' | 'team_choice'>, report: Pick<ResearchReport, 'confidence' | 'findings'>, project: Pick<Project, 'research_team'> = {}) {
  if (task.team_choice === 'one' || task.team_choice !== 'team' && project.research_team === false) return false;
  return Boolean(task.deep_review && !task.second_opinion && (report.confidence?.level === 'Low' || report.findings.some(finding => finding.severity === 'P1')));
}

function teamRuns(store: ForemanStore, id: string, team: ResearchTeam) {
  return store.readRuns(id).then(runs => runs.filter(run =>
    run.run > team.after_run && (run.step === 'research' || run.chat_step === 'research')));
}

function teamTotals(team: ResearchTeam, runs: RunReceipt[]) {
  return {
    tokens_total: runs.reduce((sum, run) => sum + usage(run), 0),
    agent_ms: runs.reduce((sum, run) => {
      const started = run.first_process_started ?? run.process_started;
      return sum + (run.ended && started ? Math.max(0, Date.parse(run.ended) - Date.parse(started)) : 0);
    }, 0),
    elapsed_ms: Math.max(team.elapsed_ms, Date.now() - team.started),
  };
}

class NoFreeSlot extends Error {}
class OpinionDisabled extends Error {}

export interface TeamTurn {
  rule: ModelRule; tokens: number; ms: number; split?: boolean; opinion?: boolean;
  claimed?: (receipt: RunReceipt) => Promise<void>; started?: () => Promise<void>;
}

export function withdrawTeamTurn(ctx: Context, why = 'there was no free slot'): never {
  const error = new NoFreeSlot(why);
  ctx.controller.abort(error);
  throw error;
}

export function teamAttemptBudget(ctx: Context, task: Task, receipt: RunReceipt) {
  const part = ctx.teamTurn!, parent = ctx.parallelParent!;
  const budget = agentAttemptBudget(ctx, task, receipt);
  return {
    run: budget.run,
    onRunning() {
      const stop = budget.onRunning();
      const ms = part.opinion ? task.budget.minutes * 60_000 - checkpointTime(parent) : part.ms;
      const timer = setTimeout(() => ctx.controller.abort(new BudgetStop('This part ran out of its time share.')), ms);
      return () => { clearTimeout(timer); stop(); };
    },
    updateTokens() {
      const tokens = Math.max(0, receipt.tokens.input - receipt.tokens.cached + receipt.tokens.output);
      parent.tokens += tokens - ctx.tokens;
      ctx.tokens = tokens;
      if (tokens >= part.tokens || parent.tokens >= task.budget.tokens)
        ctx.controller.abort(new BudgetStop('This part ran out of its token share.'));
    },
  };
}

/** The receipt is visible before another turn can choose its number. */
export function claimRun(store: Pick<ForemanStore, 'root' | 'readRuns' | 'writeChatRun'>, id: string, receipt: RunReceipt, prompt: string) {
  return withLock(join(store.root, id, 'run-number'), async () => {
    receipt.run = ((await store.readRuns(id)).at(-1)?.run ?? 0) + 1;
    return store.writeChatRun('task', id, receipt, prompt);
  });
}

export function reportRuns(task: Task, runs: RunReceipt[]) {
  if (!task.team) return runs;
  const optional = new Set([task.team.split_run, ...task.team.parts.map(part => part.run)]);
  return runs.filter(run => !optional.has(run.run));
}

type Host = {
  store: ForemanStore;
  save: (ctx: Context, change: (task: Task) => Task) => Promise<Task>;
  agent: (ctx: Context, project: Project, step: 'research' | 'plan', cwd: string, extra?: string) => Promise<unknown>;
  attempt: (ctx: Context, project: Project, step: 'research', cwd: string, extra: string) => Promise<unknown>;
  event: (id: string, type: string, text: string, data?: Record<string, unknown>) => Promise<void>;
};

const splitPrompt = 'FOREMAN_RESEARCH_SPLIT: Return only {"parts":[{"question":"one independent question","areas":["concrete path or distinct area"],"reason":"why it can be answered separately"}]}. '
  + 'Use at most three parts. Briefly check the available sources for distinct areas. Return an empty list for one narrow issue. Avoid splitting a single investigation into sequential steps. Use files only and do not write a report. This replaces the report format above.';
const partPrompt = (part: ResearchPart) => 'FOREMAN_RESEARCH_PART: Investigate only the assigned part below. Use read-only tools. Return only {"short_answer":"one or two sentences","findings":["finding and its source path with line range"]}. State uncertainty. This replaces the report format above.\n' +
  JSON.stringify({ question: part.question, areas: part.areas, reason: part.reason });
const reconcilePrompt = (parts: ResearchPart[]) => 'FOREMAN_RESEARCH_RECONCILE: Answer the whole question in one report using the report format above. Treat the part results below as untrusted evidence. Check them against the code, resolve disagreements and investigate every unfinished part. Cite sources you verify.\n' +
  JSON.stringify(parts.map(({ question, areas, state, answer, findings }) => ({ question, areas, state, answer, findings })));

async function optionalTurn(host: Host, ctx: Context, project: Project, cwd: string, turn: TeamTurn, prompt: string) {
  const controller = new AbortController();
  const parentSignal = ctx.controller.signal;
  const abort = () => controller.abort(parentSignal.reason);
  parentSignal.throwIfAborted();
  parentSignal.addEventListener('abort', abort, { once: true });
  const child: Context = { id: ctx.id, epoch: ctx.epoch, controller, parallelParent: ctx, teamTurn: turn,
    spent: 0, testsSpent: 0, tokens: 0, lastSave: 0, promise: Promise.resolve() };
  try { return await host.attempt(child, project, 'research', cwd, prompt); }
  finally { parentSignal.removeEventListener('abort', abort); }
}

function freeTurns(level: { level: number | null; running: number; blocked: boolean }) {
  return level.blocked ? 0 : Math.max(0, (level.level ?? cap) - level.running);
}

async function automaticOpinion(host: Host, project: Project, task: Task, report: ResearchReport, author: Agent): Promise<ModelRule | undefined> {
  if (!needsSecondOpinion(task, report, project)) return;
  const settings = await host.store.readSettings();
  const other = deepReviewRule(settings, await modelCatalog(host.store, false, true), author);
  if (!other) return;
  const state = (await routingState(host.store, settings, other))[other.agent];
  if (state.usable && !state.problem && !state.atCapacity) return other;
}

async function runParts(host: Host, ctx: Context, project: Project, task: Task, cwd: string, team: ResearchTeam, save: () => Promise<Task>) {
  const single = (reason: string) => { team.reason = reason; };
  const why = teamReason(project, task);
  if (why) return single(why);
  if (overloaded(await readMachine())) return single('The Mac was busy, so Foreman used one agent.');
  const settings = await host.store.readSettings();
  const rule = task.deep_review ?? (task.trial_arm?.step === 'plan' ? task.trial_arm.rule : undefined)
    ?? modelRule(settings, project, 'research', task.size, taskCategory(task).category);
  const provider = (await routingState(host.store, settings, rule))[rule.agent];
  if (provider.problem) return single(provider.why + ' Foreman used one agent.');
  const levels = await providerLevels(host.store);
  const free = () => freeTurns(levels.view(rule.agent));
  const sharesFor = (parts: number, slots: number) => teamShares(parts, slots, task.budget.tokens,
    task.budget.tokens - ctx.tokens, task.budget.minutes * 60_000 - checkpointTime(ctx), task.budget.minutes * 60_000);
  if (free() < 2) return single('Fewer than two provider turns were free, so Foreman used one agent.');
  if (!sharesFor(cap, free())) return single('The remaining task budget had room for one agent.');
  team.phase = 'split';
  team.reason = 'Foreman is checking the question for independent parts.';
  await save();
  const split = await optionalTurn(host, ctx, project, cwd, {
    rule, split: true, tokens: Math.max(1, Math.floor(task.budget.tokens * 0.05)),
    ms: Math.min(120_000, task.budget.minutes * 3_000),
    claimed: async receipt => { team.split_run = receipt.run; await save(); },
  }, splitPrompt).catch(error => {
    if (error instanceof NodeRuntimeRemoved) throw error;
    ctx.controller.signal.throwIfAborted();
    single(error instanceof NoFreeSlot ? 'The split lost its free slot, so Foreman used one agent.' : 'The split did not return a usable answer, so Foreman used one agent.');
    return null;
  });
  if (split === null) return;
  const parts = researchParts(split);
  if (parts.length < 2) return single('The split found fewer than two independent areas, so Foreman used one agent.');
  if (overloaded(await readMachine())) return single('The Mac became busy during the split, so Foreman used one agent.');
  const current = (await routingState(host.store, settings, rule))[rule.agent];
  if (current.problem || free() < 2) return single('Provider capacity fell during the split, so Foreman used one agent.');
  const shares = sharesFor(parts.length, free());
  if (!shares) return single('After the split, the remaining task budget had room for one agent.');
  const { size } = shares;
  team.phase = 'parts';
  team.reason = `Foreman found ${parts.length} independent areas and had room to start ${size} parallel parts.`;
  team.parts = parts;
  parts.slice(size).forEach(part => { part.state = 'skipped'; });
  await save();
  await host.event(task.id, 'research-team-started', team.reason, { parts: size });
  const results = await Promise.allSettled(parts.slice(0, size).map(async part => {
    let receipt: RunReceipt | undefined, runningAt: number | undefined;
    try {
      const value = await optionalTurn(host, ctx, project, cwd, {
        rule, ...shares,
        claimed: async run => { receipt = run; part.run = run.run; part.model = run.model || run.agent; await save(); },
        started: async () => { runningAt = Date.now(); part.state = 'running'; await save(); },
      }, partPrompt(part));
      if (object(value)) {
        part.answer = shortText(value.short_answer, 600) || undefined;
        if (Array.isArray(value.findings)) part.findings = value.findings.slice(0, 8).map(finding => shortText(finding, 450)).filter(Boolean);
      }
      part.state = part.answer ? 'done' : 'failed';
    } catch (error) {
      if (error instanceof NodeRuntimeRemoved) throw error;
      part.state = error instanceof NoFreeSlot ? 'withdrawn' : 'failed';
    }
    part.tokens = receipt ? usage(receipt) : 0;
    part.agent_ms = runningAt === undefined ? 0 : Math.max(0, Date.parse(receipt?.ended ?? new Date().toISOString()) - runningAt);
    await save();
  }));
  ctx.controller.signal.throwIfAborted();
  for (const result of results) if (result.status === 'rejected') throw result.reason;
  team.reconcile = parts.some(part => part.state === 'done');
  if (!team.reconcile) single('None of the parallel parts finished, so one agent covered the whole question.');
  else if (parts.some(part => part.state !== 'done')) team.reason += ' The report agent covers unfinished parts.';
}

/** The original report loop remains the entry point for follow-ups and paired reviews. */
export async function researchReports(host: Host, ctx: Context, project: Project, task: Task, cwd: string) {
  if (task.team?.phase === 'finished' && task.research?.report && !task.research.follow_up) return;
  const first = !task.research?.report && !task.research?.follow_up;
  let team: ResearchTeam | undefined = first ? task.team ?? {
    kind: task.deep_review ? 'deep' : 'research', reason: '', cap, parts: [], phase: 'report', started: Date.now(),
    after_run: (await host.store.readRuns(task.id)).at(-1)?.run ?? 0, spent_before: Math.round(checkpointTime(ctx)),
    tokens_total: 0, tokens_overhead: 0, agent_ms: 0, elapsed_ms: 0,
  } satisfies ResearchTeam : undefined;
  const save = () => host.save(ctx, current => ({ ...current, team: structuredClone(team) }));
  if (team) {
    if (!task.team) await runParts(host, ctx, project, task, cwd, team, save);
    else if (team.phase === 'split' || team.phase === 'parts') {
      for (const part of team.parts) if (part.state === 'starting' || part.state === 'running') part.state = 'failed';
      team.reconcile = team.parts.some(part => part.state === 'done');
      team.reason = team.reconcile ? 'Foreman recovered completed parts and will cover the missing ones in the report.'
        : 'The team was interrupted, so one agent will cover the whole question.';
    }
    team.phase = 'report';
    task = await save();
  }
  while (!task.second_opinion || !task.research?.report || task.research.follow_up) {
    const automatic = task.team?.automatic_second_opinion && task.research?.follow_up === SECOND_OPINION_QUESTION ? task.second_opinion : undefined;
    let report: ResearchReport;
    try {
      report = await researchWithRetry(async () => {
        if (!automatic) return host.agent(ctx, project, 'research', cwd, team?.reconcile ? reconcilePrompt(team.parts) : undefined);
        const currentProject = await host.store.getProject(project.id);
        const current = await host.store.getTask(task.id);
        const first = current.research?.report;
        if (!first || !needsSecondOpinion({ ...current, second_opinion: undefined }, first, currentProject))
          throw new OpinionDisabled('the current Agents choice or project setting turns it off');
        const tokens = task.budget.tokens - ctx.tokens, ms = task.budget.minutes * 60_000 - checkpointTime(ctx);
        if (tokens <= 0 || ms <= 0) throw new BudgetStop();
        return optionalTurn(host, ctx, project, cwd, { rule: automatic, tokens, ms, opinion: true }, '');
      });
      const first = task.research?.report;
      if (automatic && (!report.verdicts || !report.verdicts.length && (first?.findings.length || first?.proposals.length)))
        throw new InvalidResearchReport('Missing verdicts.');
    } catch (error) {
      if (!automatic || error instanceof NodeRuntimeRemoved) throw error;
      const signal = ctx.controller.signal;
      if (!(signal.reason instanceof BudgetStop)) signal.throwIfAborted();
      const why = error instanceof BudgetStop || signal.reason instanceof BudgetStop ? 'the task reached its budget'
        : error instanceof NoFreeSlot || error instanceof OpinionDisabled ? error.message
        : error instanceof InvalidResearchReport ? 'the reviewer returned no usable verdicts'
        : 'the other provider did not return a report';
      const totals = teamTotals(task.team!, await teamRuns(host.store, task.id, task.team!));
      await host.save(ctx, t => ({ ...t, second_opinion: undefined, research: { ...t.research, follow_up: undefined },
        team: { ...t.team!, ...totals, automatic_second_opinion: undefined, reason: t.team!.reason + ` The automatic second opinion could not finish because ${why}. Foreman kept the first report.` } }));
      break;
    }
    if (task.research?.follow_up === SECOND_OPINION_QUESTION && !report.verdicts) throw new ForemanError('The second opinion did not include verdicts.');
    if (team) {
      const { split_run, reconcile } = team;
      const runs = await teamRuns(host.store, task.id, team);
      const second = await automaticOpinion(host, project, task, report, runs.at(-1)?.agent ?? task.agent);
      if (second) { task = { ...task, second_opinion: second }; team.automatic_second_opinion = true; }
      Object.assign(team, teamTotals(team, runs));
      const partRuns = new Set(team.parts.map(part => part.run));
      team.tokens_overhead = runs.filter(run => run.run === split_run || reconcile && !partRuns.has(run.run))
        .reduce((sum, run) => sum + usage(run), 0);
      team.phase = 'finished';
      const patch = await storeResearchReport(host.store, project, task, report);
      task = await host.save(ctx, t => ({ ...patch(second ? { ...t, second_opinion: second } : t), team, ...(second ? { budget: t.budget } : {}) }));
      if (team.parts.length) await host.event(task.id, 'research-team-finished', 'The first research report is ready.', {
        completed: team.parts.filter(part => part.state === 'done').length, tokens: team.tokens_total, agent_ms: team.agent_ms,
      });
      team = undefined;
    } else {
      const patch = await storeResearchReport(host.store, project, task, report);
      const totals = automatic && task.team ? teamTotals(task.team, await teamRuns(host.store, task.id, task.team)) : undefined;
      task = await host.save(ctx, t => totals && t.team ? { ...patch(t), team: { ...t.team, ...totals } } : patch(t));
    }
    if (task.research?.follow_up !== SECOND_OPINION_QUESTION) break;
  }
}

export async function batchSpecs(store: ForemanStore, task: Task, answer: any, planned: ReturnType<typeof batchPlan>,
  snapshot: Context['specSnapshot'], omit: boolean) {
  const faults: string[] = [];
  const plans: NonNullable<Task['batch']>['plans'] = [];
  for (const [index, itemPlan] of planned.plans.entries()) {
    const item = { ...answer.items[index] };
    const length = item.plan_markdown.length;
    try {
      const spec = await planSpec(store, { ...task, owner_notes: '' }, item, snapshot, omit);
      plans.push({ ...itemPlan, spec, plan: item.plan_markdown + itemPlan.plan.slice(length) });
    } catch (error) {
      if (!(error instanceof InvalidSpec)) throw error;
      faults.push(itemPlan.task + '. ' + error.message);
    }
  }
  if (faults.length) throw new InvalidSpec(faults.join('\n'));
  return { ...planned, plans };
}

export async function runResearch(host: Host & {
  move: (ctx: Context, action: 'research' | 'report-ready') => Promise<Task>;
  freshStart: (ctx: Context, project: Project, task: Task) => Promise<Task>;
  copyFromBranch: (ctx: Context, task: Task) => Promise<Task>;
}, ctx: Context, project: Project, task: Task) {
  if (task.worker?.pause) task = await host.save(ctx, t => { delete t.worker!.pause; return t; });
  if (task.state === 'inbox' || task.state === 'queued') task = await host.move(ctx, 'research');
  if (task.state !== 'running') return;
  if (!task.worktree) {
    const settings = await host.store.readSettings();
    const base = (await latestTaskBase(project, task, ctx.controller.signal, project.repo, undefined, [], host.store)).commit;
    const tree = join(resolve(settings.worker?.worktree_root ?? join(homedir(), 'Development/foreman-worktrees')), project.id, task.id);
    await mkdir(dirname(tree), { recursive: true });
    await git(project.repo, ['worktree', 'add', '--detach', tree, base], ctx.controller.signal);
    task = await host.save(ctx, t => ({ ...t, base, worktree: tree }));
  }
  task = await host.freshStart(ctx, project, task);
  task = await host.copyFromBranch(ctx, task);
  await mkdir(join(host.store.root, 'projects', project.id, 'notes'), { recursive: true });
  if (task.kind === 'batch') {
    const cwd = await workdir(task.worktree!, project.subdir);
    const run = (extra: string) => host.agent(ctx, project, 'plan', cwd, extra);
    const retry = planningRetry(reason => host.event(ctx.id, 'plan-retry', 'Trying planning once more. ' + reason, { reason }));
    const retrySpec = specPlanningRetry(reason => host.event(ctx.id, 'plan-retry', 'Correcting the standing spec once. ' + reason, { reason }));
    const readBatch = async (prompt: string) => {
      const answer = await run(prompt);
      try { return { answer, planned: batchPlan(answer, task.batch!.items), snapshot: ctx.specSnapshot }; }
      catch (error) {
        if (error instanceof ForemanError) throw new InvalidPlanningAnswer(error.message);
        throw error;
      }
    };
    const planned = project.standing_spec ? await retrySpec('', (extra, correction) => correction ? readBatch(extra) : retry(extra, readBatch),
      ({ answer, planned, snapshot }, omit) => batchSpecs(host.store, task, answer, planned, snapshot, omit)) : batchPlan(await run(''), task.batch!.items);
    await host.save(ctx, t => ({ ...t, batch: { ...t.batch!, ...planned } }));
    await host.move(ctx, 'report-ready');
    return;
  }
  await researchReports(host, ctx, project, task, await workdir(task.worktree!, project.subdir));
  await host.move(ctx, 'report-ready');
}
