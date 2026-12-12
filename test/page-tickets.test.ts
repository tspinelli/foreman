import assert from 'node:assert/strict';
import test from 'node:test';
import { orderedBacklog, queueTabs, selectionBar } from '../src/ui/page-tickets.js';
import { backlogHtml } from '../src/ui/backlog-rows.js';
import { jiraDoneHint } from '../src/ui/view-helpers.js';

test('jiraDoneHint words waiting, failed, reopened and unconfirmed tickets', () => {
  const ticket = { key: 'HELP-52', status: 'Open', done_status: 'Pending on reporter' };
  assert.deepEqual(jiraDoneHint({ ...ticket, waiting: true }), {
    text: 'HELP-52 shows Open in Jira. Foreman moves it to Pending on reporter when the next release build is cut, so it is waiting for the next release build.', update: false,
  });
  assert.deepEqual(jiraDoneHint({ ...ticket, pending: 'Jira offers no move', waiting: true }), {
    text: 'Jira update failed: Jira offers no move', update: true,
  });
  assert.deepEqual(jiraDoneHint({ ...ticket, moved: 'Pending on reporter', build: '9' }), {
    text: 'HELP-52 was moved to Pending on reporter for build 9 and has been reopened in Jira since (now Open). Foreman will not move it again by itself.', update: true,
  });
  assert.deepEqual(jiraDoneHint(ticket), {
    text: 'HELP-52 shows Open in Jira, not Pending on reporter. Foreman has no confirmed move for this ticket.', update: true,
  });
  assert.equal(jiraDoneHint({ ...ticket, status: 'Pending on reporter' }), null);
});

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
  assert.match(bar, /class="primary"[^>]*>Start 3 selected/);

  const saved = { backlog: true, state: 'inbox', created: '2026-11-27' };
  const large = { ...saved, id: 'large', title: 'Large', size: 'large', rank: 1 };
  const waiting = { ...saved, id: 'waiting', title: 'Dependent', size: 'small', rank: 2, after: ['large'] };
  const small = { ...saved, id: 'small', title: 'Small', size: 'small', rank: 3 };
  const backlog = orderedBacklog([large, waiting, small]);
  assert.deepEqual(backlog.map(task => task.id), ['small', 'large', 'waiting']);
  const reordered = orderedBacklog([{ ...large, rank: 0, backlog_ordered: true }, waiting, small]);
  assert.deepEqual(reordered.map(task => task.id), ['large', 'waiting', 'small']);
  const rows = backlogHtml(backlog, { batchPicks: new Set(['large']), busy: false }, new Set(), { esc: String, visible: [large] });
  assert.match(rows, /<button type="button" data-backlog-start="large"[^>]*>Start<\/button>/);
  assert.match(rows, /draggable="true"/);
  assert.match(rows, /data-batch-pick="large"[^>]*checked/);
  assert.match(rows, /data-backlog-move="1"/, 'filtered rows retain their full backlog positions');
});
