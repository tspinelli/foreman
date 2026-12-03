import assert from 'node:assert/strict';
import test from 'node:test';
import { researchWithRetry } from '../src/worker/second-opinion.ts';

test('an invalid research report gets one retry and a second invalid report names its field', async () => {
  const report = {
    question: 'How does this work?', short_answer: 'Read the source.', recommendation: 'Start here.',
    findings: [{ title: 'Source', detail: 'The code shows how it works.', sources: [{ title: 'Code', path: 'example.js' }] }],
    options: [], uncertain: [], flags: [], proposals: [],
  };
  const invalidSources = { ...report, findings: [...report.findings, { ...report.findings[0], sources: undefined }] };
  let runs = 0;
  const recovered = await researchWithRetry(async () => ++runs === 1 ? invalidSources : report);
  assert.deepEqual(recovered, report);
  assert.equal(runs, 2);

  runs = 0;
  await assert.rejects(researchWithRetry(async () => ++runs === 1 ? { ...report, question: '' } : invalidSources),
    { message: 'The research report has missing or invalid fields: findings[2].sources.' });
  assert.equal(runs, 2);

  runs = 0;
  await assert.rejects(researchWithRetry(async () => { runs++; throw new Error('The agent stopped.'); }), /The agent stopped/);
  assert.equal(runs, 1);
});
