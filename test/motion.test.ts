import assert from 'node:assert/strict';
import test from 'node:test';
import { cueFor, splitNumber, tickText } from '../src/ui/motion.js';

const changes = [
  { kind: 'check', before: 'running', after: 'passed', cue: 'just-passed' },
  { kind: 'turn', before: false, after: true, cue: 'just-turned' },
  { kind: 'needs', before: undefined, after: true, cue: 'just-in' },
  { kind: 'activity', before: undefined, after: true, cue: 'just-in' },
  { kind: 'saved', before: false, after: true, cue: 'just-in' },
  { kind: 'land', before: 'Merging and pushing', after: 'Done', cue: 'just-landed' },
  { kind: 'count', before: '1', after: '2', cue: 'roll' },
  { kind: 'state', before: 'Working', after: 'Checking the work', cue: 'roll' },
  { kind: 'state', before: 'Plan', after: 'Build', cue: 'roll' },
  { kind: 'tile', before: '8K', after: '12K', periodChanged: true, cue: 'roll' },
  { kind: 'trend', before: 'M0 2 L1 1', after: 'M0 2 L1 4', cue: 'grow' },
  { kind: 'bar', before: undefined, after: 'height:20%', cue: 'grow' },
];
const normal = { quiet: false, reduced: false };

test('live cues require a change in the corresponding value', () => {
  for (const change of changes) {
    assert.equal(cueFor(change, normal), change.cue, change.kind);
    assert.equal(cueFor({ ...change, before: change.after }, normal), '', change.kind);
  }
  for (const change of [
    { kind: 'check', before: 'next', after: 'passed' },
    { kind: 'check', before: 'running', after: 'failed' },
    { kind: 'land', before: undefined, after: 'Done' },
    { kind: 'land', before: 'Working', after: 'Done (code not landed)' },
    { kind: 'tile', before: '$2', after: '$3', periodChanged: false },
    { kind: 'turn', before: true, after: false },
  ]) assert.equal(cueFor(change, normal), '');
});

test('the page-open quiet window suppresses every cue', () => {
  for (const change of changes) {
    for (const reduced of [false, true]) {
      assert.equal(cueFor(change, { quiet: true, reduced }), '', change.kind);
    }
  }
});

test('reduced motion preserves only the owner-turn outline', () => {
  for (const change of changes) {
    assert.equal(cueFor(change, { quiet: false, reduced: true }), change.kind === 'turn' ? 'just-turned' : '', change.kind);
  }
});

test('elapsed seconds and count-up figures keep their displayed units', () => {
  assert.equal(tickText(-1), '0 s');
  assert.equal(tickText(59999), '59 s');
  assert.equal(tickText(60000), '1 min 0 s');
  assert.equal(tickText(3667000), '1 h 1 min 7 s');
  for (const [text, prefix, value, suffix, decimals] of [
    ['2.15K', '', 2.15, 'K', 2], ['-$1,020', '-$', 1020, '', 0],
    ['1.20%', '', 1.2, '%', 2], ['9 min', '', 9, ' min', 0],
  ] as const) assert.deepEqual(splitNumber(text), { prefix, value, suffix, decimals });
  assert.equal(splitNumber('under 1 s'), null);
  assert.equal(splitNumber('—'), null);
});
