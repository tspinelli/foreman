import assert from 'node:assert/strict';
import test from 'node:test';
import { orderedBacklog, queueTabs, selectionBar } from '../src/ui/page-tickets.js';
import { backlogHtml } from '../src/ui/backlog-rows.js';

test('the work tabs and shared selection bar show counts, modes and destinations', () => {
  assert.match(queueTabs('backlog', 3, 2), /aria-pressed="true">Backlog \(3\)/);
  assert.match(queueTabs('jira', 3, 2), /aria-pressed="true">From Jira \(2\)/);
  const model = { count: 3, mode: 'ordered', feature: 'new', features: [{ branch: 'feature/search', name: 'Search' }], name: 'Recent birds', jiraCount: 1, autoPlan: false, busy: false, base: 'main' };
  assert.equal(selectionBar({ ...model, count: 0 }), '');
  const bar = selectionBar(model);
  assert.match(bar, /3 picked/);
  assert.match(bar, /value="ordered" selected/);
  assert.match(bar, /All at once/);
  assert.match(bar, /Plan them together as a batch/);
  assert.match(bar, /Project base \(main\)/);
  assert.match(bar, /value="feature\/search">Search/);
  assert.match(bar, /New feature name/);
  assert.match(bar, /class="primary"[^>]*>Start these/);

  const saved = { backlog: true, state: 'inbox', created: '2026-11-27' };
  const large = { ...saved, id: 'large', title: 'Large', size: 'large', rank: 1 };
  const waiting = { ...saved, id: 'waiting', title: 'Dependent', size: 'small', rank: 2, after: ['large'] };
  const small = { ...saved, id: 'small', title: 'Small', size: 'small', rank: 3 };
  const backlog = orderedBacklog([large, waiting, small]);
  assert.deepEqual(backlog.map(task => task.id), ['small', 'large', 'waiting']);
  const reordered = orderedBacklog([{ ...large, rank: 0, backlog_ordered: true }, waiting, small]);
  assert.deepEqual(reordered.map(task => task.id), ['large', 'waiting', 'small']);
  const rows = backlogHtml(backlog, { batchPicks: new Set(['large']), busy: false }, new Set(), { esc: String, visible: [large] });
  assert.match(rows, /draggable="true"/);
  assert.match(rows, /data-batch-pick="large"[^>]*checked/);
  assert.match(rows, /data-backlog-move="1"/, 'filtered rows retain their full backlog positions');
});
