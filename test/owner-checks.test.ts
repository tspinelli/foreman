import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ownerChecks } from '../src/core/owner-checks.ts';

test('owner check text caps both lists and gives test copy setup once', () => {
  const screen = 'On your screen: On a test copy (Try it), open the board and see all columns.';
  assert.equal(ownerChecks({
    check_steps: [
      screen,
      'Needs a device check: ' + screen,
      'On a test copy (Try it), open a task and see its title.',
      'Open Notes and see the latest entry.',
      'An extra check.',
      'Proof: 1 changed test fails on the base and passes with the change.',
    ],
    watch_for: ['Task links still open.', 'Notes still save.', 'An extra watch item.'],
  }), [
    'How to check it:',
    '1. Proof: 1 changed test fails on the base and passes with the change.',
    '2. ' + screen,
    '3. On a test copy (Try it), open a task and see its title.',
    '4. Open Notes and see the latest entry.',
    '',
    'Also watch for:',
    '- Task links still open.',
    '- Notes still save.',
    '',
    'To start a test copy, open the task and choose Try it.',
  ].join('\n'));
  assert.equal(ownerChecks({ check_steps: ['Nothing to look at. The owner check text test covers this.'] }),
    'How to check it:\n1. Nothing to look at. The owner check text test covers this.');
});
