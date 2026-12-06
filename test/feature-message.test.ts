import assert from 'node:assert/strict';
import test from 'node:test';
import { cleanFeatureMessage } from '../src/worker/feature-message.ts';

test('the feature draft removes identifiers and duplicate area lines', () => {
  assert.equal(cleanFeatureMessage({ subject: 'Offline maps [HELP-32]', lines: [
    'Maps: restore saved regions (ibird-react-0075)', 'Maps: restore saved regions',
  ] }), 'Offline maps\n\n- Maps: restore saved regions');
});

test('the feature draft rejects malformed or oversized messages', () => {
  for (const raw of [null, {}, { lines: ['Area'] }, { subject: 'x', lines: 1 }, { subject: 'x'.repeat(101), lines: ['Area'] },
    { subject: 'x', lines: ['[HELP-32]'] },
    { subject: 'x', lines: ['y'.repeat(596)] }]) assert.equal(cleanFeatureMessage(raw), undefined);
});

test('a feature draft of exactly 600 characters fits', () => {
  assert.equal(cleanFeatureMessage({ subject: 'x', lines: ['y'.repeat(595)] })?.length, 600);
});
