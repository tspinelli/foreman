import assert from 'node:assert/strict';
import test from 'node:test';
import type { ForemanStore, Project, ResearchReport, RunReceipt, Task } from '../src/core/index.ts';
import { taskCreationInput, taskCreationKind } from '../src/core/validation.ts';
import { researchTeamCard } from '../src/ui/team.js';
import { saveTaskTeam } from '../src/server/team.ts';
import type { Context } from '../src/worker/index.ts';
import { SECOND_OPINION_QUESTION } from '../src/worker/second-opinion.ts';
import { claimRun, needsSecondOpinion, researchParts, researchReports, teamAttemptBudget, teamReason, teamShares, withdrawTeamTurn } from '../src/worker/team.ts';

test('research team eligibility follows owner choice before breadth and project defaults', () => {
  const narrow = { request: 'What happens here?' };
  const broad = { request: 'What is read? What is cached? What is discarded?' };
  assert.match(teamReason({}, { ...broad, team_choice: 'one' })!, /One agent/);
  assert.match(teamReason({ research_team: false }, broad)!, /off for this project/);
  assert.equal(teamReason({ research_team: false }, { ...narrow, team_choice: 'team' }), undefined);
  assert.match(teamReason({}, narrow)!, /did not need/);
  assert.equal(teamReason({}, broad), undefined);
  assert.equal(teamReason({}, { ...narrow, also_read: ['second'] }), undefined);
});

test('the split rejects duplicate areas and shares preserve the report reserve', () => {
  const part = (question: string, ...areas: string[]) => ({ question, areas, reason: question });
  const result = researchParts({ parts: [part('First', './src/a/'), part('Same', 'src/a/file.ts'),
    part('Empty'), part('Second', 'src/b'), part('Third', 'tests'), part('Fourth', 'docs')] });
  assert.deepEqual(result.map(({ areas }) => areas), [['src/a'], ['src/b'], ['tests']]);
  assert.deepEqual(teamShares(3, 3, 1000, 950, 950, 1000), { size: 3, tokens: 233, ms: 233 });
  assert.deepEqual(teamShares(3, 2, 1000, 950, 950, 1000), { size: 2, tokens: 350, ms: 350 });
  assert.equal(teamShares(3, 1, 1000, 950, 950, 1000), undefined);
  assert.equal(teamShares(3, 3, 1000, 549, 950, 1000), undefined);
  assert.equal(teamShares(3, 3, 1000, 950, 250, 1000), undefined);
});

test('turns claim distinct run numbers and a withdrawal stops only its own turn', async () => {
  const saved: RunReceipt[] = [{ run: 7 } as RunReceipt];
  const store: Pick<ForemanStore, 'root' | 'readRuns' | 'writeChatRun'> = {
    root: '/test',
    readRuns: async () => [...saved],
    async writeChatRun(_scope: string, _id: string, run: RunReceipt) { saved.push(run); return String(run.run); },
  };
  const receipt = () => ({ run: 0, tokens: { input: 30, cached: 10, output: 5 } } as RunReceipt);
  assert.deepEqual(await Promise.all(Array.from({ length: 3 }, () => claimRun(store, 'trial-0001', receipt(), 'prompt'))), ['8', '9', '10']);
  const parent = { tokens: 5, controller: new AbortController() } as Context;
  const child = () => ({ tokens: 0, controller: new AbortController(), parallelParent: parent, teamTurn: { tokens: 30 } } as Context);
  const a = child(), b = child(), run = receipt(), task = { budget: { tokens: 100 } } as Task;
  const aBudget = teamAttemptBudget(a, task, run);
  aBudget.updateTokens();
  aBudget.updateTokens();
  assert.equal(parent.tokens, 30);
  assert.throws(() => withdrawTeamTurn(b), /no free slot/);
  run.tokens.output += 5;
  aBudget.updateTokens();
  assert.equal(parent.tokens, 35);
  assert.equal(a.controller.signal.aborted, true);
  assert.equal(parent.controller.signal.aborted, false);
});

test('automatic second opinions require Deep review and a severe finding or low confidence', () => {
  const deep_review = { agent: 'claude', model: 'fable' } as const;
  const report: Pick<ResearchReport, 'confidence' | 'findings'> = { findings: [], confidence: { level: 'Low', basis: 'Missing evidence.' } };
  assert.equal(needsSecondOpinion({ deep_review }, { ...report, findings: [] }), true);
  assert.equal(needsSecondOpinion({}, { ...report, findings: [] }), false);
  assert.equal(needsSecondOpinion({ deep_review }, { findings: [{ title: 'Severe', detail: 'Evidence', severity: 'P1', sources: [] }] }), true);
  assert.equal(needsSecondOpinion({ deep_review }, { findings: [] }), false);
  assert.equal(needsSecondOpinion({ deep_review, second_opinion: { agent: 'codex', model: '' } }, { ...report, findings: [] }), false);
  assert.equal(needsSecondOpinion({ deep_review, team_choice: 'one' }, report), false);
  assert.equal(needsSecondOpinion({ deep_review }, report, { research_team: false }), false);
  assert.equal(needsSecondOpinion({ deep_review, team_choice: 'team' }, report, { research_team: false }), true);
});

const firstReport: ResearchReport = { question: 'Why?', short_answer: 'First answer', recommendation: 'Check again.',
  findings: [], options: [], proposals: [], uncertain: [], flags: [], confidence: { level: 'Low', basis: 'Missing evidence.' } };

const researchRun = (run: number, input: number, ms: number, exit = 0) => ({
  run, step: 'research', tokens: { input, cached: 0, output: 0 }, process_started: new Date(0).toISOString(),
  ended: new Date(ms).toISOString(), exit,
}) as RunReceipt;

test('an automatic second opinion with no findings to judge keeps an empty verdict list and records its cost', async () => {
  const report = firstReport;
  const ctx = { tokens: 0, spent: 0, controller: new AbortController() } as Context;
  let task = { id: 'trial-0001', deep_review: { agent: 'claude', model: '' }, budget: { minutes: 1, tokens: 100 }, second_opinion: { agent: 'codex', model: '' },
    team: { phase: 'finished', after_run: 1, automatic_second_opinion: true, reason: 'One agent.', started: Date.now(), tokens_total: 40, agent_ms: 1000, elapsed_ms: 0 },
    research: { report, follow_up: SECOND_OPINION_QUESTION }, result: 'Saved report' } as Task;
  const runs = [researchRun(1, 500, 5000), researchRun(2, 40, 1000), researchRun(3, 5, 200, -1)];
  const store = { root: '/test', readRuns: async () => runs, getTask: async () => task, getProject: async () => ({}),
    writeAttachment: async () => {},
    readNote: async () => undefined, writeNote: async (_: string, file: string, content: string) => ({ file, content }) } as unknown as ForemanStore;
  await researchReports({
    store, event: async () => {}, agent: async () => assert.fail('Must not queue a required turn'),
    save: async (_, change) => task = change(task),
    attempt: async () => {
      runs.push(researchRun(4, 10, 500));
      return { ...report, verdicts: [] };
    },
  }, ctx, { id: 'trial' } as Project, task, '');
  assert.doesNotMatch(task.team!.reason, /no usable verdicts/);
  assert.deepEqual(task.research?.report?.verdicts, []);
  assert.equal(task.team!.tokens_total, 55);
  assert.equal(task.team!.agent_ms, 1700);
});

test('an unfinished automatic second opinion keeps the first report without a pending follow-up', async () => {
  const report = firstReport;
  for (const reason of ['no free slot', 'budget', 'no usable verdicts']) {
    const ctx = { tokens: 90, spent: 0, controller: new AbortController() } as Context;
    let task = { deep_review: { agent: 'claude', model: '' }, budget: { minutes: 1, tokens: 100 }, second_opinion: { agent: 'codex', model: '' },
      team: { phase: 'finished', after_run: 0, started: Date.now(), elapsed_ms: 0, automatic_second_opinion: true, reason: 'One agent.' },
      research: { report, follow_up: SECOND_OPINION_QUESTION }, result: 'Saved report' } as Task;
    await researchReports({
      store: { readRuns: async () => [], getTask: async () => task, getProject: async () => ({}) } as unknown as ForemanStore, event: async () => {}, agent: async () => assert.fail('Must not queue a required turn'),
      save: async (_, change) => task = change(task),
      attempt: async child => {
        assert.equal(child.teamTurn?.tokens, 10);
        if (reason === 'no free slot') withdrawTeamTurn(child);
        if (reason === 'budget') {
          teamAttemptBudget(child, task, { tokens: { input: 10, cached: 0, output: 0 } } as RunReceipt).updateTokens();
          child.controller.signal.throwIfAborted();
        }
        return { ...report, short_answer: 'Incomplete answer' };
      },
    }, ctx, {} as Project, task, '');
    assert.ok(task.team!.reason.includes(reason));
    assert.equal(task.research?.report, report);
    assert.equal(task.result, 'Saved report');
    assert.equal(task.research?.follow_up, undefined);
    assert.equal(task.second_opinion, undefined);
    assert.equal(ctx.controller.signal.aborted, false);
  }
});

test('resuming an automatic opinion respects the current Agents choice and project switch', async () => {
  for (const [team_choice, research_team] of [['one', true], ['auto', false]] as const) {
    const ctx = { controller: new AbortController() } as Context;
    let task = { deep_review: { agent: 'claude', model: '' }, second_opinion: { agent: 'codex', model: '' },
      team: { phase: 'finished', after_run: 0, started: Date.now(), elapsed_ms: 0, automatic_second_opinion: true, reason: 'One agent.' },
      research: { report: firstReport, follow_up: SECOND_OPINION_QUESTION } } as Task;
    const store = {
      getTask: async () => ({ ...task, team_choice }), getProject: async () => ({ research_team }),
      readRuns: async () => [researchRun(1, 40, 1000), researchRun(2, 5, 200, -1)],
    } as unknown as ForemanStore;
    await researchReports({
      store, event: async () => {}, agent: async () => assert.fail('Must keep the first report'),
      attempt: async () => assert.fail('Must not resume the automatic opinion'),
      save: async (_, change) => task = change(task),
    }, ctx, {} as Project, task, '');
    assert.equal(task.research?.report, firstReport);
    assert.equal(task.research?.follow_up, undefined);
    assert.equal(task.second_opinion, undefined);
    assert.equal(task.team!.tokens_total, 45);
    assert.equal(task.team!.agent_ms, 1200);
  }
});

test('a resumed team report includes the time and tokens of the interrupted turns', async () => {
  const ctx = { spent: 0, controller: new AbortController() } as Context;
  let task = { id: 'trial-0001', team: { phase: 'parts', reason: '', started: Date.now(), elapsed_ms: 0, after_run: 0, split_run: 1,
    parts: [{ run: 2, state: 'running' }] } } as Task;
  const runs = [researchRun(1, 5, 100), researchRun(2, 10, 200, -1)];
  const store = { root: '/test', readRuns: async () => runs, writeAttachment: async () => {},
    readNote: async () => undefined, writeNote: async (_: string, file: string, content: string) => ({ file, content }) } as unknown as ForemanStore;
  await researchReports({
    store, event: async () => {}, attempt: async () => assert.fail('Must not restart the parts'),
    save: async (_, change) => task = change(task),
    agent: async () => {
      const run = researchRun(3, 20, 300);
      run.first_process_started = run.process_started;
      run.process_started = new Date(100).toISOString();
      runs.push(run);
      return firstReport;
    },
  }, ctx, { id: 'trial' } as Project, task, '');
  assert.equal(task.team!.parts[0].state, 'failed');
  assert.equal(task.team!.tokens_total, 35);
  assert.equal(task.team!.tokens_overhead, 5);
  assert.equal(task.team!.agent_ms, 600);
});

test('a skipped part is only marked covered once the report is saved', () => {
  const task = { state: 'running', team: { phase: 'parts', reason: '', parts: [
    { state: 'skipped', areas: ['docs'], question: 'What is documented?' },
  ] } };
  assert.match(researchTeamCard(task), /Left for the report agent/);
  task.state = 'stuck';
  task.team.phase = 'report';
  assert.doesNotMatch(researchTeamCard(task), /Covered in report/);
  task.team.phase = 'finished';
  assert.match(researchTeamCard({ ...task, research: { report: firstReport } }), /Covered in report/);
});

test('the task Agents option validates at creation and saves only before the first report', async () => {
  const input = taskCreationInput({ kind: 'research', team_choice: 'team' }, 'A question');
  assert.equal(input.team_choice, 'team');
  taskCreationKind(input, true);
  assert.throws(() => taskCreationKind({ ...input, kind: undefined }, true), /Agents/);
  let task = { kind: 'research', state: 'queued' } as Task;
  const store: Pick<ForemanStore, 'updateTask'> = {
    async updateTask(_id, change) { task = await change(task); return task; },
  };
  assert.equal((await saveTaskTeam(store, 'trial-0001', { team_choice: 'one' })).team_choice, 'one');
  await assert.rejects(saveTaskTeam(store, 'trial-0001', { team_choice: 'many' }), /Agents/);
  task.state = 'running';
  await assert.rejects(saveTaskTeam(store, 'trial-0001', { team_choice: 'team' }), /before the first report/);
});
