import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addSampleProject } from './server-fixture.ts';
import { ForemanStore } from '../src/core/store.ts';
import { parseDecision } from '../src/core/decision.ts';
import { decisionRows, selectedAnswers, toggleDecision } from '../src/ui/decision-options.js';

const choices = ['Navigation', 'Images', 'Search'].map((label, i) => ({
  label, effect: 'Improve ' + label, action: 'code', key: 'choose-' + i, answer: label + ' — Improve ' + label,
}));

test('independent choices use checkboxes and preserve selection order, alternatives keep buttons', () => {
  const options = { taskId: 'demo-0001', busy: false, recommendation: null, esc: String };
  const single = decisionRows(choices, options);
  assert.equal(single.match(/Choose this/g)?.length, 3);
  assert.doesNotMatch(single, /checkbox/);
  const mixed = parseDecision({ multi: true, report: 'Choose improvements',
    choices: [...choices, { label: 'Leave it as is', effect: 'Keep the site unchanged', action: 'none' }] });
  assert.equal(mixed.multi, undefined);
  assert.equal(mixed.choices.at(-1)?.action, 'none');
  const multi = decisionRows(choices, { ...options, multi: true });
  assert.equal(multi.match(/type="checkbox"/g)?.length, 3);
  assert.equal(multi.match(/Do the selected/g)?.length, 1);
  const button = { dataset: {}, disabled: true };
  for (const i of [2, 0, 1]) toggleDecision({ dataset: { decision: options.taskId }, checked: true,
    value: choices[i].key, closest: () => ({ querySelector: () => button }) });
  assert.equal(button.disabled, false);
  assert.deepEqual(selectedAnswers(options.taskId, choices), [2, 0, 1].map(i => choices[i].answer));
});

test('three selected improvements resume the first and create two linked tasks waiting for it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'foreman-decision-'));
  const store = await ForemanStore.open(dir, { watch: false });
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  await addSampleProject(store, dir);
  const task = await store.createTask('ibird-react', { title: 'Review', request: 'Review the site' });
  const decision = parseDecision({ multi: true, choices, report: 'Choose improvements' });
  await store.updateTask(task.id, current => ({ ...current, state: 'decision', decision }));
  const answers = [2, 0, 1].map(i => choices[i].answer);
  const result = await store.transition(task.id, 'choose', undefined, undefined, { answers });
  assert.ok(result.ok);
  assert.equal(result.task.state, 'queued');
  assert.ok(result.task.request.endsWith(answers[0]));
  const children = (await store.listTasks(task.project)).filter(child => child.id !== task.id);
  assert.deepEqual(children.map(child => child.request).sort(), answers.slice(1).sort());
  for (const child of children) {
    assert.deepEqual(child.links, [task.id]);
    assert.deepEqual(child.after, [task.id]);
    assert.ok(!child.backlog);
  }
});
