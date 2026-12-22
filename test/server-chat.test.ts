import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './server-fixture.ts';
import { chatSuggestions } from '../src/server/chat-suggestions.ts';

test('task options create one follow-up task with the source plan', async t => {
  const { store, json } = await fixture(t);
  const { task } = (await json('/api/projects/ibird-react/tasks', 'POST', { title: 'Audit answer', request: 'Give options' })).data;
  await store.updateTask(task.id, t => ({ ...t, state: 'done', plan: '# Options\nImplement the answer.', options: [{ title: 'Fix answer (recommended)', request: 'Return 42', size: 'medium' }] }));
  const path = `/api/tasks/${task.id}/option-task`;
  const created = await json(path, 'POST', { index: 0 });
  assert.equal(created.status, 200);
  const child = created.data.task;
  assert.equal(child.title, 'Fix answer (recommended)');
  assert.equal(child.state, 'inbox');
  assert.equal(child.size, 'medium');
  assert.equal(child.request, `Return 42\n\nChosen option from: Audit answer (${task.id})`);
  assert.equal((await store.readAttachment(child.id, 'options-source-plan.md')).toString(), '# Options\nImplement the answer.');
  assert.equal((await store.getTask(task.id)).options![0].task, child.id);
  assert.equal((await json(path, 'POST', { index: 0 })).status, 409);
});

test('chat images, suggestions and task amendments use stored owner actions', async t => {
  const { store, json, fetch, base } = await fixture(t);
  const sent = await json('/api/projects/ibird-react/chat', 'POST', { text: '', attachments: [{ name: 'screen.png', base64: Buffer.from('image bytes').toString('base64') }] });
  assert.equal(sent.status, 200);
  assert.equal(await (await fetch(base + sent.data.message.attachments[0].url)).text(), 'image bytes');
  assert.equal((await json('/api/projects/ibird-react/chat', 'POST', { text: '', attachments: [{ name: 'script.js', base64: '' }] })).status, 400);
  await store.saveChat('project', 'ibird-react', { id: 'suggestion', t: new Date().toISOString(), role: 'agent', text: 'Suggested work', state: 'answered', suggestions: [{ type: 'task', title: 'From chat', request: 'Keep the context.' }, { type: 'project-setting', changes: { setup: 'unsafe command' } }, { type: 'project-setting', changes: { gates: { tests: 'unsafe command' } } }] });
  const route = '/api/projects/ibird-react/chat/suggestions/suggestion/';
  const applied = await json(route + '0', 'POST', {});
  assert.equal(applied.status, 200);
  assert.equal(applied.data.message.suggestions[0].done, applied.data.task.id);
  assert.equal(applied.data.task.project, 'ibird-react');
  assert.equal((await json(route + '0', 'POST', {})).status, 409);
  assert.equal((await json(route + '1', 'POST', {})).status, 400);
  assert.equal((await json(route + '2', 'POST', {})).status, 400);
  await store.saveChat('project', 'ibird-react', { id: 'disabled-skills', t: new Date().toISOString(), role: 'agent', text: 'Disable a skill', state: 'answered', suggestions: [{ type: 'project-setting', changes: { disabled_skills: ['check-build'] } }] });
  const disabledBefore = (await store.getProject('ibird-react')).disabled_skills;
  const disabled = await json('/api/projects/ibird-react/chat/suggestions/disabled-skills/0', 'POST', {});
  assert.equal(disabled.status, 400);
  assert.match(disabled.data.error, /Chat cannot change/);
  assert.deepEqual((await store.getProject('ibird-react')).disabled_skills, disabledBefore);
  assert.equal((await store.readChat('project', 'ibird-react')).find(m => m.id === 'disabled-skills')!.suggestions![0].done, undefined);
  const id = applied.data.task.id;
  const amended = await json(`/api/tasks/${id}/amend`, 'POST', { text: 'Also check images.' });
  assert.equal(amended.data.task.request, 'Keep the context.\n\nAdded from chat:\nAlso check images.');
  const image = await json(`/api/tasks/${id}/chat`, 'POST', { attachments: [{ name: 'task.webp', base64: 'aGk=' }] });
  assert.equal(image.status, 200);
  assert.equal(await (await fetch(base + image.data.message.attachments[0].url)).text(), 'hi');
  assert.equal((await store.getTask(id)).attachments.length, 1);
  await store.saveChat('project', 'ibird-react', { ...sent.data.message, state: 'answered' });
  const converted = await json('/api/projects/ibird-react/chat/task', 'POST', { title: 'Keep image' });
  assert.equal(converted.data.task.attachments.length, 1);
});


test('the repair button on a failed project chat reply creates a task that can prepare its copy', async t => {
  const { store, json } = await fixture(t, undefined, { inMemory: true });
  const project = 'ibird-react';
  const title = 'Add a .gitignore with node_modules/ and .next/';
  const request = 'Add /node_modules/ and /.next/ to the root .gitignore and verify Git ignores both folders.';
  await store.saveChat('project', project, {
    id: 'preparation-failed', t: new Date().toISOString(), role: 'agent', state: 'failed',
    text: 'This project has no .gitignore, so Git could pick up node_modules/ and .next/.',
    repair_ignored_output: ['node_modules/', '.next/'], suggestions: [{ type: 'task', title, request }],
  });

  const base = `/api/projects/${project}/chat`;
  assert.equal((await json(`${base}/task`, 'POST', {})).status, 409);
  const { message } = await store.sendChat('project', project, 'Please update the homepage.');
  await store.saveChat('project', project, { ...message, state: 'failed' });
  await store.saveChat('project', project, {
    id: 'old-failure', t: message.t, role: 'agent', state: 'answered', text: 'Could not answer: Could not get the project ready.',
  });
  await store.saveChat('project', project, {
    id: 'answer', t: message.t, role: 'agent', state: 'answered', text: 'The homepage uses the shared layout.',
  });
  const converted = await json(`${base}/task`, 'POST', {});
  assert.equal(converted.status, 200);
  assert.equal(converted.data.task.title, message.text);
  assert.equal(converted.data.task.request, `you: ${message.text}\n\nagent: The homepage uses the shared layout.`);

  const repaired = await json(`${base}/suggestions/preparation-failed/0`, 'POST', {});
  assert.equal(repaired.status, 200);
  assert.equal(repaired.data.task.title, title);
  assert.equal(repaired.data.task.request, request);
  assert.deepEqual((await store.getTask(repaired.data.task.id)).repair_ignored_output, ['node_modules/', '.next/']);
  assert.equal(repaired.data.message.suggestions[0].done, repaired.data.task.id);
});

test('dependent chat suggestions require the earlier task and save its id', async t => {
  const { store, json } = await fixture(t);
  const suggestions = chatSuggestions([
    { type: 'task', title: 'Prepare', request: 'Prepare the materials.' },
    { type: 'task', title: 'Assemble', request: 'Use the prepared materials.', after: [0] },
  ], 'project');
  await store.saveChat('project', 'ibird-react', { id: 'sequence', t: new Date().toISOString(), role: 'agent', text: 'Two tasks', state: 'answered', suggestions });
  const route = '/api/projects/ibird-react/chat/suggestions/sequence/';
  const blocked = await json(route + '1', 'POST', {});
  assert.equal(blocked.status, 409);
  assert.match(blocked.data.error, /Create “Prepare” first/);
  const first = await json(route + '0', 'POST', {});
  const second = await json(route + '1', 'POST', {});
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual((await store.getTask(second.data.task.id)).after, [first.data.task.id]);
});

test('chat suggestions preserve destinations and create only in the suggested or current project on apply', async t => {
  const { store, json } = await fixture(t);
  await store.writeProject({ ...await store.getProject('ibird-react'), id: 'other', name: 'Other' });
  const suggestion = { type: 'task' as const, title: 'Elsewhere', request: 'Work for the other project.', project: 'other', reason: 'This belongs to the other project.' };
  assert.deepEqual(chatSuggestions([suggestion], 'project'), [suggestion]);
  assert.deepEqual(chatSuggestions([{ ...suggestion, project: '../other', reason: 'x'.repeat(501) }], 'project'), [{ type: 'task', title: suggestion.title, request: suggestion.request }]);
  for (const type of ['task', 'research'] as const) {
    const before = (await store.listTasks()).length;
    await store.saveChat('project', 'ibird-react', { id: type, t: new Date().toISOString(), role: 'agent', text: 'Suggested destination', state: 'answered', suggestions: chatSuggestions([{ ...suggestion, type }, { ...suggestion, type }, { ...suggestion, type, project: 'missing' }], 'project') });
    const route = `/api/projects/ibird-react/chat/suggestions/${type}/`;
    assert.deepEqual((await store.readChat('project', 'ibird-react')).find(m => m.id === type)!.suggestions![0], { ...suggestion, type });
    assert.equal((await store.listTasks()).length, before);
    assert.equal((await json(route + '0', 'POST', { project: 'unrelated' })).status, 400);
    assert.equal((await json(route + '2', 'POST', {})).status, 404);
    assert.equal((await store.listTasks()).length, before);
    const applied = await json(route + '0', 'POST', {});
    assert.equal(applied.status, 200);
    assert.equal(applied.data.task.project, 'other');
    if (type === 'research') assert.equal(applied.data.task.kind, 'research');
    assert.equal(applied.data.message.suggestions[0].reason, suggestion.reason);
    const kept = await json(route + '1', 'POST', { project: 'ibird-react' });
    assert.equal(kept.status, 200);
    assert.equal(kept.data.task.project, 'ibird-react');
  }
});
