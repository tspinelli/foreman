import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexFixPrompt, codexFixSession, codexFixTokens, removeCodexFixSessions } from '../src/worker/codex-fix.ts';
import type { RunReceipt } from '../src/core/types.ts';

const saved: RunReceipt = {
  run: 1, agent: 'codex', model: 'model', effort_requested: 'low', step: 'code',
  started: '2026-12-20', ended: '2026-12-20', exit: 0, tokens: { input: 0, cached: 0, output: 0 },
  commits: [], session_id: '11111111-2222-3333-4444-555555555555', codex_resumable: true,
};

test('Codex fixes resume matching coding threads and send only fix context', () => {
  assert.equal(codexFixSession([saved, { ...saved, step: 'review' }, { ...saved, instructions_only: true, codex_resumable: undefined }], saved), saved.session_id);
  for (const changed of [{ agent: 'claude' as const }, { model: 'other' }, { effort_requested: 'high' as const }]) {
    assert.equal(codexFixSession([saved], { ...saved, ...changed }), undefined);
    assert.equal(codexFixSession([saved, { ...saved, ...changed }], saved), undefined);
  }
  assert.equal(codexFixSession([{ ...saved, session_id: '' }], saved), undefined);
  assert.equal(codexFixSession([{ ...saved, codex_resumable: undefined }], saved), undefined);
  const prompt = codexFixPrompt('Fix this assertion.\nDiff against the base commit:\nlarge diff');
  assert.match(prompt, /Fix this assertion/);
  assert.doesNotMatch(prompt, /large diff/);
});

test('finished tasks remove only their saved Codex rollouts', async t => {
  const home = await mkdtemp(join(tmpdir(), 'foreman-codex-fix-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dir = join(home, 'sessions', '2026', '12', '20');
  await mkdir(dir, { recursive: true });
  const owned = `rollout-2026-12-20T00-00-00-${saved.session_id}.jsonl`;
  const other = 'rollout-2026-12-20T00-00-00-11111111-2222-3333-4444-555555555556.jsonl';
  await writeFile(join(dir, owned), '');
  await writeFile(join(dir, other), '');
  await removeCodexFixSessions([saved], home);
  assert.deepEqual(await readdir(dir), [other]);
});

test('each Codex fix records its own input and cached share across two resumes and a fresh fallback', async () => {
  const { EventParser } = await import('../src/worker/runner.ts');
  const code = { ...saved, tokens: { input: 1000, cached: 900, output: 50 } };
  const runs = [code];
  for (const [session, input, cached, output, expected, share] of [
    [code.session_id, 1100, 920, 55, { input: 100, cached: 20, output: 5 }, '20.0'],
    [code.session_id, 1300, 1020, 63, { input: 200, cached: 100, output: 8 }, '50.0'],
    ['fresh', 50, 10, 2, { input: 50, cached: 10, output: 2 }, '20.0'],
  ] as const) {
    const parser = new EventParser('codex');
    parser.push({ type: 'thread.started', thread_id: session });
    parser.push({ type: 'turn.completed', usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output } });
    const tokens = codexFixTokens(runs, code.session_id, parser.sessionId, parser.tokens);
    assert.deepEqual(tokens, expected);
    assert.equal((100 * tokens.cached / tokens.input).toFixed(1), share);
    runs.push({ ...code, run: runs.length + 1, session_id: session, tokens });
  }
});
