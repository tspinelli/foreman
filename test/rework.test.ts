import { acceptNotice, acceptNoticeGroup, postNotice, postReviewNotice, resolveNotices, snoozeNotice, taskNotices } from '../src/core/task-notices.ts';
import { parseRulings } from '../src/core/arbitration.ts';
import test from 'node:test';
import { writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { fixture } from './context-fixture.ts';
import { circling, stuckReason } from '../src/core/stuck-reasons.ts';
import { makeAsk } from '../src/core/owner-asks.ts';
import type { ReviewRecord, Task, TaskEvent } from '../src/core/types.ts';
import { proposeStuckFixes, reworkReport, stopRecommendation } from '../src/server/rework.ts';
import { insightsHtml } from '../src/ui/insights.js';
import { boardNotices } from '../src/ui/notice-row.js';
import { postSuiteFailureNotice } from '../src/worker/suite-check.ts';

test('a recurring finding gets one fresh notice after dismissal or task creation', async t => {
  const { store } = await fixture(t);
  let newest = Date.now();
  const post = () => postNotice(store, 'trial', { title: 'Repeated failure', request: 'Evidence', backlog: true }, undefined, undefined, newest);
  await post();
  const [first] = await taskNotices(store);
  await acceptNotice(store, first.id, true);
  await post();
  assert.equal((await taskNotices(store)).length, 1);
  newest = Date.now() + 1;
  await post();
  const [second] = await taskNotices(store);
  const filed = await acceptNotice(store, second.id);
  newest = Date.parse((await taskNotices(store))[0].dismissed_at!);
  await post();
  assert.equal((await taskNotices(store)).length, 2);
  newest++;
  await Promise.all([post(), post()]);
  const [third, accepted, dismissed, ...extra] = await taskNotices(store);
  assert.deepEqual(extra, []);
  assert.equal(accepted.task, filed.task);
  assert.equal(dismissed.dismissed, true);
  assert.notEqual((await acceptNotice(store, third.id)).task, filed.task);
});

test('review tidying stays in the ruling and only a flagged user fault gets a card', async t => {
  const { store } = await fixture(t);
  const task = await store.createTask('trial', { title: 'Reviewed task', request: '' });
  const findings = ['Tidy wording', 'Save loses edits'].map(text => ({ id: text, text }));
  const rulings = parseRulings({ rulings: findings.map(({ text }, i) => ({
    finding: i + 1, kind: 'follow-up', title: text, request: text, reason: text, suggest: i === 1,
  })) }, { findings } as ReviewRecord);
  assert.equal(rulings.length, 2);
  for (const ruling of rulings) await postReviewNotice(store, 'trial', task, 'review', ruling);
  assert.deepEqual((await taskNotices(store)).map(row => row.input.title), ['Save loses edits']);
});

test('review follow-ups share one backlog task and leave dismissed rows out', async t => {
  const { store } = await fixture(t);
  const reviewed = await store.createTask('trial', { title: 'Reviewed task', request: 'Original work' });
  for (const title of ['First', 'Second', 'Third', 'Dismissed']) {
    await postNotice(store, 'trial', { title, request: title + ' request', links: [reviewed.id] },
      undefined, undefined, undefined, title === 'Second' ? undefined : {
        kind: 'review', group: reviewed.id,
        plain: { title, why: 'A masked label hides a safe link. Keep the link clickable. Rare, safe to dismiss.', action: 'Add to backlog' },
        sources: [{ id: reviewed.id, title: reviewed.title }],
      });
  }
  const html = boardNotices(await taskNotices(store)).suggestions;
  assert.match(html, /A masked label hides a safe link. Keep the link clickable. Rare, safe to dismiss./);
  assert.ok(html.includes(`<a href="/t/${reviewed.id}">Reviewed task</a>`));
  const [dismissed, anchor] = await taskNotices(store);
  await acceptNotice(store, dismissed.id, true);
  const result = await acceptNoticeGroup(store, anchor.id);
  assert.ok('task' in result);
  assert.deepEqual(await acceptNoticeGroup(store, anchor.id), result);
  const task = await store.getTask(result.task);
  assert.equal(task.title, 'Follow-ups from the review of ' + reviewed.id);
  assert.equal(task.backlog, true);
  assert.equal(task.state, 'inbox');
  assert.deepEqual(task.links, [reviewed.id]);
  assert.equal(task.request, '## Third\n\nThird request\n\n## Second\n\nSecond request\n\n## First\n\nFirst request');
  const rows = await taskNotices(store);
  assert.match(boardNotices(rows).suggestions, /Last 30 days: 3 added, 1 dismissed/);
  assert.match(boardNotices(rows, Date.now() + 31 * 86400000).suggestions, /Last 30 days: 0 added, 0 dismissed/);
  assert.equal(rows[0].task, undefined);
  assert.ok(rows.slice(1).every(row => row.task === task.id));
  assert.equal((await store.listTasks('trial')).length, 2);

  for (const title of ['Fourth', 'Fifth']) {
    await postNotice(store, 'trial', { title, request: 'Another follow-up', links: [reviewed.id] });
  }
  const [newAnchor] = await taskNotices(store);
  assert.deepEqual(await acceptNoticeGroup(store, newAnchor.id, true), { dismissed: true });
  assert.ok((await taskNotices(store)).slice(0, 2).every(row => row.dismissed && !row.task));
  assert.equal((await store.listTasks('trial')).length, 2);
});

test('the same nightly failures turn red on the second night and clear after a pass', async t => {
  const { store } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 19, 1).getTime() });
  const report = (night: string, detail: string) => postSuiteFailureNotice(store, 'trial', 'Nightly',
    { title: 'Nightly tests failed', request: detail }, detail, Date.now(), night);
  const board = async () => boardNotices(await taskNotices(store));
  const firstLocation = "\n  ---\n  location: 'test/a.test.ts:10:1'\n  ...";
  await report('2026-12-19', `not ok 1 - first${firstLocation}\nnot ok 2 - second`);
  await report('2026-12-19', `not ok 2 - second\nnot ok 3 - first${firstLocation}`);
  assert.match((await board()).suggestions, /Suggestions from Foreman <span class="hint">1<\/span>[\s\S]*Nightly tests: 2 failing/);
  assert.equal((await board()).waiting, '');
  t.mock.timers.tick(86_400_000);
  const movedReport = `not ok 2 - second\nnot ok 3 - first${firstLocation.replace(':10:1', ':14:1')}`;
  await report('2026-12-20', movedReport);
  assert.equal((await taskNotices(store)).length, 1);
  assert.match((await board()).waiting, /class="board-failed">Nightly tests: 2 failing/);
  await resolveNotices(store, 'trial', 'nightly');
  const passed = await board();
  assert.equal(passed.waiting, '');
  assert.match(passed.suggestions, /No open suggestions[\s\S]*class="state">Fixed itself/);
  assert.equal((await store.listTasks('trial')).length, 0);
  t.mock.timers.tick(86_400_000);
  await report('2026-12-21', movedReport);
  const notices = await taskNotices(store);
  assert.equal(notices.length, 2);
  assert.equal(notices[0].finding, notices[1].finding);
});

test('suggestions can snooze for a day, a week, or until reopened and wake for newer evidence', async t => {
  const { store } = await fixture(t);
  const now = Date.parse('2026-12-20T12:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const post = (at: number) => postNotice(store, 'trial', { title: 'Recurring issue', request: 'Evidence' }, undefined, undefined, at);
  await post(now);
  const [notice] = await taskNotices(store);
  const board = async (at = now) => boardNotices(await taskNotices(store), at).suggestions;
  assert.match(await board(), /data-snooze="day">For 1 day[\s\S]*data-snooze="week">For 1 week[\s\S]*data-snooze="reopen">Until I reopen it/);
  for (const [choice, days] of [['day', 1], ['week', 7]] as const) {
    const expires = now + days * 86_400_000;
    assert.equal((await snoozeNotice(store, notice.id, choice)).snooze?.until, new Date(expires).toISOString());
    assert.match(await board(expires - 1), /No open suggestions[\s\S]*Snoozed suggestions: 1[\s\S]*data-snooze="wake">Wake/);
    assert.doesNotMatch(await board(expires), /Snoozed suggestions/);
  }
  await snoozeNotice(store, notice.id, 'reopen');
  assert.match(await board(now + 8 * 86_400_000), /Snoozed suggestions: 1/);
  await snoozeNotice(store, notice.id, 'wake');
  assert.doesNotMatch(await board(), /Snoozed suggestions/);
  await snoozeNotice(store, notice.id, 'reopen');
  await post(now);
  assert.match(await board(), /Snoozed suggestions: 1/);
  await post(now + 1);
  assert.doesNotMatch(await board(), /No open suggestions|Snoozed suggestions/);
  assert.deepEqual((await taskNotices(store)).map(row => row.id), [notice.id]);
});

test('nightly repeats count once per night and resolution closes only matching open notices', async t => {
  const { store } = await fixture(t);
  const night = new Date(2026, 11, 19, 1).getTime();
  t.mock.timers.enable({ apis: ['Date'], now: night });
  const post = (project = 'trial', kind: 'nightly' | 'pre-release' = 'nightly') =>
    postNotice(store, project, { title: kind, request: 'Evidence' }, kind, undefined, Date.now(), { kind });
  await post('other');
  await post('trial', 'pre-release');
  await post();
  t.mock.timers.tick(1000);
  await post();
  t.mock.timers.tick(86400000);
  await post();
  const [repeat, ...others] = await taskNotices(store);
  assert.equal(repeat.seen, 2);
  assert.equal(repeat.last_seen, new Date().toISOString());
  await resolveNotices(store, 'trial', 'nightly');
  assert.deepEqual(await taskNotices(store), [{ ...repeat, resolved: true }, ...others]);
  await assert.rejects(acceptNotice(store, repeat.id), /resolved/);
  await post();
  const [fresh] = await taskNotices(store);
  assert.notEqual(fresh.id, repeat.id);
  assert.equal(fresh.seen, 1);
});

test('December 19 dismissed systemic fixes return once only for newer evidence of the same reason', async t => {
  const { store } = await fixture(t);
  const at = (time: string) => `2026-12-19T${time}:00.000Z`;
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(at('23:45')) });
  const tasks = await Promise.all(['First', 'Second', 'Third'].map(title => store.createTask('trial', { title, request: '' })));
  const merge = 'The checks failed after merging newer work: tests';
  const finish = "Couldn't finish the task: stopped";
  const event = (text: string, time: string, index = 0) => store.appendEvent(tasks[index].id, { t: at(time), type: 'stuck', text, data: {} });
  const rows = [[merge, '262aa3db', '21:34'], [finish, '1e6e1484', '05:23']].flatMap(([text, finding, first]) =>
    ['23:43', '22:42', first].map(time => ({
      id: finding + time, finding, project: 'trial', at: at(time), dismissed: time !== '23:43',
      input: { title: 'Systemic fix: ' + stuckReason(text).label, request: text },
    })));
  await writeFile(await store.path('task-notices.json'), JSON.stringify(rows));
  for (const text of [merge, finish]) for (const [i, time] of ['04:00', '05:00', '06:00', '07:00', '23:44'].entries()) await event(text, time, i % 3);
  const detect = () => proposeStuckFixes(store, 'trial', new Date(at('23:50')));
  await detect();
  assert.deepEqual((await taskNotices(store)).map(({ id, seen, last_seen }) => [id, seen, last_seen]),
    rows.map(row => [row.id, row.dismissed ? undefined : 2, row.dismissed ? undefined : at('23:44')]));
  for (const row of rows) if (!row.dismissed) await acceptNotice(store, row.id, true);
  await detect();
  assert.equal((await taskNotices(store)).length, 6);
  await postNotice(store, 'trial', rows[0].input, undefined, undefined, Date.parse(at('23:46')), { kind: 'systemic', weeklyCount: 5 });
  assert.equal((await taskNotices(store)).length, 6);
  await event(merge, '23:46');
  await detect();
  assert.equal((await taskNotices(store)).length, 6);
  for (let i = 0; i < 4; i++) await event(merge, '23:47');
  await detect();
  await detect();
  const notices = await taskNotices(store);
  assert.equal(notices.length, 7);
  assert.equal(notices[0].input.title, rows[0].input.title);
  assert.ok(!notices[0].dismissed && !notices[0].task);
});

test('a named stuck reason suppresses cards while open and discounts events before landing', async t => {
  const { store } = await fixture(t);
  const now = new Date();
  const tasks = await Promise.all(['First', 'Second', 'Third'].map(title => store.createTask('trial', { title, request: '' })));
  for (let i = 0; i < 5; i++) await store.appendEvent(tasks[i % 3].id, {
    t: new Date(+now - 60000).toISOString(), type: 'stuck', text: 'The push was rejected: main moved', data: {},
  });
  const fix = await store.createTask('trial', { title: 'Retry landing', request: 'Stuck reason: Push rejected' });
  assert.equal(fix.fixes_stuck_reason, 'push');
  const other = await store.createTask('trial', { title: 'Retry completion', request: "Stuck reason: Couldn't  finish the task" });
  assert.equal(other.fixes_stuck_reason, stuckReason("Couldn't finish the task: stopped").key);
  await proposeStuckFixes(store, 'trial', now);
  assert.deepEqual(await taskNotices(store), []);
  await store.updateTask(fix.id, task => ({ ...task, state: 'done', landed_commit: 'abc1234' }));
  await proposeStuckFixes(store, 'trial', new Date());
  assert.deepEqual(await taskNotices(store), []);
});

test('systemic fixes require rising counts across three tasks and fresh evidence after a finished fix', async t => {
  const { store } = await fixture(t);
  const now = new Date(2026, 11, 20, 12);
  t.mock.timers.enable({ apis: ['Date'], now: +now });
  await store.writeProject({ ...await store.getProject('trial'), id: 'other', name: 'Other project' });
  const tasks = await Promise.all(['First', 'Second', 'Third'].map(title => store.createTask('other', { title, request: '' })));
  const add = async (text: string, day: number, count: number, spread = 3) => {
    for (let i = 0; i < count; i++) await store.appendEvent(tasks[i % spread].id, {
      t: new Date(2026, 11, day, 10).toISOString(), type: 'stuck', text, data: {},
    });
  };
  const push = 'The push was rejected: main moved';
  const merge = "Couldn't merge: the latest main changed the same lines";
  for (const [text, current, previous] of [
    ["Couldn't finish the task: stopped", 4, 12],
    ['The checks failed after merging newer work: tests', 3, 6],
    [push, 5, 6],
  ] as const) {
    await add(text, 10, previous);
    await add(text, 18, current);
  }
  await add(merge, 18, 5, 2);
  await proposeStuckFixes(store, 'trial', now);
  assert.deepEqual(await taskNotices(store), []);

  const fix = await store.createTask('trial', { title: 'Systemic fix: ' + stuckReason(merge).label, request: '' });
  await store.updateTask(fix.id, task => ({ ...task, created: new Date(2026, 11, 1).toISOString(), state: 'done', landed_commit: 'abc1234' }));
  await add(merge, 19, 3);
  await proposeStuckFixes(store, 'trial', now);
  assert.deepEqual(await taskNotices(store), []);

  await add(merge, 21, 1);
  await proposeStuckFixes(store, 'trial', new Date(2026, 11, 21, 12));
  assert.deepEqual(await taskNotices(store), []);
  await add(merge, 21, 4);
  await proposeStuckFixes(store, 'trial', new Date(2026, 11, 21, 12));
  const notices = await taskNotices(store);
  assert.deepEqual(notices.map(row => row.input.title), [fix.title]);
  const [notice] = notices;
  for (const task of tasks) assert.ok(notice.input.request.includes(`(/t/${task.id}) (other)`));
  assert.equal(notice.kind, 'systemic');
  assert.equal(notice.level, 'suggestion');
  const html = boardNotices(notices).suggestions;
  assert.match(html, /Tasks stop when newer work changes the same lines/);
  assert.match(html, /This happened 5 times in the last seven days. Adding this asks Foreman to try to resolve conflicts before asking you./);
  for (const task of tasks) assert.ok(html.includes(`<a href="/t/${task.id}">${task.title}</a>`));
  const { task } = await acceptNotice(store, notice.id);
  const filed = await store.getTask(task);
  assert.equal(filed.fixes_stuck_reason, 'merge');
  assert.equal(filed.title, notice.input.title);
  assert.equal(filed.request, notice.input.request);

  const unlanded = await store.createTask('trial', { title: 'Systemic fix: ' + stuckReason(push).label, request: '' });
  await store.updateTask(unlanded.id, task => ({ ...task, state: 'done' }));
  await add(push, 21, 2);
  await proposeStuckFixes(store, 'trial', new Date(2026, 11, 21, 12));
  assert.equal((await taskNotices(store)).find(row => row.input.title === unlanded.title)?.weeklyCount, 7);
});

test('rework compares local periods and drafts one open backlog fix per recurring reason', async t => {
  const { store } = await fixture(t);
  const a = await store.createTask('trial', { title: 'First', request: '' });
  const b = await store.createTask('trial', { title: 'Second', request: '' });
  const event = (day: number, type: string, text: string) => ({ t: new Date(2026, 10, day, 12).toISOString(), type, text, data: {} });
  const merge = "Couldn't merge: the latest main changed the same lines", push = 'The push was rejected: main moved';
  const proposal = "Couldn't finish the task: The managed rules changed since this proposal; review a new proposal.";
  assert.deepEqual([merge, push, proposal].map(text => stuckReason(text).key), ['merge', 'push', 'proposals']);
  assert.equal(stuckReason("Couldn't merge: the latest main changed the same lines, but a file is marked sensitive for this project").key, 'merge-sensitive');
  assert.equal(stuckReason("Couldn't merge: the latest main changed the same lines in src/integrations/jira.ts, and src/integrations/jira.ts is marked sensitive. An agent prepared a resolution in the task's copy. Open Merge review below to choose what happens next.").key, 'merge-sensitive');
  assert.equal(stuckReason("Couldn't merge: We have moved our SSH host to ssh.bitbucket.org.").key, 'landing-git');
  const first = [event(10, 'stuck', proposal), event(20, 'stuck', push), event(20, 'retried', 'Retried the task.'), event(21, 'stuck', merge), event(21, 'stuck', merge)];
  const second = [event(20, 'stuck', push), event(21, 'stuck', push), event(21, 'done', 'Finished the task.')];
  const repair = { ...event(20, 'operator-repair', 'Retried preparation.'), data: { auto: true } };
  first.splice(2, 0, repair);
  second.splice(2, 0, repair);
  second[3].data = { to: 'done' };
  first.push({ ...event(21, 'test-weakening', 'Flagged changes that weaken tests or checks.'), data: { keys: ['a', 'b'], source: 'manual' } },
    { ...event(21, 'test-weakening', 'Flagged changes that weaken tests or checks.'), data: { keys: ['c'], round: { kind: 'check' }, source: 'fix' } });
  assert.ok(circling(first));
  const history = [{ task: a, events: first }, { task: b, events: second }];
  for (const { task, events } of history) for (const e of events) await store.appendEvent(task.id, e);
  const now = new Date(2026, 10, 21, 13);
  const report = reworkReport(history, +new Date(2026, 10, 15), +now, 7, new Map([['Tests', 1]]));
  assert.deepEqual([report.tasks, report.stuck_tasks, report.stuck_events, report.retries, report.median_hours_to_done], [2, 2, 5, 1, 24]);
  assert.deepEqual([report.operator_repairs, report.operator_recovered], [2, 1]);
  assert.deepEqual(report.test_weakening, { hits: 3, tasks: 1, in_fix_rounds: 1, manual: 2 });
  assert.deepEqual(report.fix_rounds_by_gate, { Tests: 1 });
  const receipt = { run: 1, agent: 'claude' as const, model: 'opus', step: 'review' as const, started: first[0].t, ended: first[0].t, exit: 0, tokens: { input: 0, output: 0, cached: 0 }, commits: [], session_id: '', independence: 'other-model' as const };
  const reviews = reworkReport([{ ...history[0], runs: [receipt, { ...receipt, started: first[1].t }, { ...receipt, started: first[1].t, exit: 1 }, { ...receipt, started: first[1].t, independence: undefined }] }], +new Date(2026, 10, 15), +now, 7, new Map());
  assert.deepEqual(reviews.reviews_by_independence, { 'other-provider': 0, 'other-model': 1, 'fresh-session': 0 });
  assert.deepEqual(report.reasons.map(r => [r.key, r.count, r.previous]), [['push', 3, 0], ['merge', 2, 0], ['proposals', 0, 1]]);
  assert.deepEqual(report.worst.map(r => r.id), [a.id, b.id]);
  const c = await store.createTask('trial', { title: 'Third', request: '' });
  await store.appendEvent(b.id, event(21, 'stuck', merge));
  for (const text of [merge, merge, push, push]) await store.appendEvent(c.id, event(21, 'stuck', text));
  await proposeStuckFixes(store, 'trial', now);
  await proposeStuckFixes(store, 'trial', now);
  const drafts = (await taskNotices(store)).map(row => row.input);
  assert.deepEqual(drafts.map(task => task.title).sort(), ['Systemic fix: Could not merge (merge conflicts)', 'Systemic fix: Push rejected']);
  assert.ok(drafts.every(task => task.request.includes('/t/' + a.id)));
  assert.equal((await store.listTasks()).filter(t => t.backlog).length, 0);
  const acceptedNotice = await acceptNotice(store, (await taskNotices(store))[0].id);
  await store.updateTask(acceptedNotice.task, task => ({ ...task, created: now.toISOString(), state: 'cancelled' }));
  await proposeStuckFixes(store, 'trial', new Date(+now + 3600000));
  assert.equal((await store.listTasks('trial')).length, 4);
});

test('systemic fixes skip prepared sensitive merges and still track missing proposals', async t => {
  const { store } = await fixture(t);
  const task = await store.createTask('trial', { title: 'Sensitive merge', request: '' });
  const now = new Date(2026, 10, 21, 13);
  const prefix = "Couldn't merge: the latest main changed the same lines in settings.ts, and settings.ts is marked sensitive.";
  const prepared = `${prefix} An agent prepared a resolution in the task's copy. The prepared resolution still fails Tests. Open Merge review below to choose what happens next.`;
  const unavailable = `${prefix} The agent could not resolve it: the agent changed the index, merge target or other files.`;
  const event = (text: string): TaskEvent => ({ t: now.toISOString(), type: 'stuck', text, data: {} });
  const events = [prepared, prepared, prepared, unavailable, unavailable].map(event);
  for (const row of events) await store.appendEvent(task.id, row);
  const report = reworkReport([{ task, events }], +now, +now, 7, new Map());
  assert.equal(report.reasons.find(reason => reason.key === 'merge-sensitive')?.count, 5);
  for (const title of ['Second', 'Third']) {
    const other = await store.createTask('trial', { title, request: '' });
    await store.appendEvent(other.id, event(unavailable));
  }
  await proposeStuckFixes(store, 'trial', now);
  assert.equal((await taskNotices(store)).length, 0);

  await store.appendEvent(task.id, event(unavailable));
  await proposeStuckFixes(store, 'trial', now);
  const drafts = (await taskNotices(store)).map(row => row.input);
  assert.equal(drafts.length, 1);
  assert.ok(drafts[0].request.includes(unavailable));
  assert.match(drafts[0].request, /5 events in the last seven local days/);
  assert.ok(!drafts[0].request.includes(prepared));
});

test('rework counts only machine-pressure checks that passed on retry', () => {
  const task = { id: 'trial-0001', title: 'Busy checks', project: 'trial', created: new Date(2026, 10, 14).toISOString() } as Task;
  const event = (day: number, text: string, load_related: TaskEvent['data']['load_related']): TaskEvent =>
    ({ t: new Date(2026, 10, day, 12).toISOString(), type: 'load-related-check', text, data: { load_related } });
  const outcomes = (day: number) => [
    event(day, 'Failed again', { retried: true, passed: false }),
    event(day, 'Skipped retry', { retried: false, reason: 'still busy' }),
    event(day, 'Passed on retry', { retried: true, passed: true }),
  ];
  const evidence = new Map();
  const report = reworkReport([{ task, events: [...outcomes(14), ...outcomes(21)] }],
    +new Date(2026, 10, 15), +new Date(2026, 10, 22), 7, new Map(), evidence);
  assert.deepEqual(report.reasons, [{
    key: 'load-related', label: 'Check recovered on retry after machine pressure',
    count: 1, previous: 1, example: 'Passed on retry',
  }]);
  assert.deepEqual(evidence.get('load-related'), [{ id: task.id, count: 1, total: 1 }]);
  assert.equal(report.stuck_events, 0);
});

test('Usage counts each hiccup once in the local week when it stopped', () => {
  const task = { id: 'trial-0001', title: 'Hiccups', project: 'trial', created: new Date(2026, 10, 19).toISOString() } as Task;
  const event = (day: number, type: string, text: string, data: TaskEvent['data'] = {}): TaskEvent =>
    ({ t: new Date(2026, 10, day, 12).toISOString(), type, text, data });
  const events = [
    event(22, 'landing-retry', 'Tried the push again.', { auto: true, hiccup: 'base-moved' }),
    event(22, 'stuck', "Couldn't get the project ready: Setup exited early"),
    event(23, 'operator-repair', 'Retried preparation.', { auto: true }),
    event(23, 'operator-stopped', 'Foreman stopped the repair.'),
    event(23, 'base-check-wait', 'Waiting for earlier landings.', { auto: true, hiccup: 'base-moved' }),
    event(23, 'hiccup-retried', 'Gave the task 45 more minutes.', { auto: true, hiccup: 'time-budget' }),
    event(24, 'stuck', "Foreman's check failed at Build: Dependencies missing"),
    event(24, 'operator-repair', 'Tried the check again.', { auto: true, hiccup: 'foreman-check' }),
    event(25, 'stuck', "Couldn't merge: Could not resolve host: example.com"),
    event(25, 'operator-repair', 'Try again.', { auto: false }),
  ];
  const stuck = reworkReport([{ task, events }], +new Date(2026, 10, 19), +new Date(2026, 10, 26), 7, new Map());
  assert.deepEqual(stuck.hiccup_weeks, [
    { week: '2026-11-23', handled: { 'The base moved during the task': 1, 'Ran out of budget': 1, "Foreman's check": 1 }, handed: { 'Temporary connection failure': 1 } },
    { week: '2026-11-16', handled: { 'The base moved while Foreman was landing': 1 }, handed: { 'Project setup': 1 } },
  ]);
  const html = insightsHtml({ stuck, rework: {}, totals: { runs: 0 } }).replace(/<span title="[^"]*">([^<]*)<\/span>/g, '$1');
  assert.equal((html.match(/<li>Week of /g) ?? []).length, 2);
  assert.match(html, /Foreman handled 3 \([^<]+\)\. Handed to you 1 \(Temporary connection failure 1\)\./);
  assert.match(html, /Foreman handled 1 \(The base moved while Foreman was landing 1\)\. Handed to you 1 \(Project setup 1\)\./);
});

test('rework counts time held within the period and separates parallel conflicts', async t => {
  const { store } = await fixture(t);
  const task = await store.createTask('trial', { title: 'Overlap', request: '' });
  const event = (minute: number, type: string, text = '') => ({ t: new Date(minute * 60000).toISOString(), type, text, data: {} });
  const merge = "Couldn't merge: the latest main changed the same lines";
  const events = [event(0, 'overlap-wait'), event(4, 'edited', 'The owner chose Start anyway.'), event(5, 'stuck', merge),
    event(6, 'overlap-parallel'), event(7, 'landing-resolved'), event(8, 'stuck', merge), event(9, 'overlap-wait')];
  assert.deepEqual(reworkReport([{ task, events }], 60000, 11 * 60000, 1, new Map()).overlap,
    { held_tasks: 1, held_minutes: 5, parallel_tasks: 1, parallel_conflicts: 2, parallel_resolved: 1, other_conflicts: 1 });
});

test('stop recommendations need several comparable outcomes and count repeat failures', () => {
  const task = { state: 'stuck', needs_you_reason: 'Tests still fail after two fix attempts.' } as Task;
  const event = (day: number, type: string, text: string, data: TaskEvent['data']): TaskEvent =>
    ({ t: new Date(2026, 10, day).toISOString(), type, text, data });
  const attempt = (day: number, recovered = true, reason = task.needs_you_reason) => ({ events: [
    event(day, 'stuck', reason, { from: 'checking', to: 'stuck' }),
    event(day, 'retried', '', { from: 'stuck', to: 'queued', action: 'retry' }),
    recovered ? event(day, 'ready', '', { from: 'checking', to: 'ready' })
      : event(day, 'stuck', reason, { from: 'checking', to: 'stuck' }),
  ] });
  assert.equal(stopRecommendation(task, [attempt(1), attempt(2)]), null);
  assert.equal(stopRecommendation(task, [attempt(1), attempt(2, false), attempt(3, false)]), null);
  assert.deepEqual(stopRecommendation(task, [attempt(1), attempt(2), attempt(3, false), attempt(4, false, 'The push was rejected: main moved')]),
    { key: 'retry', recovered: 2, total: 3 });

  const decision = { ...task, state: 'decision', decision: { headline: 'Keep the old guide?', report: 'Readers need a guide while downloading.',
    choices: [{ label: 'Keep it', effect: 'Show its date' }, { label: 'Hide it', effect: 'Show progress' }] } } as Task;
  const ask = makeAsk('decide', decision, '', { head: '', base: '', dirty: false });
  const choices = [1, 2, 3].map(day => ({ events: [
    event(day, 'decision-needed', '', { from: 'running', to: 'decision', ask }),
    event(day, 'decided', '', { from: 'decision', to: 'queued', action: 'choose', note: 'Keep it — Show its date' }),
    event(day, 'ready', '', { from: 'checking', to: 'ready' }),
  ] }));
  assert.deepEqual(stopRecommendation(decision, choices), { key: 'choose-0', recovered: 3, total: 3 });
  assert.equal(stopRecommendation({ ...decision, decision: { ...decision.decision!, report: 'A different question' } }, choices), null);
});
