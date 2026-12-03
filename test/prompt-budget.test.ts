import assert from 'node:assert/strict';
import test from 'node:test';
import { stuckReason } from '../src/core/stuck-reasons.ts';
import type { Project, Task } from '../src/core/types.ts';
import { agentError, fitDiff, fitReviewPrompt, PROMPT_LIMIT_CHARS, PromptTooLarge, RESERVE_CHARS } from '../src/worker/prompt-budget.ts';
import { EventParser } from '../src/worker/runner.ts';

const patch = (file: string, line: string) => `diff --git a/${file} b/${file}\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n+${line}\n`;

test('large diffs keep finding files first and summarise the rest within the limit', () => {
  const small = patch('small.ts', 'keep this whole');
  const large = patch('large.ts', 'x'.repeat(100_000));
  const caches = Array.from({ length: 60 }, (_, i) => patch(`tsx-501/cache-${i}`, 'c'.repeat(20_000))).join('');
  const diff = caches + large + small;
  const result = fitDiff(diff, 12_000, ['large.ts', 'small.ts']);
  assert.ok(result.text.length <= 12_000);
  assert.ok(result.text.startsWith(small));
  assert.match(result.text, /large\.ts[\s\S]*cut here; open the file in the task copy/);
  assert.match(result.text, /tsx-501\/cache-0 \+1 -0, full change left out/);
  assert.deepEqual({ summarised: result.summarised, total: result.total }, { summarised: 61, total: 62 });

  const folded = fitDiff(diff, 150, ['small.ts']);
  assert.ok(folded.text.length <= 150);
  assert.match(folded.text, /61 more files changed, \+61 -0, left out/);
  assert.ok(fitDiff(diff, 1, ['small.ts']).text.length <= 1);
  assert.deepEqual(fitDiff(small, small.length, []), { text: small, summarised: 0, total: 1 });
});

test('the whole review including its round diff and reserve fits the prompt budget', () => {
  const fixed = 150_000;
  const whole = patch('whole.ts', 'x'.repeat(400_000));
  const round = patch('round.ts', 'y'.repeat(200_000));
  const result = fitReviewPrompt({ fixed, whole, round, keep: [], rounds: 4 });
  assert.ok(fixed + result.whole.length + result.round.length + RESERVE_CHARS <= PROMPT_LIMIT_CHARS);
  assert.ok(result.whole.length && result.round.length);

  const small = patch('small.ts', 'small');
  const extra = patch('extra.ts', 'x'.repeat(60_000));
  assert.equal(fitReviewPrompt({ fixed, whole: extra, round: small, keep: [], rounds: 4 }).whole, extra);
  assert.throws(() => fitReviewPrompt({ fixed: PROMPT_LIMIT_CHARS, whole, round, keep: [], rounds: 4 }), (error: unknown) => {
    assert.ok(error instanceof PromptTooLarge);
    assert.equal(stuckReason(error.message).key, 'too-large');
    assert.match(error.message, /1 files, 4 fix rounds/);
    return true;
  });
});

test('Claude retry notices do not make a successful result look like a failure', () => {
  const parser = new EventParser('claude');
  for (let i = 0; i < 3; i++) parser.push({ type: 'system', subtype: 'api_retry', error: 'unknown' });
  parser.push({ type: 'result', subtype: 'success', is_error: false, result: '{"blocking":[]}' });
  assert.equal(parser.error, '');
  assert.equal(parser.final, '{"blocking":[]}');
});

test('provider context errors suggest splitting the task and other failures retain their message', async () => {
  const task = { gates: [{ rounds: 1 }, { rounds: 2 }] } as Task;
  const project = {} as Project;
  const signal = new AbortController().signal;
  const parser = new EventParser('claude');
  parser.push({ type: 'result', is_error: true, result: 'Prompt is too long' });
  const outcome = { exit: 1, parser };
  for (const message of [parser.error, 'prompt_too_long', 'context_length_exceeded', 'Input exceeds the context window']) {
    parser.error = message;
    const error = await agentError(outcome, task, project, signal);
    assert.ok(error instanceof PromptTooLarge, message);
    assert.match(error.message, /This task has grown too large for one agent: 0 files, 3 fix rounds\. Suggested action: Split this task/);
  }
  parser.error = 'Process failed';
  assert.deepEqual(await agentError(outcome, task, project, signal), new Error('Process failed'));
});
