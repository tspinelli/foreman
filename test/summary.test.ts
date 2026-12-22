import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from './server-fixture.ts';
import { Telegram } from '../src/integrations/telegram.ts';
import { bullet, fitSections, plain } from '../src/integrations/telegram-presentation.ts';
import { Jira } from '../src/integrations/jira.ts';
import { updateSecrets } from '../src/core/settings.ts';
import { Alerts } from '../src/server/alerts.ts';
import { TaskStages } from '../src/server/task-stages.ts';

test('summary derives recent completions, owner decisions, releases and new tokens from files', async t => {
  const { dir, store, json } = await fixture(t);
  const since = new Date(Date.now() - 3600000).toISOString(), old = '2020-01-01T00:00:00.000Z';
  const finished = await store.createTask('ibird-react', { title: 'Fixed birds', request: '', jira_key: 'HELP-16' });
  await store.updateTask(finished.id, task => ({ ...task, state: 'done' }));
  await store.appendEvent(finished.id, { t: new Date().toISOString(), type: 'done', text: 'Finished.', data: { to: 'done' } });
  const waiting = await store.createTask('ibird-react', { title: 'Review plan', request: '' });
  await store.updateTask(waiting.id, task => ({ ...task, state: 'plan-ready', needs_you: true, needs_you_reason: 'Approve the plan.' }));
  const stuck = await store.createTask('ibird-react', { title: 'Fix checks', request: '' });
  await store.transition(stuck.id, 'stuck', 'Checks failed.');
  const past = await store.createTask('ibird-react', { title: 'Old finish', request: '' });
  await store.updateTask(past.id, task => ({ ...task, state: 'done' }));
  await store.appendEvent(past.id, { t: old, type: 'done', text: 'Finished long ago.', data: { to: 'done' } });
  const receipt = { project: 'ibird-react', task: finished.id, run: 1, agent: 'codex' as const, model: '', step: 'code' as const, started: since, ended: new Date().toISOString(), exit: 0, tokens: { input: 1000, cached: 600, output: 100 }, commits: [], session_id: '' };
  await store.appendUsage(receipt); await store.appendUsage({ ...receipt, run: 2, started: old, ended: old });
  await store.appendUsage({ ...receipt, run: 3, started: old, tokens: { input: 200, cached: 100, output: 20 } });
  const releaseFile = join(dir, 'projects/ibird-react/release.json'), completedAt = new Date(Date.now() - 1000);
  await writeFile(releaseFile, JSON.stringify({ running: false, ok: true, since: old, build: '116' }));
  await utimes(releaseFile, completedAt, completedAt);
  await writeFile(join(dir, 'cli-updates.json'), JSON.stringify({ history: [{ at: since, text: 'Claude CLI upgraded 1.0.0 → 1.1.0.' }] }));
  const { status, data } = await json('/api/summary?since=' + encodeURIComponent(since));
  assert.equal(status, 200);
  assert.deepEqual(data.cli_updates, ['Claude CLI upgraded 1.0.0 → 1.1.0.']);
  assert.deepEqual(data.finished, [{ id: finished.id, title: 'Fixed birds', project: 'ibird-react', jira_key: 'HELP-16' }]);
  assert.deepEqual(data.waiting, [{ id: waiting.id, title: 'Review plan', project: 'ibird-react', state: 'plan-ready', reason: 'Approve the plan.' }]);
  assert.equal(data.stuck[0].id, stuck.id); assert.equal(data.running, 0);
  assert.deepEqual(data.tokens, { new: 620, runs: 2 });
  assert.deepEqual(data.by_project, [{ project: 'ibird-react', finished: 1, waiting: 2, tokens: 620 }]);
  assert.deepEqual(data.releases, [{ project: 'ibird-react', build: '116', at: completedAt.toISOString() }]);
  assert.equal((await json('/api/summary?since=bad')).status, 400);
  assert.equal((await json('/api/settings')).data.morning_summary, '08:00');
  assert.equal((await json('/api/settings', 'PUT', { morning_summary: '25:00' })).status, 400);
  assert.equal((await json('/api/settings', 'PUT', { morning_summary: '' })).data.morning_summary, '');
});

test('summary orders finished tasks by their latest completion time', async t => {
  const { store, json } = await fixture(t);
  const since = new Date(Date.now() - 3600000).toISOString();
  const newer = await store.createTask('ibird-react', { title: 'Newer completion', request: '' });
  const older = await store.createTask('ibird-react', { title: 'Older completion', request: '' });
  for (const task of [newer, older]) await store.updateTask(task.id, task => ({ ...task, state: 'done' }));
  for (const [task, minutes] of [[newer, 30], [newer, 10], [older, 20]] as const) {
    await store.appendEvent(task.id, { t: new Date(Date.now() - minutes * 60000).toISOString(), type: 'done', text: 'Finished.', data: { to: 'done' } });
  }
  const { data } = await json('/api/summary?since=' + encodeURIComponent(since));
  assert.deepEqual(data.finished.map((task: { id: string }) => task.id), [newer.id, older.id]);
});

test('a busy morning digest puts waits, landings, builds, stages and yesterday’s usage in one Telegram message', async t => {
  const { MorningSummary } = await import('../src/server/summary.ts');
  const messages: any[] = [];
  const { store } = await fixture(t);
  const telegram = new Telegram(store, new Jira(store), { fetch: async (_url, init) => {
    messages.push(JSON.parse(String(init?.body))); return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
  } });
  await store.writeSettings({ ...await store.readSettings(), morning_summary: '' });
  const yesterday = new Date(); yesterday.setHours(0, 0, 0, 0);
  const today = new Date(yesterday); today.setDate(today.getDate() + 1);
  const now = new Date(today); now.setHours(8);
  const at = (minutes: number) => new Date(+yesterday + minutes * 60000).toISOString();
  const stuck = await store.createTask('ibird-react', { title: 'Broken <build> & co', request: '' }, task => ({ ...task, state: 'checking' }));
  assert.ok((await store.transition(stuck.id, 'stuck', 'Checks failed.')).ok);
  await store.appendEvent(stuck.id, { t: at(10), type: 'stuck', text: 'Checks failed.', data: { from: 'checking', to: 'stuck' } });
  const task = await store.createTask('ibird-react', { title: 'Accepted change', request: '' });
  const change = 'Updated the photo viewer '.repeat(8).trim() + '.';
  const why = 'Only a small checked file change.';
  const undoTask = 'ibird-0088';
  await store.updateTask(task.id, record => ({ ...record, state: 'done', landed_commit: 'abcdef1',
    low_risk: { at: at(60), files: 1, lines: 1, fixed: false, why },
    undone: { by: undoTask, commit: 'a'.repeat(40) },
    change_report: { plain_words: change, file_reasons: [], tests_added: 0, outside_request: '' },
  }));
  await store.appendEvent(task.id, { t: at(60), type: 'done', text: 'Landed.', data: { from: 'landing', to: 'done', action: 'landed' } });
  const report = await store.createTask('ibird-react', { title: 'Finished report', request: '', kind: 'research' });
  await store.updateTask(report.id, task => ({ ...task, state: 'done' }));
  const active = await store.createTask('ibird-react', { title: 'Building a fix', request: '' });
  await store.updateTask(active.id, task => ({ ...task, state: 'running' }));
  const estimating = await store.createTask('ibird-react', { title: 'Sorting background photos', request: '' });
  await store.updateTask(estimating.id, task => ({ ...task, state: 'running' }));
  const sleeping = await store.createTask('ibird-react', { title: 'Snoozed plan', request: '' });
  await store.updateTask(sleeping.id, task => ({ ...task, state: 'plan-ready', needs_you: true, needs_you_reason: 'Review the plan.',
    snooze: { state: 'plan-ready', reason: 'Review the plan.' } }));
  const plans = [];
  for (const [state, title, age] of [
    ['questions', 'Pick a screen', 12], ['decision', 'Choose a fix', 180],
    ['plan-ready', 'Restore Merge drops a newer photo species assignment when the same photo is restored', 42180],
    ['plan-ready', 'Review the viewer', 90], ['ready', 'Check region switching', 480],
  ] as const) {
    const pending = await store.createTask('ibird-react', { title, request: '' });
    await store.updateTask(pending.id, task => ({ ...task, state, needs_you: true, ...(state === 'decision' && {
      decision: { report: 'The viewer can open either image by default.', choices: [
        { label: 'Open the original', effect: 'Show the image at its full size.', action: 'code' },
        { label: 'Open the preview', effect: 'Show a smaller image first.', action: 'code' },
      ] },
    }) }));
    await store.appendEvent(pending.id, { t: new Date(+now - age * 60000).toISOString(), type: state, text: 'Needs you.', data: { to: state } });
    plans.push(pending);
  }
  await store.recordRun(task.id, { run: 1, agent: 'codex', model: '', step: 'code', started: at(-5), ended: at(7), exit: 0, tokens: { input: 1000, cached: 600, output: 100 }, commits: [], session_id: '' });
  await writeFile(await store.path('projects', 'ibird-react', 'release.json'), JSON.stringify({ running: false, ok: true, history: [
    { build: '238', at: at(-1) }, { build: '239', at: at(61) }, { build: '240', at: at(62) },
  ] }));
  await updateSecrets(store, secrets => { secrets.bots = { fixture: { token: 'fake-only' } }; secrets.projects = { 'ibird-react': { telegram: { bot: 'fixture', owner_id: 1, chat_id: 10 } } }; });
  const address = 'https://board.example.com';
  await store.writeSettings({ ...await store.readSettings(), board_address: address, morning_summary: '08:00' });
  const stages = new TaskStages(store, () => false);
  const detail = stages.detail.bind(stages);
  t.mock.method(stages, 'detail', async (...args: Parameters<TaskStages['detail']>) => {
    const reply = await detail(...args);
    if (args[0].id === estimating.id) {
      const running = reply.staged.stages.find(stage => stage.name === reply.staged.current_stage)!;
      running.expected_ms = running.working_ms + 12 * 60_000;
    }
    return reply;
  });
  assert.equal((await new MorningSummary(store, telegram, undefined, stages).tick(now)).sent, 1);
  assert.equal(messages.length, 1);
  assert.ok(plain(messages[0].text).length <= 4000);
  assert.doesNotMatch(messages[0].text, /Snoozed plan|Build 238|Finished report/);
  assert.equal(messages[0].parse_mode, 'HTML');
  assert.deepEqual(messages[0].reply_markup.inline_keyboard, [[{ text: 'Open the board', url: address + '/' }]]);
  const row = (item: { id: string; title: string }, detail?: string) =>
    `• <a href="${address}/t/${item.id}">${item.title}</a>${detail ? ', ' + detail : ''}`;
  assert.equal(messages[0].text, [
    '<b>iBird React: 6 things need you</b>',
    '<b>Answer a question (1)</b>\n' + row(plans[0], '12 min'),
    '<b>Make a decision (1)</b>\n' + row(plans[1], '3 hours'),
    ['<b>Approve a plan (2)</b>', row(plans[2], '29 days'), row(plans[3], '1 hour')].join('\n'),
    '<b>Check a result (1)</b>\n' + row(plans[4], '8 hours'),
    '<b>Stuck (1)</b>\n' + row({ ...stuck, title: 'Broken &lt;build&gt; &amp; co' }, '1 day'),
    ['<b>Working now (2)</b>', row(active, 'No time estimate yet'), row(estimating, 'about 12 min left')].join('\n'),
    '<b>Landed yesterday (1)</b>\n' + row(task),
    '<b>Builds that went out (2)</b>\n• Build 239 is out\n• Build 240 is out',
    '<b>Landed without waiting for you (1)</b>\n' + row(task, `Updated the photo viewer Updated the photo viewer Updated the photo viewer Updated the photo viewer… ${why} Undone by ${undoTask}.`),
    'Yesterday: 1 task, 500 tokens, 7 min of work',
  ].join('\n\n'));
  await t.test('the morning digest shows about 12 min left beside a linked working task', () => {
    assert.ok(messages[0].text.split('\n').includes(row(estimating, 'about 12 min left')));
  });
  const busy = fitSections('<b>Morning summary</b>', [
    ['Approve a plan', Array.from({ length: 36 }, (_, i) => bullet(`Plan ${i} ${'bird '.repeat(23)}`))],
    ['Working now', [bullet('Working on the viewer')]],
    ['Landed yesterday', [bullet('Landed a fix')]],
  ], 'Yesterday: 1 task, 500 tokens, 7 min of work');
  assert.ok(plain(busy).length <= 4000);
  assert.match(busy, /and \d+ more$/);
  assert.doesNotMatch(busy, /Working now|Landed yesterday/);
});

test('morning summaries send once per local day and paired project across restarts, skipping empty projects', async t => {
  const { MorningSummary } = await import('../src/server/summary.ts');
  const messages: any[] = [];
  const { store, json } = await fixture(t, store => ({ telegram: new Telegram(store, new Jira(store), { fetch: async (_url, init) => {
    messages.push(JSON.parse(String(init?.body))); return new Response(JSON.stringify({ ok: true, result: { message_id: messages.length } }));
  } }) }));
  const seed = await store.getProject('ibird-react');
  await store.writeSettings({ ...await store.readSettings(), morning_summary: '' });
  await store.writeProject({ ...seed, id: 'other', name: 'Other' });
  await store.writeProject({ ...seed, id: 'empty', name: 'Empty' });
  await store.writeProject({ ...seed, id: 'unpaired', name: 'Unpaired' });
  await updateSecrets(store, secrets => {
    secrets.bots = { fixture: { token: 'fake-transport-only' } };
    secrets.projects = Object.fromEntries(['ibird-react', 'other', 'empty'].map(id => [id, { telegram: { bot: 'fixture', owner_id: 1, chat_id: 10 } }]));
  });
  for (const p of ['ibird-react', 'other', 'unpaired']) {
    const task = await store.createTask(p, { title: 'Needs review ' + p, request: '' });
    await store.transition(task.id, 'stuck', 'Check failed.');
  }
  const telegram = new Telegram(store, new Jira(store), { fetch: async (_url, init) => {
    messages.push(JSON.parse(String(init?.body))); return new Response(JSON.stringify({ ok: true, result: { message_id: messages.length } }));
  } });
  const morning = new MorningSummary(store, telegram), now = new Date(); now.setHours(8, 0, 0, 0);
  // Tasks may have been created after 08:00; tomorrow's scheduled summary must include them.
  now.setDate(now.getDate() + 1);
  await store.writeSettings({ ...await store.readSettings(), morning_summary: '08:00' });
  const before = new Date(now); before.setMinutes(59); before.setHours(7);
  await morning.tick(before); assert.equal(messages.length, 0);
  await morning.tick(now);
  assert.equal(messages.length, 2);
  assert.ok(messages.every(message => message.chat_id === 10 && /stuck/i.test(message.text)));
  assert.ok(messages[0].text.startsWith('<b>iBird React: 1 thing needs you</b>\n'));
  await Promise.all([morning.tick(now), new MorningSummary(store, telegram).tick(now)]);
  assert.equal(messages.length, 2);
  now.setDate(now.getDate() + 1); await new MorningSummary(store, telegram).tick(now);
  assert.equal(messages.length, 4);
  const manual = await json('/api/summary/send', 'POST', {});
  assert.equal(manual.status, 200); assert.equal(manual.data.sent, 2);
  assert.equal(messages.length, 6);
  await store.writeSettings({ ...await store.readSettings(), morning_summary: '' });
  now.setDate(now.getDate() + 1); await morning.tick(now); assert.equal(messages.length, 6);
});

test('provider notices retry and deduplicate outages across shared chats, with silent recovery', async t => {
  const { MorningSummary } = await import('../src/server/summary.ts');
  const { store } = await fixture(t);
  const project = await store.getProject('ibird-react');
  await store.writeProject({ ...project, id: 'other', name: 'Other' });
  await updateSecrets(store, secrets => {
    secrets.bots = { fixture: { token: 'fake-transport-only' } };
    secrets.projects = Object.fromEntries(['ibird-react', 'other'].map(id => [id, { telegram: { bot: 'fixture', owner_id: 1, chat_id: 22 } }]));
  });
  const messages: string[] = [];
  let reject = true;
  const telegram = new Telegram(store, new Jira(store), { fetch: async (_url, init) => {
    if (reject) return new Response('{}', { status: 500 });
    messages.push(JSON.parse(String(init?.body)).text);
    return new Response(JSON.stringify({ ok: true, result: { message_id: messages.length } }));
  } });
  const settings = await store.readSettings();
  await store.writeSettings({ ...settings, morning_summary: '', providers: { codex: { off: true } } });
  const alerts = new Alerts(store, telegram);
  const tick = () => new MorningSummary(store, telegram, undefined, undefined, alerts).tick();
  await tick();
  reject = false;
  await Promise.all([tick(), tick()]);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /Codex is turned off.*uses Claude/);
  await store.writeSettings({ ...settings, morning_summary: '' });
  await tick(); await tick();
  assert.equal(messages.length, 1);
  await store.writeSettings({ ...settings, morning_summary: '', providers: { codex: { off: true } } });
  await tick(); await tick();
  assert.equal(messages.length, 2);
  assert.match(messages[1], /^<b>Foreman: Alert. Check Foreman<\/b>\n\nAgent unavailable: Codex is turned off/);
});
