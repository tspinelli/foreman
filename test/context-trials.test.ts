import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceContextTrial, assignContextLists, contextTrialReport, contextTrialState, type ContextSample } from '../src/core/context-trials.ts';
import { decideProposal, listProposals } from '../src/core/proposals.ts';
import { promptFor } from '../src/worker/prompts.ts';
import { fixture } from './context-fixture.ts';

function samples(withCount: number, withoutCount: number, otherCost = 10): ContextSample[] {
  return Array.from({ length: withCount + withoutCount }, (_, i) => {
    const withList = i < withCount;
    return { size: 'small', assignment: { notes: withList ? 'with' : 'without' },
      exploration: withList ? 10 : otherCost, tokens: withList ? 10 : otherCost,
      minutes: withList ? 10 : otherCost, fixes: 0, stuck: 0 };
  });
}

test('trials independently draw and keep the notes and map assignments across planning and coding', async t => {
  const draws: number[] = [];
  assert.deepEqual(assignContextLists({ map: { phase: 'monitoring' } }, new Set(['notes', 'map']), n => {
    draws.push(n); return n === 5 ? 0 : 1;
  }), { notes: 'without' });
  assert.deepEqual(draws, [5]);

  const { store } = await fixture(t);
  const project = { ...await store.getProject('trial'), project_map: true };
  await store.writeProject(project);
  await store.writeNote('trial', 'layout.md', '# Verify a layout');
  await store.writeNote('trial', 'map/checks.md', '# Verify a layout');
  const task = await store.createTask('trial', { title: 'Verify a layout', request: 'Verify a layout' });
  assert.equal(task.context_trial?.map, undefined);
  assert.equal((await contextTrialState(store, 'trial')).map?.phase, 'trial');
  const assigned = await store.updateTask(task.id, latest => ({ ...latest, context_trial: { notes: 'without', map: 'with' } }));
  assert.deepEqual((await store.getTask(task.id)).context_trial, assigned.context_trial);
  for (const step of ['plan', 'code'] as const) {
    const withBoth = await promptFor(store, project, { ...assigned, context_trial: { notes: 'with', map: 'with' } }, step);
    assert.match(withBoth, /^layout\.md:/m);
    assert.match(withBoth, /^map\/checks\.md:/m);
    const withoutNotes = await promptFor(store, project, assigned, step);
    assert.doesNotMatch(withoutNotes, /^layout\.md:/m);
    assert.match(withoutNotes, /^map\/checks\.md:/m);
    assert.match(withoutNotes, /Fallback rule\./);
  }
});

test('context trials keep collecting when a large gap is within the spread of task costs', () => {
  const noisy = samples(15, 15).map((sample, i) => {
    const cost = i % 15 % 2 ? 100 : 10;
    return { ...sample, exploration: cost, tokens: cost, minutes: cost };
  });
  assert.equal(contextTrialReport('notes', noisy).verdict, null);
  // Either arm can get the outlier, so this gap is common under random assignment.
  noisy[0] = { ...noisy[0], exploration: 10000, tokens: 10000, minutes: 10000 };
  assert.equal(contextTrialReport('notes', noisy).verdict, null);
});

test('context trials need both groups and only turn off a list after owner approval', async t => {
  assert.equal(contextTrialReport('notes', samples(15, 14)).verdict, null);
  assert.equal(contextTrialReport('notes', samples(15, 15, 20)).verdict, 'helps');
  assert.equal(contextTrialReport('notes', samples(15, 15, 5)).verdict, 'worse');
  const { store } = await fixture(t);
  await advanceContextTrial(store, 'trial', 'notes', contextTrialReport('notes', samples(30, 29)));
  assert.deepEqual(await listProposals(store, 'trial'), []);
  await advanceContextTrial(store, 'trial', 'notes', contextTrialReport('notes', samples(30, 30)));
  await advanceContextTrial(store, 'trial', 'notes', contextTrialReport('notes', samples(30, 29, 5)));
  assert.deepEqual(await listProposals(store, 'trial'), []);
  const report = contextTrialReport('notes', samples(30, 30, 5));
  assert.equal(report.verdict, 'worse');
  await advanceContextTrial(store, 'trial', 'notes', report);
  await advanceContextTrial(store, 'trial', 'notes', report);
  const proposals = await listProposals(store, 'trial');
  assert.equal(proposals.length, 1);
  assert.equal((await contextTrialState(store, 'trial')).notes?.phase, 'stopped');
  assert.deepEqual(assignContextLists(await contextTrialState(store, 'trial'), new Set(['notes'])), {});
  await decideProposal(store, proposals[0].id, true);
  assert.equal((await contextTrialState(store, 'trial')).notes?.phase, 'off');
});
