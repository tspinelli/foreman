import assert from 'node:assert/strict';
import test from 'node:test';
import { batchWait, clearBatch, markBatch, narrowBatch } from '../src/worker/landing-bisect.ts';

const failure = (count: number) => ({ gate: 'tests', command: 'test', exit: 1, output: `FAIL at prefix ${count}` });
const passed = { checked: true, test_ms: 42 };

for (const culprit of [0, 1, 3]) test(`narrowing finds member ${culprit + 1} in at most two prefix checks`, async () => {
  const probes: number[] = [];
  const result = await narrowBatch(4, async count => {
    probes.push(count);
    return count > culprit ? { ...passed, failure: failure(count) } : passed;
  }, failure(4));
  assert.deepEqual(result, { index: culprit, failure: failure(culprit + 1), passed: culprit ? passed : undefined });
  assert.ok(probes.length <= 2 && probes.every(count => count > 0 && count < 4));
  if (culprit) assert.ok(probes.includes(culprit));
  if (culprit < 3) assert.ok(probes.includes(culprit + 1));
});

test('narrowing finds a tested flip point even if another member fixes a failure', async () => {
  const reds = new Set([2, 4]);
  const probes = new Set([4]);
  const result = await narrowBatch(4, async count => {
    probes.add(count);
    return reds.has(count) ? { ...passed, failure: failure(count) } : passed;
  }, failure(4));
  assert.deepEqual(result, { index: 1, failure: failure(2), passed });
  assert.ok(probes.has(1) && probes.has(2));
});

test('a prefix that could not be checked supplies no evidence against a member', async () => {
  assert.equal(await narrowBatch(4, async () => undefined, failure(4)), undefined);
});

test('the batch wait describes current members and clears when the batch finishes', t => {
  const ids = ['trial-0001', 'trial-0002', 'trial-0003'];
  t.after(() => clearBatch(ids));
  const [first, second, third] = ids.map(id => ({ id, state: 'landing' as const }));
  markBatch(ids);
  assert.equal(batchWait(first), 'Landing with 2 other tasks');
  assert.equal(batchWait(second), 'Landing with 2 other tasks');
  assert.equal(batchWait({ ...first, state: 'done' }), undefined);
  assert.equal(batchWait({ id: 'trial-0004', state: 'landing' }), undefined);
  clearBatch([third.id]);
  markBatch([first.id, second.id]);
  assert.equal(batchWait(second), 'Landing with 1 other task');
  assert.equal(batchWait(third), undefined);
  clearBatch(ids);
  assert.equal(batchWait(first), undefined);
});
