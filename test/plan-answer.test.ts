import assert from 'node:assert/strict';
import test from 'node:test';
import type { TaskEvent } from '../src/core/types.ts';
import { planSentBack, planWithRetry } from '../src/worker/plan-answer.ts';
import { checkPackagePlan, MissingPackageFact, packagePlanningNote } from '../src/worker/package-recovery.ts';

test('package recovery stops with the planner’s numbered steps and question or a legacy question', () => {
  const fact = 'Verify published sqlite3 package metadata';
  const question = 'Which version do you want to use?';
  assert.match(packagePlanningNote(fact), /structured questions/);
  for (const item of [question, { question, steps: ['Open Settings.', 'Tap About.'], reason: 'No matching registry record.' }]) {
    assert.throws(() => checkPackagePlan({ questions: [item] }, fact), error => {
      assert.ok(error instanceof MissingPackageFact);
      assert.equal(error.message, typeof item === 'string' ? question : '1. Open Settings. 2. Tap About. ' + question);
      return true;
    });
  }
});

test('planning retries a directory entry and accepts the corrected file list', async () => {
  const draft = { outcome: 'code', size: 'small', steps: ['code'], plan_markdown: 'Add help.', done_when: 'Help opens.' };
  const corrected = { ...draft, files: ['client/public/help/index.html'], areas: { 'client/public/help/index.html': ['Help index'] } };
  const prompts: string[] = [];
  const reasons: string[] = [];
  const plan = planWithRetry(async extra => {
    prompts.push(extra);
    return prompts.length === 1 ? { ...draft, files: ['client/public/help/'] } : corrected;
  }, async reason => { reasons.push(reason); });

  assert.deepEqual(await plan('Keep the help in the app.'), corrected);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /Keep the help in the app\.[\s\S]*omit directory entries/);
  assert.deepEqual(reasons, ['The planner returned invalid project-relative files.']);
});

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
