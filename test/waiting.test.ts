import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './context-fixture.ts';
import { atomicWrite } from '../src/core/files.ts';
import { saveProposal, type Proposal } from '../src/core/proposals.ts';
import { waitingItems, dueNotices } from '../src/server/waiting.ts';

test('open proposals have distinct waiting periods and only an available update needs the owner', async t => {
  const { store } = await fixture(t);
  const now = new Date('2026-11-23T12:00:00Z');
  async function proposal(id: string, kind: Proposal['kind'], age: number) {
    await saveProposal(store, { id, project: 'trial', kind, status: 'open', created: new Date(+now - age * 86400000).toISOString(),
      title: 'Review ' + id, path: '', before: null, after: '', why: '' });
  }
  await proposal('a', 'rule-add', 3);
  await proposal('b', 'rule-add', 1);
  await proposal('c', 'skill-new', 1);
  const update = { state: 'available', project: 'trial', current: 'abc123', message: 'An update is ready', at: now.toISOString() };
  const path = await store.path('self-update.json');
  await atomicWrite(path, JSON.stringify(update));
  const items = await waitingItems(store, 'trial', now);
  assert.deepEqual(items.map(i => i.id).sort(), ['proposal:trial:a', 'proposal:trial:c', 'self-update:abc123']);
  assert.deepEqual(dueNotices(items, {}, now).map(n => [n.item.kind, n.phase]), [['rules', 'reminder'], ['self-update', 'ready']]);
  await atomicWrite(path, JSON.stringify({ ...update, state: 'applied' }));
  assert.ok(!(await waitingItems(store, 'trial', now)).some(i => i.kind === 'self-update'));
});
