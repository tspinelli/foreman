import test from 'node:test';
import assert from 'node:assert/strict';
import type { ForemanStore, Project, Task } from '../src/core/index.ts';
import { actionLabel } from '../src/integrations/telegram-presentation.ts';
import { taskButtons } from '../src/worker/chat-context.ts';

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
