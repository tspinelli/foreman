import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { changedLines, classify, formatFindings, normalizeReview, reviewRounds, stalled } from '../src/core/review-rounds.ts';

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
  const round = (...blocking: string[]) => ({
    type: 'gate-finished', t: '', text: '',
    data: { gate: 'review', findings: normalizeReview({ blocking, notes: [] }).blocking },
  });
  const missing = 'The reviewer must agree with U3: moved test';
  assert.equal(stalled(reviewRounds([round(missing), round(missing)], 'review')), false);
  assert.equal(stalled(reviewRounds([round('First defect'), round('Different defect')], 'review')), false);
  assert.equal(stalled(reviewRounds([round('First defect', missing), round('First defect')], 'review')), true);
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
