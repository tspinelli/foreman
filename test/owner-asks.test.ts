// @related-folder src/worker/
// @related-folder src/server/
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { askActions, defaults, guard, makeAsk, ownerResponses, type AskKind, type OwnerAsk } from '../src/core/owner-asks.ts';
import { reasonKeys } from '../src/core/stuck-reasons.ts';
import { actions, transition } from '../src/core/transitions.ts';
import { ownerActions, states, type Task, type TaskEvent } from '../src/core/types.ts';

test('every transition that asks for owner attention has a named default', () => {
  const seen = new Set<string>();
  for (const action of actions) for (const state of states) for (const decision of [undefined, { headline: 'Choose', report: 'Outcome', choices: [] }]) {
    const task = { state, decision, lane: 'fast', size: 'medium', needs_you_reason: '', budget: { minutes: 1, tokens: 1 } } as Task;
    const result = transition(task, action, 'Owner note');
    if (!result.ok || !result.task.needs_you || result.task.state === 'ready' || ownerResponses.includes(action)) continue;
    assert.ok(defaults[action as AskKind], action);
    seen.add(action);
  }
  assert.deepEqual([...seen].sort(), [...askActions].sort());
  assert.deepEqual(Object.keys(defaults.stuck).sort(), [...reasonKeys].sort());
});

test('worker and server stops use the owner ask guard and the worker never answers for the owner', async () => {
  for (const dir of ['worker', 'server']) {
    const root = new URL('../src/' + dir + '/', import.meta.url);
    for (const file of await readdir(root)) {
      if (!file.endsWith('.ts')) continue;
      const source = await readFile(new URL(file, root), 'utf8');
      const directAsk = new RegExp('\\.transition\\(\\s*[^,]+,\\s*["\'](' + askActions.join('|') + ')["\']');
      assert.doesNotMatch(source, directAsk, file);
      if (dir === 'worker') {
        const ownerCall = new RegExp('(?:\\.transition|#move)\\(\\s*[^,]+,\\s*["\'](' + ownerActions.join('|') + ')["\']');
        assert.doesNotMatch(source, ownerCall, file);
      }
    }
  }
});

test('a response and a default belong to one ask on one copy', () => {
  const ask: OwnerAsk = { kind: 'decide', key: 'choose', reason: 'Choose', copy: { head: 'abc', base: 'base', dirty: false } };
  const event = (data: TaskEvent['data']) => ({ data, t: '2026-11-21', text: 'Choose', type: 'test' });
  const events = [event({ ask, to: 'decision' })];
  assert.equal(guard(events, ask).next, 'ask');
  events.push(event({ action: 'choose', from: 'decision', to: 'queued' }));
  assert.equal(guard(events, ask).next, 'checks');
  assert.equal(guard(events, { ...ask, key: 'other' }).next, 'ask');
  events.push(event({ ask: { ...ask, default: 'checks' } }));
  assert.equal(guard(events, ask).next, 'circling');
  events.push(event({ ask: { ...ask, circling: true } }));
  assert.equal(guard(events, ask).next, 'quiet');
  assert.equal(guard(events, { ...ask, copy: { ...ask.copy, head: 'changed' } }).next, 'ask');
});

test('a decision is its question and choices, and only a changed answer restarts the default', () => {
  const copy = { head: 'abc', base: 'base', dirty: false };
  const decide = (labels: string[]) => makeAsk('decide', { decision: { headline: 'Choose', report: '', choices: labels.map(label => ({ label, effect: label + ' next' })) } } as unknown as Task, '', copy);
  assert.notEqual(decide(['Keep']).key, decide(['Drop']).key);
  assert.equal(decide(['Keep', 'Drop']).key, decide(['Drop', 'Keep']).key);
  const asking = (report: string) => makeAsk('decide', { decision: { headline: 'Choose', report, choices: [{ label: 'Keep', effect: 'Keep next' }] } } as unknown as Task, '', copy);
  assert.notEqual(asking('Keep the old icon?').key, asking('Keep the old build number?').key);
  const ask = decide(['Keep', 'Drop']);
  const event = (data: TaskEvent['data']) => ({ data, t: '2026-11-21', text: '', type: 'test' });
  const events = [event({ ask, to: 'decision' }), event({ action: 'choose', note: 'Keep', from: 'decision', to: 'queued' }),
    event({ ask: { ...ask, default: 'checks' } }), event({ ask: { ...ask, circling: true } }),
    event({ action: 'choose', note: ' keep ', from: 'decision', to: 'queued' })];
  assert.equal(guard(events, ask).next, 'quiet');
  events.push(event({ ask: { ...ask, quiet: true } }), event({ action: 'choose', note: 'Drop', from: 'decision', to: 'queued' }));
  assert.equal(guard(events, ask).next, 'checks');
  assert.equal(guard(events, ask).response?.data.note, 'Drop');
});

test('a later change to the plan supersedes an earlier approval of the same plan', () => {
  const copy = { head: 'abc', base: 'base', dirty: false };
  const plan: OwnerAsk = { kind: 'plan-ready', key: 'plan-a', reason: 'Plan A', copy };
  const event = (data: TaskEvent['data']) => ({ data, t: '2026-11-21', text: '', type: 'test' });
  const events = [event({ ask: plan, to: 'plan-ready' }), event({ action: 'approve', from: 'plan-ready', to: 'queued' })];
  assert.equal(guard(events, plan).next, 'queue');
  events.push(event({ ask: { kind: 'plan-wrong', key: 'plan-a', reason: 'Plan A', copy }, to: 'plan-ready' }),
    event({ action: 'change-plan', note: 'Do not implement approach A', from: 'plan-ready', to: 'planning' }));
  assert.equal(guard(events, plan).next, 'ask');
});

test("history from before asks were recorded counts only where it saved the same stop on the same copy", async () => {
  const events = (await readFile(new URL('./fixtures/ibird-0038-events.jsonl', import.meta.url), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as TaskEvent);
  const copy = { head: 'replay', base: 'base', dirty: false };
  const stop = events.find(event => event.type === 'stuck')!.text;
  // ibird-0038's events saved no branch head or decision wording, so none of them stands in for an answer.
  assert.equal(guard(events, makeAsk('stuck', {} as Task, stop, copy)).next, 'ask');
  assert.equal(guard(events, makeAsk('plan-stale', {} as Task, '', copy)).next, 'ask');
  assert.equal(guard(events, makeAsk('decide', { decision: { headline: 'Cannot run the package manager.', report: '', choices: [] } } as unknown as Task, '', copy)).next, 'ask');
  const saved = [{ ...events[2], data: { ...events[2].data, head: 'replay' } }, events[3]];
  assert.equal(guard(saved, makeAsk('stuck', {} as Task, stop, copy)).next, 'adopt-generated');
  assert.equal(guard(saved, makeAsk('stuck', {} as Task, stop, { ...copy, head: 'moved' })).next, 'ask');
});
