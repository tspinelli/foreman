import assert from 'node:assert/strict';
import test from 'node:test';
import { orderedBacklog, queueTabs, selectionBar, tickets } from '../src/ui/page-tickets.js';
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
  assert.deepEqual(jiraDoneHint({ ...ticket, waiting: true, keep_open: true }), {
    text: 'Foreman leaves HELP-52 open for this task.', update: false,
  });
  assert.deepEqual(jiraDoneHint({ ...ticket, status: ticket.done_status, keep_open: true, pending: 'Check the connection.' }), {
    text: 'Foreman leaves HELP-52 open for this task. Jira build note failed: Check the connection.', update: true,
  });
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

test('Backlog and Jira restores the chosen tab per project and loads Jira tickets on entry', async t => {
  const values = new Map<string, string>();
  let blocked = false, connected = true;
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() {
    if (blocked) throw new Error('Storage is blocked');
    return { getItem: (key: string) => values.get(key), setItem: (key: string, value: string) => values.set(key, value) };
  } });
  t.after(() => { if (original) Object.defineProperty(globalThis, 'localStorage', original); else Reflect.deleteProperty(globalThis, 'localStorage'); });

  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url);
    if (url.endsWith('/connections')) return Response.json({ jira: { configured: connected } });
    if (url.endsWith('/jira/tickets')) return Response.json({ tickets: [{ key: 'HELP-1' }] });
    return Response.json({ project: { name: 'Demo', jira: url.includes('/no-keys?') ? {} : { project: 'HELP' } }, tasks: [] });
  });
  async function open(p: string, importDrafts = {}) {
    const buttons = ['backlog', 'jira'].map(queueTab => ({ dataset: { queueTab }, onclick() {} }));
    const ui: any = {
      view: { querySelector: () => ({}), querySelectorAll: () => buttons },
      patch() {}, rememberDependencies: async () => {}, store: { overview: {} }, unreadFor: () => 0,
    };
    let loading: Promise<void> | undefined;
    const page: any = { ...tickets, ui, p, apiPath: '/api/projects/' + p, tab: 'backlog', data: null, importDrafts,
      picked: new Set(), batchPicks: new Set(), paintBar() {}, paintRows() {},
      loadTickets() { loading = tickets.loadTickets.call(this); } };
    ui.current = page;
    await page.refresh();
    await loading;
    return { page, buttons };
  }

  const first = await open('demo');
  assert.equal(first.page.tab, 'backlog');
  first.buttons[1].onclick();
  calls.length = 0;
  const restored = await open('demo');
  assert.equal(restored.page.tab, 'jira');
  assert.ok(calls.includes('/api/projects/demo/jira/tickets'));
  assert.deepEqual(restored.page.tickets, [{ key: 'HELP-1' }]);
  assert.equal((await open('other')).page.tab, 'backlog');
  connected = false;
  assert.equal((await open('demo')).page.tab, 'backlog');
  connected = true;
  restored.buttons[0].onclick();
  assert.equal((await open('demo')).page.tab, 'backlog');
  assert.equal((await open('demo', { 'HELP-1': {} })).page.tab, 'jira');
  const noKeys = await open('no-keys');
  noKeys.buttons[1].onclick();
  assert.equal((await open('no-keys')).page.tab, 'backlog');
  blocked = true;
  const unavailable = await open('demo');
  assert.equal(unavailable.page.tab, 'backlog');
  unavailable.buttons[1].onclick();
  assert.equal(unavailable.page.tab, 'jira');
});

test('Work on this only reads the Jira ticket and opens an editable request', async t => {
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options?: RequestInit) => {
    calls.push((options?.method || 'GET') + ' ' + url);
    if (url.endsWith('/import')) return Response.json({ task: { id: 'demo-0002' } });
    return Response.json({ title: 'Scrolling', request: 'Steps\n\n## Comments\n\nSam: Fix it' });
  });
  let click!: () => Promise<void>, html = '';
  const form: any = { dataset: { jiraEdit: 'HELP-57' }, elements: [], querySelector: () => ({}) };
  const rows = { querySelector: () => null, querySelectorAll: (selector: string) => selector === '[data-import]' ? [{ dataset: { import: 'HELP-57' } }]
    : selector === '[data-jira-edit]' ? [form] : [] };
  const page: any = { ...tickets, p: 'demo', apiPath: '/api/projects/demo', tab: 'jira', query: '', picked: new Set(),
    tickets: [{ key: 'HELP-57', title: 'Scrolling' }], data: { project: { jira: { project: 'HELP' } } },
    importDrafts: {}, ticketData: { 'HELP-57': { title: 'Old', request: 'Old' } }, saveImports() {}, paint() { this.paintTickets(); },
    ui: { view: { querySelector: () => rows }, jiraKeys: () => ['HELP'], bind: (_: unknown, type: string, fn: typeof click) => { click = fn; },
      patch: (_: unknown, markup: string) => { html = markup; } } };
  page.ui.current = page;
  page.paintTickets();
  await click();
  assert.deepEqual(calls, ['GET /api/projects/demo/jira/tickets/HELP-57']);
  assert.match(html, /value="Scrolling"[\s\S]*Sam: Fix it[\s\S]*Your note[\s\S]*Start work[\s\S]*Cancel/);

  page.importDrafts = {};
  page.backlog = [];
  page.ui.go = (path: string) => calls.push(path);
  const ticket = page.tickets[0];
  Object.assign(ticket, { task_id: 'demo-0001', task_state: 'done', status: 'Open', can_work_again: true });
  page.paintTickets();
  assert.match(html, /href="\/t\/demo-0001">Open task[\s\S]*Work on this again/);
  assert.doesNotMatch(html, /data-tgroup|data-pick=/);
  await click();
  assert.match(html, /Sam: Fix it[\s\S]*Start work/);
  assert.doesNotMatch(html, /already has a task/);
  await form.onsubmit({ preventDefault() {} });
  assert.deepEqual(calls.slice(1), ['GET /api/projects/demo/jira/tickets/HELP-57', 'POST /api/projects/demo/jira/tickets/HELP-57/import', '/t/demo-0002']);
  Object.assign(ticket, { task_id: 'demo-0002', task_state: 'inbox', can_work_again: false });
  page.paintTickets();
  assert.match(html, /href="\/t\/demo-0002">Open task/);
  assert.doesNotMatch(html, /Work on this/);
});

test('Jira draft survives repaint and refresh, guards reload and remains recoverable until Cancel', t => {
  const key = 'HELP-57', cancel: any = {};
  const form: any = { dataset: { jiraEdit: key }, querySelector: () => cancel };
  const rows = { querySelector: () => null, querySelectorAll: (s: string) => s === '[data-jira-edit]' ? [form] : [] };
  let html = '', saved = '';
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: { setItem(_: string, value: string) { saved = value; } } });
  t.after(() => { if (original) Object.defineProperty(globalThis, 'sessionStorage', original); else Reflect.deleteProperty(globalThis, 'sessionStorage'); });
  const page: any = { ...tickets, tickets: [{ key }], query: '', picked: new Set(), backlog: [], data: { project: { jira: { project: 'HELP' } } },
    importDrafts: { [key]: { title: 'Title', request: 'Text', note: '' } },
    ui: { view: { querySelector: () => rows }, jiraKeys: () => ['HELP'], patch: (_: unknown, markup: string) => { html = markup; } } };
  page.ui.current = page;
  page.paintTickets();
  form.oninput({ target: { name: 'note', value: 'My instructions' } });
  const stale = { ...page, importDrafts: {} };
  stale.saveImports();
  page.importDrafts = JSON.parse(saved);
  page.paintTickets();
  assert.match(html, /My instructions/);
  assert.doesNotMatch(html, /data-pick=/);
  assert.ok(page.hasDraft());
  page.tickets[0].task_id = 'demo-0001';
  page.paintTickets();
  assert.match(html, /My instructions[\s\S]*already has a task/);
  page.tickets = [];
  page.paintTickets();
  assert.match(html, /My instructions[\s\S]*missing from the list/);
  cancel.onclick();
  assert.equal(page.hasDraft(), false);
  assert.equal(saved, '{}');
  assert.doesNotMatch(html, /data-jira-edit/);
});

test('Picking several Jira checkboxes starts the selection without opening an editor', async t => {
  const keys = ['HELP-1', 'HELP-2'];
  const picks: any[] = keys.map(pick => ({ dataset: { pick }, checked: true, hasAttribute: () => false }));
  const rows = { querySelector: () => null, querySelectorAll: (s: string) => s === '[data-pick]' ? picks : [] };
  const calls: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    calls.push([url, JSON.parse(String(options.body)).jira]);
    return Response.json({ tasks: [{}, {}] });
  });
  const page: any = { ...tickets, apiPath: '/api/projects/demo', tickets: keys.map(key => ({ key })), query: '',
    picked: new Set(), batchPicks: new Set(), data: { project: { jira: { project: 'HELP' } } },
    importDrafts: {}, paintBar() {}, paint() { this.paintTickets(); }, refresh() {},
    ui: { view: { querySelector: () => rows }, jiraKeys: () => ['HELP'], patch: (_: unknown, html: string) => assert.doesNotMatch(html, /data-jira-edit/) } };
  page.ui.current = page;
  page.paintTickets();
  for (const pick of picks) pick.onchange();
  await page.startSelection({ jira: [...page.picked] });
  assert.deepEqual(calls, [['/api/projects/demo/start-selection', keys]]);
  page.importDrafts[keys[0]] = { edited: true };
  await page.startSelection({ jira: keys });
  assert.equal(calls.length, 1);
  assert.match(page.actionError, /cancel its draft/);
});
