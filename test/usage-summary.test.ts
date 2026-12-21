import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Usage } from '../src/core/types.ts';
import { EventParser } from '../src/worker/runner.ts';
import { usageReadings } from '../src/server/usage-summary.ts';

test('usage readings compare weighted cache shares and count only selected task runs', () => {
  const run = (task: string, input = 100, cached = 50, extra: Partial<Usage> = {}): Usage => ({
    task, project: 'demo', run: 1, agent: 'claude', step: 'code', model: 'default', session_id: '',
    started: '2026-12-20T00:00:00Z', ended: null, exit: null, commits: [],
    tokens: { input, cached, output: 0 }, ...extra,
  });
  const current = [
    ...Array.from({ length: 16 }, () => run('demo-0001')),
    ...Array.from({ length: 15 }, () => run('demo-0002')),
    run('demo-0003', 200, 20, { tokens: { input: 200, cached: 20, output: 0, first_request: { input: 50, cached: 10 } } }),
    run('map:demo', 50, 0, { agent: 'codex', step: 'mapping', tokens: { input: 50, cached: 0, output: 0, first_request: { input: 50, cached: 0 } } }),
    run('demo-0004'),
  ];
  const prior = run('demo-0003', 100, 90, { started: '2026-12-19T00:00:00Z' });
  const metrics = usageReadings(current, [...current, prior], Date.parse(current[0].started),
    new Set(['demo-0001', 'demo-0002', 'demo-0003', 'demo-0004']));
  assert.deepEqual(metrics.cache, [
    { agent: 'claude', step: 'code', rate: 1620 / 3400, baseline: 0.9, first: 0.2, low: true },
    { agent: 'codex', step: 'mapping', rate: 0, baseline: null, first: null, low: false },
  ]);
  assert.deepEqual(metrics.runs, { median: 8, p90: 16, above15: [{ task: 'demo-0001', project: 'demo', runs: 16 }] });
  assert.deepEqual(usageReadings([], [], -Infinity, new Set()).runs, { median: null, p90: null, above15: [] });
});

test('fresh-session cache tokens survive totals and resumed turns are excluded', () => {
  const claude = new EventParser('claude', undefined, undefined, true);
  claude.push({ type: 'assistant', message: { id: 'first', usage: {
    input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 70,
  } } });
  claude.push({ type: 'result', usage: { input_tokens: 100, cache_read_input_tokens: 500 } });
  assert.equal(claude.tokens.input, 600);
  assert.deepEqual(claude.tokens.first_request, { input: 100, cached: 70 });

  const turn = { type: 'turn.completed', usage: { input_tokens: 20, cached_input_tokens: 15 } };
  const codex = new EventParser('codex', undefined, undefined, true);
  codex.push(turn);
  codex.push(turn);
  assert.equal(codex.tokens.input, 40);
  assert.equal(codex.tokens.cached, 30);
  assert.equal(codex.tokens.first_request, undefined);
  const resumed = new EventParser('claude');
  resumed.push({ type: 'assistant', message: { usage: { input_tokens: 20 } } });
  assert.equal(resumed.tokens.first_request, undefined);
});
