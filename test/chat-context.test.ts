import test from 'node:test';
import assert from 'node:assert/strict';
import { stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ForemanStore, Project, Task } from '../src/core/index.ts';
import { actionLabel } from '../src/integrations/telegram-presentation.ts';
import { recordContext, taskButtons } from '../src/worker/chat-context.ts';
import { promptFor } from '../src/worker/prompts.ts';
import { fixture } from './context-fixture.ts';

test('plan, code and fix get existing task record paths and times without copying chat or Try it output', async t => {
  const { store } = await fixture(t);
  const project = await store.getProject('trial');
  const task = await store.createTask(project.id, { title: 'Check launch', request: 'Restore the last page.' });
  const dir = dirname(await store.taskFile(task.id)), root = join(store.root, 'projects', project.id);
  const chat = join(dir, 'chat.jsonl'), log = join(dir, 'try.log');
  const steps = ['plan', 'code', 'fix'] as const;
  assert.deepEqual(await recordContext(store, project, task, 'chat'), {
    prompt: ['Sources (read relevant files that exist):', ...['project.md', 'map.json', 'notes/'].map(file => join(root, file)),
      ...['task.md', 'events.jsonl', 'chat.jsonl', 'preparation.log', 'try.log', 'landing.log', 'runs/'].map(file => join(dir, file))].join('\n'),
    readDirectories: [root],
  });
  for (const step of steps) assert.doesNotMatch(await promptFor(store, project, task, step), /try\.log|chat\.jsonl/);
  await writeFile(chat, '{"text":"chat-only evidence"}\n');
  await writeFile(log, 'launch-only evidence\n');
  for (const step of steps) {
    const prompt = await promptFor(store, project, task, step);
    assert.deepEqual((await recordContext(store, project, task, step)).readDirectories, [dir]);
    for (const path of [chat, log]) assert.ok(prompt.includes(`${(await stat(path)).mtime.toISOString()}): ${path}`));
    assert.doesNotMatch(prompt, /chat-only evidence|launch-only evidence/);
    if (step === 'plan') assert.match(prompt, /read the Try it log first.*cite the line numbers.*Before returning questions.*find or paste/);
  }
  const restricted = await promptFor(store, { ...project, share_agents: { 'try.log': false } }, task, 'plan');
  assert.ok(restricted.includes(chat) && !restricted.includes(log));
});

test('task chat lists Try again for a stuck task', async () => {
  const buttons = await taskButtons({} as ForemanStore, { state: 'stuck' } as Task, {} as Project);
  assert.deepEqual(buttons[0], { label: 'Try again', ownerOnly: false });
});

test('pending plan risk makes retry an owner approval in chat and Telegram', async () => {
  const task = { state: 'stuck', plan_risk_pending: 'high' } as Task;
  const buttons = await taskButtons({} as ForemanStore, task, {} as Project);
  assert.deepEqual(buttons[0], { label: 'Approve to continue', ownerOnly: true });
  assert.equal(actionLabel(task, 'retry'), 'Approve to continue');
});
