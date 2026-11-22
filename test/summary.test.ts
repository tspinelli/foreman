import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from './server-fixture.ts';
import { Telegram } from '../src/integrations/telegram.ts';
import { Jira } from '../src/integrations/jira.ts';
import { updateSecrets } from '../src/core/settings.ts';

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

test('a busy project digest keeps decisions, stuck work and token totals within one Telegram message', async t => {
  const messages: any[] = [];
  const { store, json } = await fixture(t, store => ({ telegram: new Telegram(store, new Jira(store), { fetch: async (_url, init) => {
    messages.push(JSON.parse(String(init?.body))); return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
  } }) }));
  await store.writeSettings({ ...await store.readSettings(), morning_summary: '' });
  for (let i = 0; i < 35; i++) {
    const task = await store.createTask('ibird-react', { title: `Finished ${i} ` + 'birds '.repeat(20), request: '' });
    await store.updateTask(task.id, task => ({ ...task, state: 'done' }));
  }
  const decision = await store.createTask('ibird-react', { title: 'Approve this plan', request: '' });
  await store.updateTask(decision.id, task => ({ ...task, state: 'plan-ready', needs_you: true, needs_you_reason: 'Approve the plan.' }));
  const stuck = await store.createTask('ibird-react', { title: 'Broken <build> & co', request: '' });
  await store.transition(stuck.id, 'stuck', 'Checks failed.');
  await store.appendUsage({ project: 'ibird-react', task: stuck.id, run: 1, agent: 'codex', model: '', step: 'code', started: new Date().toISOString(), ended: new Date().toISOString(), exit: 0, tokens: { input: 1000, cached: 600, output: 100 }, commits: [], session_id: '' });
  await updateSecrets(store, secrets => { secrets.bots = { fixture: { token: 'fake-only' } }; secrets.projects = { 'ibird-react': { telegram: { bot: 'fixture', owner_id: 1, chat_id: 10 } } }; });
  await writeFile(await store.path('self-update.json'), JSON.stringify({ state: 'applied', project: 'ibird-react', current: 'abcdef1',
    at: new Date().toISOString(), tasks: Array.from({ length: 14 }, (_, i) => ({ id: 'update-' + i, title: 'Update, ' + i })) }));
  assert.equal((await json('/api/summary/send', 'POST', {})).data.sent, 1);
  assert.match(messages[0].text, /Foreman updated: 14 tasks now running\n(?:• Update, \d \([^\n]+\)\n){5}and 9 more/);
  assert.doesNotMatch(messages[0].text, /• Update, 5 /);
  assert.equal(messages[0].parse_mode, 'HTML'); assert.match(messages[0].text, /<b>Morning summary<\/b>/);
  assert.equal(messages.length, 1); assert.ok(messages[0].text.length <= 4000);
  assert.match(messages[0].text, /1 task got stuck in the last 16 hours.*Checks failed \(1 event\)/);
  assert.match(messages[0].text, /35 tasks/); assert.match(messages[0].text, /32 more/);
  assert.match(messages[0].text, /Approve this plan/); assert.match(messages[0].text, /Broken &lt;build&gt; &amp; co/); assert.match(messages[0].text, /500 new tokens/);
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
  assert.ok(messages[0].text.startsWith('<b>iBird React</b>\n'));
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

test('provider notices retry failed delivery and deduplicate outages and recovery across shared chats and restarts', async t => {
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
  const tick = () => new MorningSummary(store, telegram).tick();
  await tick();
  reject = false;
  await Promise.all([tick(), tick()]);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /Codex is turned off.*uses Claude/);
  await store.writeSettings({ ...settings, morning_summary: '' });
  await tick(); await tick();
  assert.equal(messages.length, 2);
  assert.match(messages[1], /Codex is available again/);
});
