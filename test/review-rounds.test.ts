import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseDecision } from '../src/core/decision.ts';
import { changedLines, classify, formatFindings, normalizeReview, repeatedThrice, reviewDecisionChoices, reviewRounds, stalled } from '../src/core/review-rounds.ts';
import { describedDefect } from '../src/core/review-finish-line.ts';
import { transition } from '../src/core/transitions.ts';
import type { Task } from '../src/core/types.ts';

const round = (...blocking: (string | { text: string; priority: 'P1' })[]) => ({
  type: 'gate-finished', t: '', text: '',
  data: { gate: 'review', findings: normalizeReview({ blocking, notes: [] }).blocking },
});
const scan = "W-fb3a5c Test removed: test/worker.test.ts — test('scenario: moving base — ' + mode, fn)";

test('review severity checks structured P1s and data-loss wording but skips ordinary notes', () => {
  const { notes } = normalizeReview({ blocking: [], notes: [
    { priority: 'P2', text: 'The stored note is permanently lost.' },
    { priority: 'P1', text: 'Private records are public.' }, 'Consider renaming the helper.',
  ] });
  assert.deepEqual(notes.map(describedDefect), [true, true, false]);
});

test('a review with twenty test-scan findings offers one valid grouped waiver', () => {
  const keys = Array.from({ length: 20 }, (_, i) => 'W-' + i.toString(16).padStart(6, '0'));
  const [latest] = reviewRounds([round(...keys.map(key => key + ' Test removed: answer.test.js'))], 'review');
  const choices = reviewDecisionChoices(latest);
  const waivers = choices.filter(choice => choice.waive);
  assert.equal(waivers.length, 1);
  assert.deepEqual(waivers[0].waive, latest.findings.map(f => f.id));
  assert.ok(keys.every(key => waivers[0].effect.includes(key)));
  assert.doesNotThrow(() => parseDecision({ report: formatFindings(latest.findings), choices }));
});

test('all six historical reviews preserve the complete findings', async () => {
  const lines = await readFile(new URL('./fixtures/foreman-0161-review-events.jsonl', import.meta.url), 'utf8');
  const rounds = reviewRounds(lines.trim().split('\n').map(line => JSON.parse(line)), 'review');
  assert.deepEqual(rounds.map(r => r.findings.length), [3, 3, 1, 2, 1, 5]);
  assert.equal(stalled(rounds), false);
  assert.ok(rounds[5].findings.every(f => f.file && f.priority));
  assert.match(rounds[5].findings[1].text, /the unsaved choice disappears/);
  assert.equal(formatFindings([...rounds[5].findings, ...rounds[3].findings]).split('\n').length, 7);
});

test('only repeated real findings count toward a stalled review', () => {
  const missing = 'The reviewer must agree with U3: moved test';
  assert.equal(stalled(reviewRounds([round(missing), round(missing)], 'review')), false);
  assert.equal(stalled(reviewRounds([round('First defect'), round('Different defect')], 'review')), false);
  assert.equal(stalled(reviewRounds([round('First defect', missing), round('First defect')], 'review')), true);
});

test('review decisions offer a waiver per scan finding and omit P1-only when it clears nothing', () => {
  const second = 'W-123abc Fewer assertions: test/other.test.ts — assert.equal(value, 1)';
  const urgent = { text: 'Urgent finding', priority: 'P1' } as const;
  const [scanOnly, mixed, p1AndScan, p1Only] = reviewRounds([
    round(scan, second), round(scan, 'Ordinary finding'), round(scan, urgent), round(urgent),
  ], 'review');
  const choices = reviewDecisionChoices(scanOnly);
  assert.deepEqual(choices.slice(0, 2).map(c => [c.label, c.waive]), [
    ['Waive this finding: W-fb3a5c Test removed', [scanOnly.findings[0].id]],
    ['Waive this finding: W-123abc Fewer assertions', [scanOnly.findings[1].id]],
  ]);
  assert.match(choices[0].effect, /no longer blocks this task\. No follow-up task is filed\./);
  for (const blocked of [scanOnly, p1AndScan, p1Only]) {
    assert.ok(!reviewDecisionChoices(blocked).some(c => c.label === 'Fix only the P1s'));
  }
  const p1 = reviewDecisionChoices(mixed).find(c => c.label === 'Fix only the P1s');
  assert.ok(p1);
  assert.equal(p1?.block_only, 'P1');
  assert.match(p1.effect, /Test-scan findings still need to be fixed or waived/);
});

test('a finding triggers the repeat stop on its third consecutive round only', () => {
  for (const finding of [scan, 'Ordinary finding']) {
    const rounds = reviewRounds([round('Earlier issue'), ...[1, 2, 3, 4].map(i => round(finding, 'Other issue ' + i))], 'review');
    assert.ok(!stalled(rounds.slice(0, 4)));
    assert.deepEqual(rounds.map((_, i) => repeatedThrice(rounds.slice(0, i + 1))), [false, false, false, true, false]);
    assert.ok(repeatedThrice(rounds.slice(1, 4)));
  }
});

test('choose applies review choice scope and rejects choices that need a follow-up', () => {
  const [latest] = reviewRounds([round(scan, 'Ordinary finding')], 'review');
  const task: Task = {
    id: 'trial-0001', project: 'trial', title: 'Review decision', state: 'decision', source: 'direct',
    size: 'small', agent: 'codex', model: '', budget: { tokens: 100, minutes: 10 }, steps: ['code', 'check'],
    created: '', updated: '', request: '', plan: '', result: '', owner_notes: '', attachments: [],
    needs_you: true, needs_you_reason: '', decision: { gate: 'review', report: '', choices: reviewDecisionChoices(latest) },
  };
  const [waiver, p1, accept, split] = task.decision!.choices;
  const waived = transition(task, 'choose', waiver.label);
  assert.ok(waived.ok);
  assert.deepEqual(waived.task.review_scope, { review: { waived: [latest.findings[0].id] } });
  assert.equal(waived.task.state, 'queued');
  assert.equal(waived.task.links, undefined);
  assert.equal(waived.task.worker, undefined);
  const legacy = { ...task, decision: { ...task.decision!, choices: [{ label: p1.label, effect: p1.effect }] } };
  for (const decisionTask of [task, legacy]) {
    const scoped = transition(decisionTask, 'choose', p1.label + ' — ' + p1.effect);
    assert.ok(scoped.ok);
    assert.deepEqual(scoped.task.review_scope, { review: { block_only: 'P1' } });
  }
  for (const [choice, message] of [[split, /untick them/], [accept, /file the follow-up and send accept-anyway/]] as const) {
    const result = transition(task, 'choose', choice.label);
    assert.ok(!result.ok);
    assert.equal(result.error.code, 'INVALID_ACTION');
    assert.match(result.error.message, message);
  }
  const [sharedKey] = reviewRounds([round(...['First case', 'Second case'].map(name =>
    'W-123abc Fewer assertions: test/example.test.ts (' + name + ') — assert.equal(value, 1)'))], 'review');
  const sharedTask = { ...task, decision: { ...task.decision!, choices: reviewDecisionChoices(sharedKey) } };
  const second = sharedTask.decision.choices[1];
  assert.equal(transition(sharedTask, 'choose', second.label).ok, false);
  const selected = transition(sharedTask, 'choose', second.label + ' — ' + second.effect);
  assert.ok(selected.ok);
  assert.deepEqual(selected.task.review_scope, { review: { waived: [sharedKey.findings[1].id] } });
});

test('a committed review waiver resumes checks with the saved result unless the owner adds an instruction', () => {
  const [latest] = reviewRounds([round(scan, 'W-222bbb Test skipped or restricted: other.test.js — test.skip')], 'review');
  const choices = reviewDecisionChoices(latest);
  const [waiver] = choices;
  const result = { summary: 'Saved work', how_to_test: '', learned: [], check_steps: [], watch_for: [] };
  const task: Task = {
    id: 'trial-0001', project: 'trial', title: 'Review decision', state: 'decision', source: 'direct',
    size: 'small', agent: 'codex', model: '', budget: { tokens: 100, minutes: 10 }, steps: ['code', 'check'],
    created: '', updated: '', request: '', plan: '', result: '', owner_notes: '', attachments: [],
    needs_you: true, needs_you_reason: '', decision: { gate: 'review', report: '', choices },
    worker: { epoch: 'old', spent_ms: 100, tokens: 100, result },
    gates: [{ key: 'review', name: 'Adversarial review', why: 'Requested review', status: 'failed', detail: '', rounds: 2, commit: 'saved-head' }],
  };
  const resumed = transition(task, 'choose', waiver.label);
  assert.ok(resumed.ok);
  assert.equal(resumed.task.worker?.result, result);
  assert.notEqual(resumed.task.worker.epoch, task.worker!.epoch);
  assert.equal(resumed.task.gates?.[0].status, 'failed');
  assert.equal(resumed.task.gates?.[0].rounds, 1);
  assert.deepEqual(resumed.task.review_scope?.review?.waived, waiver.waive);

  const instructed = transition(task, 'choose', waiver.label + '\nAdd a comment.', { waive: waiver.waive });
  assert.ok(instructed.ok);
  assert.equal(instructed.task.worker, undefined);
  assert.match(instructed.task.request, /Add a comment\./);
  assert.deepEqual(instructed.task.review_scope, resumed.task.review_scope);
});

test('fix checks distinguish changed lines, previous findings, priority and owner scope', () => {
  const raw = [
    { text: 'unchanged line', file: 'a:3', previous: 99 }, { text: 'changed line', file: 'a:7' },
    { text: 'severe', priority: 'P1' }, { text: 'existing', priority: 'P1', preexisting: true },
    { text: 'improvement', priority: 'P3' }, { text: 'restated', previous: 1 },
  ];
  const items = normalizeReview({ blocking: raw, notes: [] }).blocking;
  const previous = normalizeReview({ blocking: ['original'], notes: [] }).blocking;
  const delta = changedLines('diff --git a/a b/a\n+++ b/a\n@@ -7 +7 @@');
  const later = classify(items, previous, delta, false);
  assert.deepEqual(later.blocking.map(f => f.text), ['changed line', 'severe', 'restated']);
  assert.equal(later.notes[0].previous, undefined);
  assert.equal(later.blocking[2].id, previous[0].id);
  assert.deepEqual(classify(items, previous, delta, true).notes.map(f => f.text), ['existing', 'improvement']);
  assert.deepEqual(classify(items, previous, delta, false, [items[2].id], 'P1').blocking, []);
});

test('adversarial fix reviews only block on old findings or explained serious faults on fix lines', () => {
  const explanation = 'The fix removed the write guard on this line, allowing overwrites that the original code prevented.';
  const items = normalizeReview({ blocking: [
    { text: 'Still open', previous: 1 },
    { text: 'Minor issue on the fix line', file: 'a:7', priority: 'P2' },
    { text: 'Serious unrelated issue', file: 'a:3', priority: 'P1', introduced_by_fix: explanation },
    { text: 'Unexplained serious issue', file: 'a:7', priority: 'P1' },
    { text: 'Unverified location', file: 'b:7', priority: 'P1', introduced_by_fix: explanation },
    { text: 'Fix can overwrite data', file: 'a:7', priority: 'P1', introduced_by_fix: explanation },
  ], notes: [] }).blocking;
  const previous = normalizeReview({ blocking: ['Original'], notes: [] }).blocking;
  const delta = changedLines('diff --git a/a b/a\n+++ b/a\n@@ -7 +7 @@');
  const result = classify(items, previous, delta, false, [], undefined, [], true);
  assert.deepEqual(result.blocking.map(f => f.text), [items[0].text, items[5].text]);
  assert.deepEqual(result.notes, items.slice(1, 5));
  assert.ok(formatFindings(result.blocking).includes(explanation));
});

test('fix checks keep P2s with missing locations or changed file-only references blocking', () => {
  const items = normalizeReview({ blocking: [
    { priority: 'P2', text: 'file only', file: 'a' },
    { priority: 'P2', text: 'no file' },
    { priority: 'P2', text: 'outside the deletion', file: 'a:12' },
    { priority: 'P2', text: 'overlaps the deletion anchor', file: 'a:6–8' },
    { priority: 'P2', text: 'deleted file', file: 'gone:1' },
    { priority: 'P2', text: 'unlocated file only', file: 'b' },
  ], notes: [] }).blocking;
  const delta = changedLines('diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -8 +7,0 @@\n-check()\n' +
    'diff --git a/gone b/gone\n--- a/gone\n+++ /dev/null\n@@ -1 +0,0 @@\n-check()');
  assert.deepEqual(delta.get('a'), [[7, 7]]);
  assert.deepEqual(classify(items, [], delta, false), { blocking: [items[0], items[1], items[3], items[4], items[5]], notes: [items[2]] });
});

test('fix checks keep P2s with ambiguous references blocking', () => {
  const references = ['src/x.ts:12, src/y.ts:3', 'src/x.ts:12 and :40', 'src/x.ts (line 12)', 'a:7,9', 'src/z.ts (line 12)'];
  const items = normalizeReview({ blocking: references.map(file => ({ priority: 'P2', text: 'new defect', file })), notes: [] }).blocking;
  const delta = changedLines('diff --git a/src/x.ts b/src/x.ts\n+++ b/src/x.ts\n@@ -12 +12 @@');
  assert.deepEqual(classify(items, [], delta, false), { blocking: items, notes: [] });
});

test('fix checks resolve review paths and keep unlocated P2s blocking', () => {
  const worktree = '/worktrees/task';
  const references = [
    `${worktree}/src/x.ts:12`, 'b/src/x.ts:12', 'SRC/x.ts:3', 'src/y.ts:3', `${worktree}-other/src/x.ts:3`,
    `${worktree}/src/x.ts:3`, 'a/src/x.ts:3', './b/src/x.ts:3',
  ];
  const items = normalizeReview({ blocking: references.map(file => ({ priority: 'P2', text: 'new defect', file })), notes: [] }).blocking;
  const delta = changedLines('diff --git a/src/x.ts b/src/x.ts\n+++ b/src/x.ts\n@@ -12 +12 @@');
  assert.deepEqual(classify(items, [], delta, false, [], undefined, [worktree]), { blocking: items.slice(0, 5), notes: items.slice(5) });
});
