import assert from 'node:assert/strict';
import test from 'node:test';
import type { TaskEvent } from '../src/core/types.ts';
import { planSentBack } from '../src/worker/plan-answer.ts';

test('a sent-back plan still needs replacing after the owner retries a stuck re-plan', () => {
  const event = (type: string, action: string, from: string, to: string): TaskEvent =>
    ({ t: '2026-12-05T00:00:00.000Z', type, text: '', data: { action, from, to } });
  const ready = event('plan-ready', 'plan-ready', 'planning', 'plan-ready');
  const approved = event('approved', 'approve', 'plan-ready', 'queued');
  const sentBack = event('plan-started', 'change-plan', 'plan-ready', 'planning');
  const history = [ready, sentBack, event('stuck', 'stuck', 'planning', 'stuck'), event('retried', 'retry', 'stuck', 'queued')];

  assert.equal(planSentBack(history), true);
  assert.equal(planSentBack([ready, approved]), false);
  assert.equal(planSentBack([...history, ready]), false);
  assert.equal(planSentBack([...history, approved]), false);
  assert.equal(planSentBack([...history, event('queued', 'plan-ready', 'planning', 'queued')]), false);
});
