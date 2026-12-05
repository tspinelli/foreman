import test from 'node:test';
import assert from 'node:assert/strict';
import type { ForemanStore, Project, Task } from '../src/core/index.ts';
import { taskButtons } from '../src/worker/chat-context.ts';

test('task chat lists Try again for a stuck task', async () => {
  const buttons = await taskButtons({} as ForemanStore, { state: 'stuck' } as Task, {} as Project);
  assert.deepEqual(buttons[0], { label: 'Try again', ownerOnly: false });
});
