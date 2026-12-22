import { highRiskCodexReview } from '../src/worker/config.ts';

import test from 'node:test';
import assert from 'node:assert/strict';
import type { ReviewRecord, RunReceipt, Task } from '../src/core/types.ts';
import { transition } from '../src/core/transitions.ts';
import { findingOutcomes, reviewReport, reviewSamples, reviewerUpholdShares } from '../src/server/reviews.ts';
import { fixture } from './context-fixture.ts';
import { fixture as serverFixture } from './server-fixture.ts';
import { readFile } from 'node:fs/promises';

test('plain retry after two failed review fixes starts a fresh coding attempt', async t => {
  const { store } = await fixture(t);
  const task = await store.createTask('trial', { title: 'Retry review', request: '' });
  for (const key of ['review', 'security']) {
    const retried = transition({ ...task, state: 'stuck', needs_you_reason: 'Review still fails after two fix attempts: blocked.',
      gates: [{ key, name: 'Review', commit: 'abc', rounds: 2, status: 'failed', why: '', detail: 'blocked' }],
      worker: { epoch: 'old', tokens: 0, spent_ms: 0, result: { summary: 'Earlier code', how_to_test: '', check_steps: [], watch_for: [], learned: [] } },
    }, 'retry');
    assert.ok(retried.ok);
    assert.equal(retried.task.state, 'queued');
    assert.equal(retried.task.worker, undefined);
  }
});

test('finding outcomes use numbered reviewer evidence and exclude reused reviews', async t => {
  const { store } = await fixture(t);
  const task = await store.createTask('trial', { title: 'Review history', request: '' });
  const at = '2026-01-10T10:00:00Z';
  const first: ReviewRecord = { id: 'first', gate: 'review', step: 'review', round: 0, at, agent: 'codex', model: 'default', effort: '',
    commit: 'a', content_hash: 'one', context_hash: 'ctx', result: 'failed', notes: [],
    findings: [{ id: '1', text: 'First' }, { id: '2', text: 'Second', correction: { kind: 'wrong', at, by: 'owner' } }] };
  const reused = { ...first, id: 'reuse', reused_from: first.id };
  const second: ReviewRecord = { ...first, id: 'second', previous_id: first.id, at: '2026-01-10T11:00:00Z', commit: 'b', content_hash: 'two', findings: [], resolved: [1], withdrawn: [2] };
  const outcomes = (records: ReviewRecord[]) => findingOutcomes(records, task, []).map(f => f.outcome);
  assert.deepEqual(outcomes([first, reused]), ['unresolved', 'overruled']);
  assert.deepEqual(outcomes([first, reused, second]), ['fixed', 'withdrawn']);
  assert.deepEqual(outcomes([first, { ...second, commit: first.commit, withdrawn: [] }]), ['unresolved', 'overruled']);
  const pass: ReviewRecord = { ...second, result: 'passed', withdrawn: [], resolved: [] };
  assert.deepEqual(outcomes([first, { ...pass, content_hash: first.content_hash }]), ['withdrawn', 'withdrawn']);
  assert.deepEqual(outcomes([first, pass]), ['unresolved', 'overruled']);
  for (const state of ['ready', 'done'] as const) {
    assert.deepEqual(findingOutcomes([first, pass], { ...task, state }, []).map(f => f.outcome), ['fixed', 'overruled']);
  }
  const gate: NonNullable<Task['gates']>[number] = { key: 'review', name: 'Review', detail: '', why: '', rounds: 2, status: 'overridden' };
  assert.deepEqual(findingOutcomes([first], { ...task, gates: [gate] }, []).map(f => f.outcome), ['accepted', 'overruled']);
  assert.deepEqual(outcomes([{ ...first, result: 'plan-problem' }]), ['foreman', 'overruled']);
  const pathReview = { ...first, generated_paths: ['ios/Podfile.lock'], findings: [
    { id: 'lock', text: 'Podfile.lock was unauthorized.' },
    { id: 'folder', text: 'The report is in the wrong folder: .foreman/report.md.' },
    { id: 'bug', text: 'Podfile.lock has an incorrect checksum.' },
    { id: 'other', text: 'The build is missing an input.' },
  ] };
  assert.deepEqual(outcomes([pathReview]), ['foreman', 'foreman', 'unresolved', 'unresolved']);
  const landing = { t: second.at, type: 'landing', data: { accepted_findings: ['1', '2'] }, text: '' };
  assert.deepEqual(findingOutcomes([first], task, [landing]).map(f => f.outcome), ['accepted', 'overruled']);
  const replan = { t: second.at, type: 'replan', data: { to: 'planning' }, text: '' };
  assert.equal(findingOutcomes([first], task, [replan])[0].outcome, 'foreman');
  const stuck = { ...replan, t: '2026-01-10T10:30:00Z', type: 'stuck', data: { to: 'stuck' } };
  assert.equal(findingOutcomes([first], task, [stuck, replan])[0].outcome, 'unresolved');
  const samples = reviewSamples(task, [first, reused, second], [], [], -Infinity, Infinity);
  const [group] = reviewReport(samples).by_model;
  assert.equal(group.findings, 2);
  assert.equal(group.tasks, 1);
  assert.equal(group.outcomes.fixed.share, 0.5);
  // Findings the arbiter ruled wrong count apart from the owner's overrulings.
  const arbiter = { ...first, findings: [{ id: '3', text: 'Third', correction: { kind: 'wrong' as const, at, by: 'arbiter' as const } }] };
  const [arbitrated] = reviewReport(reviewSamples(task, [arbiter], [], [], -Infinity, Infinity)).by_model;
  assert.equal(arbitrated.outcomes['arbiter-overruled'].count, 1);
  assert.equal(arbitrated.outcomes.overruled.count, 0);
  assert.deepEqual(group.reused, { count: 1, tasks: 1 });
  assert.equal(group.fix_rounds.records, 2);
  assert.equal(group.enough, false);

  const other = await store.createTask('trial', { title: 'Another review', request: '' });
  const receipt = (run: number, started: string, ended: string): RunReceipt => ({ run, started, ended, step: 'code', fix_gate: 'review', agent: 'codex',
    model: 'default', tokens: { input: 0, cached: 0, output: 0 }, exit: 0, commits: [], session_id: '' });
  const runs = [receipt(1, '2026-01-10T10:01:00Z', '2026-01-10T10:04:00Z'), receipt(2, '2026-01-10T10:05:00Z', '2026-01-10T10:08:00Z')];
  const [summary] = reviewReport([
    ...reviewSamples(task, [first, reused, pass], [], runs, -Infinity, Infinity),
    ...reviewSamples(other, [first, pass], [], [runs[0]], -Infinity, Infinity),
  ]).by_project;
  assert.deepEqual(summary.fix_minutes, { median: 4.5, records: 2, tasks: 2 });
  assert.deepEqual(summary.fix_rounds, { median: 1.5, records: 2, tasks: 2 });
  assert.equal(summary.outcomes.overruled.tasks, 2);
});

test('marking one finding wrong after two fix attempts saves one lesson and retries the review', async t => {
  const { store, json } = await serverFixture(t);
  const task = await store.createTask('ibird-react', { title: 'Review correction', request: '' });
  const identity = { commit: 'abc123', content_hash: 'content', context_hash: 'context' };
  const original: ReviewRecord = { ...identity, id: 'original', gate: 'security', step: 'security', round: 2,
    at: new Date().toISOString(), agent: 'codex', model: 'model-a', effort: 'high', result: 'failed',
    findings: [{ id: 'one', text: 'First finding' }, { id: 'two', text: 'Second finding' }], notes: [] };
  await store.appendReview(task.id, original);
  const result = { summary: 'Earlier code', how_to_test: '', check_steps: ['Open the task.'], watch_for: [], learned: [] };
  await store.updateTask(task.id, current => ({ ...current,
    review_risk: { level: 'high', reason: 'Sensitive change' },
    review_outcomes: { two: { agent: original.agent, model: original.model, outcome: 'upheld' } },
    worker: { epoch: 'old', tokens: 0, spent_ms: 0, result },
    gates: [{ ...identity, key: 'security', name: 'Security', why: '', status: 'failed', detail: 'Two findings', rounds: 2 }] }));
  assert.ok((await store.transition(task.id, 'stuck', 'Security still fails after two fix attempts: Two findings.')).ok);
  const path = `/api/tasks/${task.id}/reviews/original/findings/two/wrong`;
  const first = await json(path, 'POST', {});
  assert.equal(first.status, 200);
  assert.equal(first.data.task.gates[0].status, 'pending');
  assert.equal((await json(path, 'POST', {})).status, 200);
  const { data } = await json(`/api/tasks/${task.id}`);
  const [untouched, corrected] = data.reviews[0].findings;
  assert.deepEqual(untouched, original.findings[0]);
  assert.deepEqual(corrected.correction, { kind: 'wrong', at: first.data.review.findings[1].correction.at, by: 'owner' });
  assert.ok(Number.isFinite(Date.parse(corrected.correction.at)));
  const retry = await json(`/api/tasks/${task.id}/actions/retry`, 'POST', {});
  assert.equal(retry.status, 200);
  assert.equal(retry.data.task.state, 'queued');
  assert.deepEqual(retry.data.task.worker?.result, result);
  assert.equal(retry.data.task.gates[0].rounds, 2);
  assert.equal(retry.data.task.review_outcomes.one.outcome, 'upheld');
  assert.equal(retry.data.task.review_outcomes.two.outcome, 'waived');
  assert.deepEqual(reviewerUpholdShares([retry.data.task]),
    [{ agent: 'codex', model: 'model-a', upheld: 1, decided: 2, share: 0.5 }]);
  const lessonsFile = await store.path('projects', task.project, 'lessons.jsonl');
  const lessons = (await readFile(lessonsFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(lessons.filter(lesson => lesson.kind === 'review-overruled').map(({ t, ...lesson }) => lesson), [
    { kind: 'review-overruled', task: task.id, key: 'two', step: 'security', gate: 'security', model: 'model-a', effort: 'high', finding: 'Second finding' },
  ]);
});

test('high-risk Codex review pairs a fresh top-ranked model with Claude and counts owner decisions once', async t => {
  const { store } = await fixture(t);
  const task = await store.createTask('trial', { title: 'High-risk review', request: '' });
  const risk = { level: 'high', reason: 'Sensitive change' } as const;
  const author = { agent: 'codex', model: 'gpt-6-luna' } as const;
  const catalog = { claude: [], codex: ['gpt-6.1-sol', author.model].map(id => ({ id, name: id, about: '' })) };
  const high = { ...task, review_risk: risk };
  assert.deepEqual(highRiskCodexReview(high, 'review', author, author, catalog),
    { agent: 'codex', model: 'gpt-6.1-sol', independence: 'fresh-session' });
  assert.equal(highRiskCodexReview(high, 'security', author, author, catalog)?.agent, 'claude');
  assert.equal(highRiskCodexReview({ ...high, review_risk: { ...risk, level: 'normal' } }, 'review', author, author, catalog), undefined);

  const record: ReviewRecord = {
    id: 'review-1', step: 'review', gate: 'review', round: 1, at: new Date().toISOString(),
    ...author, effort: 'high', commit: 'abc', content_hash: 'diff', context_hash: 'ctx',
    result: 'failed', findings: [{ id: 'first', text: 'Keep this' }, { id: 'second', text: 'Waive this' }], notes: [],
    classified: { blocking: [{ id: 'keep', text: 'Keep this', priority: 'P1' }, { id: 'waive', text: 'Waive this', priority: 'P2' }], notes: [] },
  };
  await store.appendReview(task.id, record);
  await store.appendReview(task.id, { ...record, id: 'reused', reused_from: record.id,
    findings: record.findings.map(f => ({ ...f, id: 'reused-' + f.id, same_as: f.id })) });
  await store.updateTask(task.id, current => ({ ...current, review_risk: risk, state: 'decision',
    decision: { gate: 'review', headline: 'Review blocked', report: 'Two findings',
      choices: [{ label: 'Fix only the P1s', effect: 'Keep the first finding', block_only: 'P1' },
        { label: 'Try again with a different approach', effect: 'Fix both findings' }] },
    gates: [{ key: 'review', name: 'Review', status: 'failed', rounds: 2, why: '', detail: '',
      commit: record.commit, context_hash: record.context_hash }] }));
  const result = await store.transition(task.id, 'choose', 'Fix only the P1s');
  assert.ok(result.ok);
  const saved = await store.getTask(task.id);
  assert.deepEqual(Object.keys(saved.review_outcomes ?? {}), ['first', 'second']);
  assert.deepEqual(reviewerUpholdShares([saved]), [{ ...author, upheld: 1, decided: 2, share: 0.5 }]);
});

test('high-risk retry counts only the stopped review and skips arbiter corrections', async t => {
  const { store } = await fixture(t);
  const task = await store.createTask('trial', { title: 'Review retry', request: '' });
  const at = new Date().toISOString();
  const identity = { commit: 'abc', content_hash: 'diff', context_hash: 'ctx' };
  await store.appendReview(task.id, { ...identity, id: 'review-1', step: 'review', gate: 'review', round: 2, at,
    agent: 'codex', model: 'model-a', effort: 'high', result: 'failed', notes: [],
    findings: [{ id: 'open', text: 'Still open' }, { id: 'wrong', text: 'Already resolved', correction: { kind: 'wrong', at, by: 'arbiter' } }] });
  for (const reason of ['Ran out of its time budget.', 'Review still fails after two fix attempts: 1 blocking finding.']) {
    await store.updateTask(task.id, current => ({ ...current,
      review_risk: { level: 'high', reason: 'Sensitive change' },
      gates: [{ ...identity, key: 'review', name: 'Review', status: 'failed', rounds: 2, why: '', detail: 'Blocked' }] }));
    assert.ok((await store.transition(task.id, 'stuck', reason)).ok);
    const retry = await store.transition(task.id, 'retry');
    assert.ok(retry.ok);
    assert.deepEqual(retry.task.review_outcomes ?? {}, reason.startsWith('Review')
      ? { open: { agent: 'codex', model: 'model-a', outcome: 'upheld' } } : {});
  }
});
