import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { normalizeReview } from '../src/core/review-rounds.ts';
import { stuckReason } from '../src/core/stuck-reasons.ts';
import type { Project, ReviewRecord, RunReceipt, Task } from '../src/core/types.ts';
import { reviewFingerprint } from '../src/worker/git.ts';
import type { Context } from '../src/worker/index.ts';
import { agentError, fitDiff, fitReviewPrompt, planCheckFallback, PROMPT_LIMIT_CHARS, PromptTooLarge, RESERVE_CHARS } from '../src/worker/prompt-budget.ts';
import { promptFor } from '../src/worker/prompts.ts';
import { arbitrate, fittedDiff, noteTrimOnStart } from '../src/worker/reviews.ts';
import { EventParser } from '../src/worker/runner.ts';
import { fixGate } from '../src/worker/verify.ts';
import { fixture } from './context-fixture.ts';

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
  const omitted = ['a', 'b', 'c', 'd', 'e'].map(file => patch(file, 'x'.repeat(100))).join('');
  const plain = '5 more files changed, +5 -0, left out\n';
  const named = '5 more files changed, +5 -0, left out: a, b, c and 2 others\n';
  assert.equal(fitDiff(omitted, named.length, []).text, named);
  assert.equal(fitDiff(omitted, plain.length, []).text, plain);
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

test('a reviewer follow-up reports trimming only when the full prompt is replayed', async t => {
  const ctx = { id: 'review', reask: { session: 'reviewer', text: 'x'.repeat(2_000) } } as Context;
  const runs: RunReceipt[] = [];
  const event = t.mock.fn(async () => {});
  const host = { store: { readRuns: async () => runs }, event } as unknown as Parameters<typeof noteTrimOnStart>[0];
  const whole = patch('large.ts', 'x'.repeat(10_000));
  const fixed = PROMPT_LIMIT_CHARS - RESERVE_CHARS - whole.length;
  const fit = (extra: number) => fitReviewPrompt({ fixed: fixed + extra, whole, round: '', keep: [], rounds: 0 });
  assert.equal(fit(0).summarised, 0);
  const replay = fit(ctx.reask!.text.length);
  assert.equal(replay.summarised, 1);
  for (const fullPromptStarted of [false, true]) {
    await noteTrimOnStart(host, ctx, 'review', replay, async () => {
      runs.push({ run: runs.length + 1, step: 'review', agent: 'codex', independence: 'fresh-session', process_started: 'started' } as RunReceipt);
      if (fullPromptStarted) ctx.reask!.fullPromptStarted = true;
    });
    assert.equal(event.mock.callCount(), fullPromptStarted ? 1 : 0);
  }
});

test('a fresh review keeps the full planned diff before other files and records the trim', async t => {
  const { repo, git, store } = await fixture(t);
  const project = { ...await store.getProject('trial'), subdir: 'app' };
  const base = git('rev-parse', 'HEAD');
  await mkdir(join(repo, 'app'));
  await writeFile(join(repo, 'app', 'other.ts'), 'x'.repeat(120_000) + '\n');
  const planned = 'x'.repeat(120_000);
  await writeFile(join(repo, 'app', 'planned.ts'), `planned change\n${planned}\n`);
  git('add', '--all');
  git('commit', '-qm', 'Patch to review');
  const task = { ...await store.createTask('trial', { title: 'Review the patch', request: 'Review the planned change' }),
    base, worktree: repo, files: ['./planned.ts'] };
  const ctx = { id: task.id, controller: new AbortController() } as Context;
  const event = t.mock.fn(async (_id: string, _type: string, _text: string, _data: Record<string, unknown>) => {});
  const host = { store, event } as unknown as Parameters<typeof fittedDiff>[0];
  const runs: RunReceipt[] = [];
  t.mock.method(store, 'readRuns', async () => runs);
  const fit = () => fittedDiff(host, ctx, project, task, 'review', []);
  const original = { summarised: 0, total: 0 };
  await noteTrimOnStart(host, ctx, 'review', original, fit);
  assert.equal(event.mock.callCount(), 0);
  const diff = await noteTrimOnStart(host, ctx, 'review', original, async () => {
    const text = await fit();
    runs.push({ run: 1, step: 'review', independence: 'fresh-session', process_started: task.created } as RunReceipt);
    return text;
  });
  assert.ok(diff.includes(`+planned change\n+${planned}\n`));
  assert.deepEqual(event.mock.calls.map(call => call.arguments.slice(1)), [[
    'prompt-trimmed', 'The review was too big for one agent, so Foreman sent a short summary for 1 of 2 changed files instead of their full changes. The reviewer can still open those files.',
    { step: 'review', summarised: 1, total: 2 },
  ]]);
});

for (const step of ['fix', 'arbiter'] as const) {
  test(step === 'fix' ? 'the fix round trims its base diff' : 'the arbiter trims its current diff', async t => {
    const { repo, git, store } = await fixture(t);
    const project = { ...await store.getProject('trial'), subdir: 'app' };
    const cwd = join(repo, project.subdir);
    await mkdir(cwd);
    const base = git('rev-parse', 'HEAD');
    git('switch', '-qc', 'task');
    await writeFile(join(cwd, 'finding.ts'), 'finding change\n');
    await writeFile(join(cwd, 'planned.ts'), 'planned change\n');
    await writeFile(join(cwd, 'medium.ts'), 'm'.repeat(100_000) + '\n');
    await writeFile(join(cwd, 'large.ts'), 'x'.repeat(260_000) + '\n');
    git('add', '--all');
    git('commit', '-qm', 'Patch to review');
    const task = { ...await store.createTask('trial', { title: 'Fix the finding', request: 'Fix the flagged code' }),
      base, worktree: repo, files: ['./planned.ts'] };
    const ctx = { id: task.id, controller: new AbortController() } as Context;
    const { signal } = ctx.controller;
    const stamp = await reviewFingerprint(task, project.base, signal);
    const history = 'review context '.repeat(10_000);
    const classified = normalizeReview({ blocking: [{ file: 'finding.ts:1', text: 'Fix the defect.' }], notes: [] });
    const review: ReviewRecord = {
      id: 'review-1', step: 'review', gate: 'review', round: 1, at: task.created, agent: 'claude', model: '', effort: '',
      commit: stamp.commit, content_hash: stamp.hash, context_hash: '', result: 'failed', classified,
      findings: classified.blocking, notes: [history],
    };
    t.mock.method(store, 'readReviews', async () => [review]);
    const captured = new Error('Captured prompt');
    const event = t.mock.fn(async (_id: string, _type: string, _text: string, _data: Record<string, unknown>) => {});
    let extra = '';
    const runs: RunReceipt[] = [];
    t.mock.method(store, 'readRuns', async () => runs);
    let started = false;
    const capture = async (_ctx: Context, _project: Project, _step: string, _cwd: string, material = '') => {
      extra = material;
      if (started) {
        const receipt = step === 'fix' ? { step: 'chat', chat_step: 'code' } : { step };
        runs.push({ ...receipt, run: 1, process_started: task.created } as RunReceipt);
      }
      throw captured;
    };
    let run;
    if (step === 'fix') {
      task.worker = { epoch: 'test', spent_ms: 0, tokens: 0,
        pending_fix: { kind: 'review', gate: 'review', before_commit: stamp.commit, extra: history } };
      const host = {
        store, task: async () => task, reviewHost: () => ({ store, event, troubleshootDirectories: async () => [] }), codingResult: capture,
      } as unknown as Parameters<typeof fixGate>[0];
      run = () => fixGate(host, ctx, project, cwd);
    } else {
      const host = { store, event, agent: capture } as unknown as Parameters<typeof arbitrate>[0];
      run = () => arbitrate(host, ctx, project, task, 'review', cwd, review);
    }
    await assert.rejects(run(), captured);
    assert.equal(event.mock.callCount(), 0);
    started = true;
    await assert.rejects(run(), captured);
    assert.match(extra, step === 'fix' ? /Diff against the base commit:\n/ : /Numbered open findings:\n1\. Fix the defect\.\nCurrent diff:\n/);
    assert.ok(extra.includes(history));
    assert.match(extra, /\+finding change\n/);
    assert.match(extra, /\+planned change\n/);
    assert.match(extra, /app\/medium\.ts \+1 -0, full change left out/);
    assert.match(extra, /app\/large\.ts \+1 -0, full change left out/);
    assert.equal(event.mock.callCount(), 1);
    const [, type, text, data] = event.mock.calls[0].arguments;
    assert.equal(type, 'prompt-trimmed');
    assert.match(text, step === 'fix' ? /^The fix round / : /^The arbiter's check /);
    assert.deepEqual(data, { step, summarised: 2, total: 4 });
    const prompt = await promptFor(store, project, task, step, extra);
    assert.ok(prompt.length + RESERVE_CHARS <= PROMPT_LIMIT_CHARS);
  });
}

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

test('an oversized optional plan check explains that the original plan will carry on', () => {
  assert.equal(planCheckFallback(new PromptTooLarge('Split the task and cancel this one.')),
    ' The plan check was too long to run. Using the original plan.');
  assert.equal(planCheckFallback(new Error('Process failed.')), ' Using the original plan. Process failed.');
});
