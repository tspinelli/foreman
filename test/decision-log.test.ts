import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { backfillTask, withheldWords } from '../scripts/backfill-decisions.ts';
import { prepareTaskContext } from '../src/core/context.ts';
import { appendDecisions, captureDecisions, decisionsIndex, formatDecision, listDecisions } from '../src/core/decision-log.ts';
import { makeAsk } from '../src/core/owner-asks.ts';
import type { Task, TaskEvent } from '../src/core/types.ts';
import { promptFor } from '../src/worker/prompts.ts';
import { fixture } from './context-fixture.ts';

const date = '2026-12-11T10:00:00.000Z';
const decision = {
  headline: 'Which note should readers see?', report: 'Choose how notes appear.',
  choices: [{ label: 'Show Drafts', effect: 'Give context.' }, { label: 'Hide Drafts', effect: 'Reduce noise.' }],
};

test('live choose records the selected option and skips gates, waivers and screenshots', async t => {
  const { store } = await fixture(t);
  captureDecisions(store);
  const task = await store.createTask('trial', { title: 'Notes for person@example.invalid', request: '' });
  const choose = async (value: NonNullable<Task['decision']>, answer: string) => {
    await store.updateTask(task.id, current => ({ ...current, state: 'decision', decision: value }));
    assert.ok((await store.transition(task.id, 'choose', answer)).ok);
  };
  await choose(decision, 'Show Drafts — Give context.');
  await choose({ ...decision, gate: 'tests' }, 'Show Drafts');
  await choose(decision, 'Waive these 2 test-scan findings');
  await choose(decision, 'Approve without screenshots');
  const entries = await listDecisions(store, 'trial');
  assert.equal(entries.length, 1);
  assert.equal(entries[0].task, task.id);
  assert.equal(entries[0].decided, 'Chose "Show Drafts".');
  assert.equal(entries[0].why, decision.headline);
  assert.equal(entries[0].rejected, '"Hide Drafts"');
  assert.equal(entries[0].title, 'Notes for [blanked]');
});

test('owner feedback and plan approvals are recorded and the index omits replaced titles within both caps', async t => {
  const { store } = await fixture(t);
  captureDecisions(store);
  const task = await store.createTask('trial', { title: 'Original plan', request: '' });
  const plan = '## Outcome\nSave drafts.\n\n## Rejected\n- Publish immediately\n\n## Checks\n- Save a draft';
  const set = (state: Task['state']) => store.updateTask(task.id, current => ({ ...current, state, plan }));
  await set('plan-ready');
  assert.ok((await store.transition(task.id, 'change-plan', 'Keep drafts private. Call +1 (415) 555-0123.')).ok);
  await set('plan-ready');
  assert.ok((await store.transition(task.id, 'approve-later')).ok);
  await set('ready');
  assert.ok((await store.transition(task.id, 'request-changes', 'Fix the label.')).ok);
  const [sent, approved, changed] = await listDecisions(store, 'trial');
  assert.equal(changed.why, 'Keep drafts private. Call [blanked].');
  assert.equal(approved.rejected, 'Publish immediately');
  assert.equal(sent.decided, 'Sent the work back');

  const filename = await store.path('projects', 'trial', 'decisions.md');
  const original = await readFile(filename, 'utf8');
  await appendDecisions(store, 'trial', [{ date, decided: 'Keep drafts only', replaces: changed.id }]);
  assert.ok((await readFile(filename, 'utf8')).endsWith(original));
  assert.doesNotMatch(await decisionsIndex(store, 'trial'), new RegExp(`- ${changed.id} `));
  const short = Array.from({ length: 24 }, (_, index) => ({ date, decided: 'Decision ' + index }));
  await appendDecisions(store, 'trial', short);
  const titles = async () => (await decisionsIndex(store, 'trial')).trim().split('\n').slice(1);
  assert.equal((await titles()).length, 20);
  await appendDecisions(store, 'trial', Array.from({ length: 6 }, () => ({ date, decided: 'word '.repeat(55) + 'end' })));
  assert.ok((await titles()).length < 20);
  assert.ok((await titles()).join('\n').length <= 1500);
});

test('the prompt reads the fixed copied log even when notes or the durable log change', async t => {
  const { store, repo } = await fixture(t);
  const project = await store.getProject('trial');
  const task = { ...await store.createTask('trial', { title: 'Decision context', request: 'Read decisions.md' }), worktree: repo };
  await store.writeNote('trial', 'decisions.md', '# Project note\n');
  const notes = join(repo, '.foreman', 'context', 'notes'), copied = join(notes, 'decisions', 'log.md');
  const promptWithLog = async (step: 'plan' | 'code' | 'fix') => {
    const prompt = await promptFor(store, project, task, step);
    assert.ok(prompt.includes(`read the full entry in ${copied} when relevant`));
    return prompt;
  };
  assert.doesNotMatch(await promptFor(store, project, task, 'plan'), /Decisions index \(owner decisions/);
  await appendDecisions(store, 'trial', [{ date, decided: 'Keep the old guide' }]);
  await assert.rejects(readFile(copied), { code: 'ENOENT' });
  assert.match(await promptWithLog('plan'), /- D1 .*Keep the old guide/);
  await prepareTaskContext(store, project, task, repo);
  assert.equal(await readFile(join(notes, 'decisions.md'), 'utf8'), '# Project note\n');
  assert.match(await readFile(copied, 'utf8'), /Decided: Keep the old guide/);
  await store.writeNote('trial', 'decision-log.md', '# Other note\n');
  await store.writeNote('trial', 'decisions.md', '# Edited project note\n');
  await appendDecisions(store, 'trial', [{ date, decided: 'Newer live decision' }]);
  assert.doesNotMatch(await readFile(copied, 'utf8'), /Newer live decision/);
  assert.match(await promptWithLog('code'), /- D2 .*Newer live decision/);
  assert.doesNotMatch(await promptFor(store, project, task, 'fix', 'FOREMAN_MERGE_RESOLVE'), /Decisions index \(owner decisions/);
  await prepareTaskContext(store, project, task, repo, []);
  await assert.rejects(readFile(copied), { code: 'ENOENT' });
  assert.match(await promptWithLog('fix'), /- D2 .*Newer live decision/);
  await prepareTaskContext(store, project, task, repo);
  assert.match(await readFile(copied, 'utf8'), /Decided: Newer live decision/);
  assert.equal(await readFile(join(notes, 'decisions.md'), 'utf8'), '# Edited project note\n');
});

test('historical names at the start of a reason or in a label are withheld outside Foreman', async t => {
  const { store } = await fixture(t);
  const project = await store.getProject('trial');
  const task = { id: 'trial-0001', title: 'Show or Hide Drafts' };
  const withhold = withheldWords(project, [task]);
  const events = [event('plan-started', { from: 'plan-ready', to: 'planning', note: 'Alice requested this change' })];
  const result = backfillTask(task, events, withhold);
  assert.equal(result.entries.length, 1);
  const output = formatDecision(result.entries[0], 'D1');
  assert.match(output, /Why: \(withheld at backfill, see task\)/);
  assert.doesNotMatch(output, /Alice/);
  const acronym = backfillTask(task, [event('plan-started', { from: 'plan-ready', to: 'planning', note: 'requested by ACME' })], withhold);
  const acronymOutput = formatDecision(acronym.entries[0], 'D1');
  assert.match(acronymOutput, /Why: \(withheld at backfill, see task\)/);
  assert.doesNotMatch(acronymOutput, /ACME/);
  assert.equal(withhold('ask MWG first'), true);
  assert.equal(withhold('Show Drafts'), false);
  assert.equal(withhold('Show Drafts for Alice'), true);
});

const event = (type: string, data: TaskEvent['data']): TaskEvent => ({ type, text: type, t: date, data });

test('historical choice classification uses the answered event and its own trigger, preserving recorded wording', () => {
  const task = { id: 'foreman-0001', title: 'Show or hide drafts' };
  const ask = makeAsk('decide', { decision } as Task, '', { head: '', base: '', dirty: false });
  const trigger = event('run-finished', {}), decisionNeeded = { from: 'running', to: 'decision', ask };
  const chosen = event('decided', { from: 'decision', to: 'queued', note: 'Show Drafts — Give context.', owner_note: 'Keep the context visible.' });
  const scan = (dto: TaskEvent['data'], previous = trigger, answer = chosen) => backfillTask(task,
    [event('gate-finished', { gate: 'tests' }), previous, event('decision-needed', dto), answer], () => false);
  const result = scan(decisionNeeded);
  assert.deepEqual(result.entries, [{ task: task.id, title: task.title, date, decided: 'Chose "Show Drafts".',
    why: 'Keep the context visible.', rejected: '(not recorded)' }]);
  assert.equal(scan(decisionNeeded, trigger, event('decided', { note: 'show Drafts' })).entries[0].decided, 'Chose "show Drafts".');
  assert.equal(scan(decisionNeeded, trigger, event('decided', { note: 'show Drafts' })).entries[0].why, '');
  const free = scan(decisionNeeded, trigger, event('decided', { note: 'Show only one draft at a time.' })).entries[0];
  assert.equal(free.decided, 'Answered in their own words.');
  assert.equal(free.why, 'Show only one draft at a time.');
  for (const routine of [scan({ ...decisionNeeded, from: 'checking' }), scan(decisionNeeded, event('gate-finished', { gate: 'tests' }))]) {
    assert.deepEqual(routine, { entries: [], ambiguous: [], routine: 1 });
  }
  for (const ambiguous of [scan({ ...decisionNeeded, ask: undefined }), scan({ ...decisionNeeded, from: undefined }),
    scan(decisionNeeded, event('review-finished', {}))]) {
    assert.deepEqual(ambiguous, { entries: [], ambiguous: ['Ambiguous, not written: foreman-0001 2026-12-11 Show Drafts — Give context.'], routine: 0 });
  }
});
