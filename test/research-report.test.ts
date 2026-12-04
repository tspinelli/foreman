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

test('research notes distinguish observed results from reading and flag unexplained high-priority findings', async () => {
  const { renderResearch } = await import('../src/core/research.ts');
  const { researchReport } = await import('../src/core/validation.ts');
  const finding = { title: 'Reply lost', detail: 'The note can repeat.', sources: [{ title: 'Code', path: 'sync.js' }] };
  const report = {
    question: 'Is retry safe?', short_answer: 'It can duplicate a line.', recommendation: 'Handle lost replies.',
    options: [], uncertain: [], flags: [], proposals: [], probe_files: ['lost-reply.js'],
    findings: [
      { ...finding, severity: 'P1', evidence: 'ran', ran: 'node lost-reply.js printed two identical lines.', not_run: null },
      { ...finding, severity: 'P2', evidence: 'read', ran: '', not_run: 'The check requires a device.' },
      { ...finding, severity: 'P1', evidence: 'read', ran: null, not_run: null },
      { ...finding, severity: 'P3', evidence: 'read' },
    ],
  };
  const parsed = researchReport(report);
  assert.deepEqual(parsed.flags, ['Finding 3 (P1) gives no reason a probe was not run.']);
  const note = renderResearch(parsed, { date: '2026-12-03', model: 'fixture', task: 'trial-0001' });
  assert.match(note, /Ran and saw: node lost-reply\.js printed two identical lines\./);
  assert.match(note, /Read only\. Not run because The check requires a device\./);
  assert.match(note, /## Probe files left out\n- lost-reply\.js/);
  assert.throws(() => researchReport({ ...report, findings: [{ ...finding, evidence: 'ran' }] }), /findings\[1\]\.ran/);
  for (const ran of ['', '   ', null]) {
    assert.throws(() => researchReport({ ...report, findings: [{ ...finding, evidence: 'ran', ran }] }), /findings\[1\]\.ran/);
  }
});
