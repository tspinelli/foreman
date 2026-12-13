import assert from 'node:assert/strict';
import test from 'node:test';
import type { ForemanStore, Project, ResearchReport, RunReceipt, Task } from '../src/core/index.ts';
import { taskCreationInput, taskCreationKind } from '../src/core/validation.ts';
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

test('an automatic second opinion with no findings to judge keeps an empty verdict list and records its cost', async () => {
  const report: ResearchReport = { question: 'Why?', short_answer: 'First answer', recommendation: 'Check again.',
    findings: [], options: [], proposals: [], uncertain: [], flags: [] };
  const ctx = { tokens: 0, spent: 0, controller: new AbortController() } as Context;
  let task = { id: 'trial-0001', budget: { minutes: 1, tokens: 100 }, second_opinion: { agent: 'codex', model: '' },
    team: { phase: 'finished', automatic_second_opinion: true, reason: 'One agent.', started: Date.now(), tokens_total: 40, agent_ms: 1000, elapsed_ms: 0 },
    research: { report, follow_up: SECOND_OPINION_QUESTION }, result: 'Saved report' } as Task;
  const store ={ root: '/test', readRuns: async () => [], readSettings: async () => ({}), writeAttachment: async () => {},
    readNote: async () => undefined, writeNote: async (_: string, file: string, content: string) => ({ file, content }) } as unknown as ForemanStore;
  await researchReports({
    store, event: async () => {}, agent: async () => assert.fail('Must not queue a required turn'),
    save: async (_, change) => task = change(task),
    attempt: async child => {
      await child.teamTurn!.claimed!({ tokens: { input: 7, cached: 0, output: 3 }, started: '', process_started: new Date(0).toISOString(), ended: new Date(500).toISOString() } as RunReceipt);
      return { ...report, verdicts: [] };
    },
  }, ctx, { id: 'trial' } as Project, task, '');
  assert.doesNotMatch(task.team!.reason, /no usable verdicts/);
  assert.equal(task.team!.tokens_total, 50);
  assert.equal(task.team!.agent_ms, 1500);
});

test('an unfinished automatic second opinion keeps the first report without a pending follow-up', async () => {
  const report: ResearchReport = { question: 'Why?', short_answer: 'First answer', recommendation: 'Check again.',
    findings: [], options: [], proposals: [], uncertain: [], flags: [] };
  for (const reason of ['no free slot', 'budget', 'no usable verdicts']) {
    const ctx = { tokens: 90, spent: 0, controller: new AbortController() } as Context;
    let task = { budget: { minutes: 1, tokens: 100 }, second_opinion: { agent: 'codex', model: '' },
      team: { phase: 'finished', automatic_second_opinion: true, reason: 'One agent.' },
      research: { report, follow_up: SECOND_OPINION_QUESTION }, result: 'Saved report' } as Task;
    await researchReports({
      store: {} as ForemanStore, event: async () => {}, agent: async () => assert.fail('Must not queue a required turn'),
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
