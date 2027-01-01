import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './server-fixture.ts';
import { fakeHTTP } from './integration-fixture.ts';
import { Telegram } from '../src/integrations/telegram.ts';
import { chatAnswer, noticeWithButtons, plain, proposalText, taskTitle } from '../src/integrations/telegram-presentation.ts';
import { Jira } from '../src/integrations/jira.ts';
import { readFile, writeFile } from 'node:fs/promises';
import { ForemanError } from '../src/core/index.ts';
import { readSecrets } from '../src/core/settings.ts';
import { makeAsk } from '../src/core/owner-asks.ts';

const routing = async (store: any) => JSON.parse(await readFile(await store.path('telegram-state.json'), 'utf8'));

async function until(check: () => Promise<any>) {
  const end = Date.now() + 20000;
  while (Date.now() < end) { const value = await check().catch(error => { if (error.code === 'NOT_FOUND') return undefined; throw error; }); if (value) return value; await new Promise(resolve => setTimeout(resolve, 15)); }
  throw new Error('Timed out waiting for fake Telegram.');
}
async function telegramFixture(t: test.TestContext, forum = false) {
  const live = { active: [] as string[], chats: [] as string[], improvements: 0, closed: false, paused: false };
  const jiraRequests: string[] = [];
  const calls: { method: string; body: any }[] = []; const updates: any[] = []; let nextId = 100; let nextThread = 77; let fail = false;
  let rejectHTML = false;
  let limited: ((method: string, body: any) => boolean) | undefined;
  const remote = await fakeHTTP(t, (path, body, req, res) => {
    if (path.startsWith('/rest/api/')) {
      jiraRequests.push(path);
      return {};
    }
    const method = path.split('/').at(-1)!; calls.push({ method, body });
    if (fail) { res.statusCode = 401; return { ok: false }; }
    if (limited?.(method, body)) { res.statusCode = 429; return { ok: false, error_code: 429, description: 'Too Many Requests' }; }
    if (rejectHTML && method === 'sendMessage' && body.parse_mode === 'HTML') {
      res.statusCode = 400;
      return { ok: false, error_code: 400, description: "Bad Request: can't parse entities" };
    }
    if (method === 'getMe') return { ok: true, result: { id: 8, username: 'foreman_test_bot' } };
    if (method === 'getUpdates') return { ok: true, result: updates.splice(0) };
    if (method === 'getChat') return { ok: true, result: { id: 10, title: 'Team', is_forum: forum } };
    if (method === 'createForumTopic') return { ok: true, result: { message_thread_id: nextThread++ } };
    return { ok: true, result: { message_id: nextId++, chat: { id: 10 } } };
  });
  let activePolls = 0, peakPolls = 0;
  const transport = async (url: string, init?: RequestInit) => {
    const poll = url.endsWith('/getUpdates') && JSON.parse(String(init?.body)).timeout === 30;
    if (poll) { activePolls++; peakPolls = Math.max(peakPolls, activePolls); }
    try {
      if (poll) await new Promise(resolve => setTimeout(resolve, 25));
      return await remote.fetch(url, init);
    } finally { if (poll) activePolls--; }
  };
  let telegram!: Telegram; let jira!: Jira;
  const { store, json, beforeClose } = await fixture(t, store => {
    jira = new Jira(store, { fetch: remote.fetch });
    telegram = new Telegram(store, jira, { fetch: transport, live: () => live }); return { telegram };
  });
  t.after(() => telegram.stop());
  const connection = (await json('/api/projects/ibird-react/telegram', 'PUT', { token: 'fixture-private' })).data;
  assert.equal(connection.configured, true); assert.equal(connection.paired, false); assert.match(connection.pairing_code, /^\d{6}$/);
  const message = (text: string, extra: Record<string, unknown> & { message_thread_id?: number } = {}, owner = 1) => ({ message_id: nextId++, from: { id: owner }, chat: { id: 10, type: forum ? 'supergroup' : 'private', is_forum: forum, title: 'Team' }, text, ...extra });
  let updateId = 1;
  const push = (message: any) => updates.push({ update_id: updateId++, message });
  telegram.start();
  push(message('/pair 000000', {}, 2)); push(message('/pair ' + connection.pairing_code));
  await until(async () => (await readSecrets(store)).projects?.['ibird-react']?.telegram?.owner_id === 1);
  await until(async () => calls.some(c => c.method === 'sendMessage' && c.body.text.startsWith('<b>Paired.</b>')));
  const callback = (data: string, message_id: number, owner = 1) => updates.push({ update_id: updateId++, callback_query: { id: 'cb-' + updateId, from: { id: owner }, data, message: message('', { message_id }) } });
  return { live, jiraRequests, store, json, beforeClose, telegram, jira, transport, peakPolls: () => peakPolls, calls, push, message, callback, rejectHTML: () => { rejectHTML = true; }, setForum: (value: boolean) => { forum = value; }, setFailed: (value: boolean) => { fail = value; }, setLimited: (check?: (method: string, body: any) => boolean) => { limited = check; } };
}

async function assertOpenLink(f: Awaited<ReturnType<typeof telegramFixture>>, message: number, data: string, path: string) {
  const from = f.calls.length;
  f.callback(data, message);
  const answer = await until(async () => f.calls.slice(from).find(c => c.method === 'answerCallbackQuery'));
  assert.equal(answer.body.text, undefined);
  const reply = f.calls.slice(from).find(c => c.method === 'sendMessage' && c.body.reply_parameters?.message_id === message);
  assert.equal(reply?.body.text.split('\n').at(-1), `Open on your Mac: http://127.0.0.1:${process.env.FOREMAN_PORT || '4317'}${path}`);
}

async function pressOldButton(f: Awaited<ReturnType<typeof telegramFixture>>, route: { id: string; message: number }, action: string) {
  const from = f.calls.length;
  f.callback(`f:${route.id}:${action}`, route.message);
  const reply = await until(async () => f.calls.slice(from).find(c => c.method === 'sendMessage' && c.body.reply_parameters?.message_id === route.message));
  const board = 'This is done on the board now. Nothing was changed.';
  assert.equal(f.calls.slice(from).find(c => c.method === 'answerCallbackQuery')?.body.text, board);
  assert.ok(reply.body.text.includes(board));
  return reply.body;
}

test('Telegram uses the board address for notice, chosen, card and proposal buttons', async t => {
  const f = await telegramFixture(t);
  const address = 'https://board.example.com';
  assert.equal((await f.json('/api/settings', 'PUT', { board_address: address, other_address: 'https://mac.example.ts.net' })).status, 200);
  const task = await f.store.createTask('ibird-react', { title: 'Check the board link', request: 'Check the link', lane: 'full' });
  const url = `${address}/t/${task.id}`;
  const open = (body: any) => body.reply_markup.inline_keyboard.flat().find((b: any) => b.text === 'Open the board');
  await f.store.transition(task.id, 'start-planning');
  await f.store.updateTask(task.id, record => ({ ...record, plan: '## Context\n\nCheck the linked board page.' }));
  await f.store.transition(task.id, 'plan-ready'); await f.telegram.idle();
  const notice = f.calls.find(c => c.method === 'sendMessage' && c.body.text.includes(task.id))!.body;
  assert.equal(notice.text, [
    '<b>Plan ready for you. Review the plan</b>',
    `<a href="${url}">Check the board link</a>\niBird React`,
    '<b>Plan in brief</b>\nCheck the linked board page.',
    '<blockquote expandable><b>Context</b>\n\nCheck the linked board page.</blockquote>',
    task.id,
  ].join('\n\n'));
  assert.equal(taskTitle({ title: 'x'.repeat(130) + ' rest of title' }, url), `<a href="${url}">…</a>`);
  assert.ok(!plain(notice.text).includes(url));
  assert.deepEqual(open(notice), { text: 'Open the board', url });

  await f.store.transition(task.id, 'approve'); await f.telegram.idle();
  const chosen = f.calls.find(c => c.method === 'editMessageText' && c.body.text.includes('Chosen: Approve plan'))!.body;
  assert.deepEqual(open(chosen), { text: 'Open the board', url });
  const from = f.calls.length;
  f.push(f.message('/task ' + task.id));
  const card = await until(async () => f.calls.slice(from).find(c => c.method === 'sendMessage' && c.body.text.includes(`<a href="${url}">Check the board link</a>`)));
  assert.deepEqual(open(card.body), { text: 'Open the board', url });

  const { propose } = await import('../src/core/proposals.ts');
  await propose(f.store, 'ibird-react', { kind: 'rule-add', title: 'Use project checks', why: 'Two corrections.', after: 'Use project checks.' });
  await f.telegram.idle();
  const proposal = f.calls.find(c => c.method === 'sendMessage' && c.body.text.includes('Use project checks'))!.body;
  assert.deepEqual(open(proposal), { text: 'Open the board', url: `${address}/p/ibird-react/context` });
});

test('Telegram acknowledges a queued chat once in the same thread and sends the answer', async t => {
  const f = await telegramFixture(t, true);
  await f.telegram.sendProjectMessage('ibird-react', 'Project chat');
  const incoming = f.message('Fix the board copy', { message_thread_id: 77 });
  f.push(incoming);
  const [message] = await until(async () => {
    const messages = await f.store.readChat('project', 'ibird-react');
    return messages.length && messages;
  });
  const replies = () => f.calls.filter(c => c.method === 'sendMessage' && c.body.reply_parameters?.message_id === incoming.message_id);
  await until(async () => replies().length);
  const received = '<b>Received. No reply needed yet</b>\n\nForeman has your message.';
  const updateText = (text: string) => '<b>Chat update. No reply needed yet</b>\n\n' + text;
  assert.deepEqual(replies().map(c => c.body.text), [received]);
  const reason = 'Waiting for a test run to finish (usually about 42180 min).';
  const displayedReason = reason.replace('42180 min', '29 days');
  await f.store.saveChat('project', 'ibird-react', { ...message, state: 'waiting', waiting_reason: reason });
  await f.store.saveChat('project', 'ibird-react', { ...message, state: 'waiting', waiting_reason: 'Getting the code ready.' });
  await f.telegram.idle();
  assert.deepEqual(replies().map(c => c.body.text), [received]);
  assert.equal(replies()[0].body.message_thread_id, incoming.message_thread_id);
  const now = Date.now;
  let elapsed = 0;
  t.mock.method(Date, 'now', () => now() + elapsed);
  const ready = 'Getting the code ready.';
  async function update(waiting_reason: string) {
    elapsed += 5 * 60_000;
    await f.store.saveChat('project', 'ibird-react', { ...message, state: 'waiting', waiting_reason });
    await f.telegram.idle();
  }
  await update(reason);
  await update(reason);
  await update(ready);
  assert.deepEqual(replies().map(c => c.body.text), [received, updateText(displayedReason), updateText(ready)]);
  await f.store.saveChat('project', 'ibird-react', { ...message, state: 'answered' });
  const paragraph = 'Here is the full explanation. '.repeat(12) + 'End of answer.';
  const code = '    return  result; // old → new 🪶';
  const answer = [paragraph, '', '- **Run `node · <files>🪶` now** at [the board](https://example.com?a=1&b=2).',
    '- **CHECK THE RESULTS**',
    '- [Unsafe link](javascript:alert(1))', '', '```js', code, '```',
    '| Step | Result |', '| --- | --- |', '| Check | Passed · ready✅ |'].join('\n');
  await f.store.saveChat('project', 'ibird-react', { ...message, id: 'reply', role: 'agent', state: 'answered', text: answer, reply_to: message.id });
  await f.telegram.idle();
  assert.deepEqual(replies().map(c => c.body.text), [received, updateText(displayedReason), updateText(ready),
    ['<b>iBird React: Chat reply. Reply if needed</b>', '', paragraph, '', '• <b>Run </b><code>node, &lt;files&gt;</code><b> now</b> at <a href="https://example.com/?[redacted]">the board</a>.',
      '• <b>Check the results</b>', '• Unsafe link', '', '<pre>    return  result; // old, new </pre>', 'Step, Result', 'Check, Passed, ready'].join('\n')]);
});

test('Telegram chat shows 42180 min as 29 days in prose and preserves code and link destinations', () => {
  const answer = chatAnswer('iBird React', [
    'Waiting 42180 min. **180 minutes** left. [12 min](https://example.com/42180%20min)',
    '`42180 min`', '```', '180 minutes', '```',
  ].join('\n'));
  assert.equal(answer, [
    '<b>iBird React: Chat reply. Reply if needed</b>', '',
    'Waiting 29 days. <b>3 hours</b> left. <a href="https://example.com/42180%20min">12 min</a>',
    '<code>42180 min</code>', '<pre>180 minutes</pre>',
  ].join('\n'));
});

test('Telegram sends a line holding a credential as plain redacted text and keeps other formatting', () => {
  const cases = [
    ['**Auth token:** made-up-value', 'Auth token: [redacted]'],
    ['**Admin password:** made-up-value', 'Admin password: [redacted]'],
    ['**Bot token**: made-up-value', 'Bot token: [redacted]'],
    ['`client secret`: made-up-value', 'client secret: [redacted]'],
    ['**Ship it today**', '<b>Ship it today</b>'],
  ];
  const answer = chatAnswer('iBird React', cases.map(([line]) => line).join('\n'));
  assert.equal(answer, ['<b>iBird React: Chat reply. Reply if needed</b>', '', ...cases.map(([, sent]) => sent)].join('\n'));
});

test('Telegram hides agent text while building the notice, before escaping, and keeps Foreman wording, links and buttons', () => {
  // Foreman's own link carries a query that redact() would mask if it ran over the finished message.
  const url = 'https://board.example.com/t/demo-1?token=made-up-link-value';
  const task: any = { id: 'demo-1', title: 'Rotate the key', state: 'stuck', needs_you: true, needs_you_reason: 'The review failed.',
    gates: [{ key: 'review', name: 'Adversarial review', why: '', status: 'failed', detail: '', rounds: 1 }] };
  const staged: any = { current_stage: 'Verify', stage_time: { working_ms: 0, waiting_ms: 0 } };
  // The caller hands over the raw finding. Masking after escaping would stop at the ";" in "&lt;" and leak the rest.
  const findings = [{ file: 'config/auth', text: 'password: made<up&value in <config>.' }];
  const { notice, replies, keyboard } = noticeWithButtons(task, 'iBird React', staged, url, 'r1', ['retry', 'open'], undefined, findings);
  assert.equal(notice, [
    '<b>Stuck in Verify. Check what stopped</b>',
    `<a href="${url}">Rotate the key</a>\niBird React`,
    'The review failed.',
    'Open the task to see what failed.',
    '<blockquote expandable><b>Findings</b>\n• config/auth: password: [redacted] in &lt;config&gt;.</blockquote>',
    'demo-1',
  ].join('\n\n'));
  assert.deepEqual(replies, []);
  assert.deepEqual(keyboard, [[{ text: 'Try again', callback_data: 'f:r1:retry' }], [{ text: 'Open the board', url }]]);
});

test('Telegram pairs once, ignores non-owner, sends needs-you once and applies board buttons', async t => {
  const f = await telegramFixture(t, true);
  const configured = (await f.json('/api/projects/ibird-react/connections')).data.telegram;
  assert.equal(configured.configured, true); assert.equal(configured.bot_username, 'foreman_test_bot');
  assert.ok(!JSON.stringify(configured).includes('fixture-private'));
  const task = await f.store.createTask('ibird-react', { title: 'Scroll', request: 'Fix', lane: 'full' });
  await f.store.transition(task.id, 'start-planning');
  await f.store.updateTask(task.id, task => ({ ...task, questions: ['Which screen?', 'Which view?'] }));
  await f.store.transition(task.id, 'ask'); await f.telegram.idle();
  const questionMessage = (await routing(f.store)).messages.find((r: any) => r.task === task.id && r.state === 'questions');
  assert.ok(f.calls.some(c => c.method === 'sendMessage' && c.body.text.includes('1. Which screen?') && c.body.text.includes('2. Which view?')));
  f.push(f.message('Why these questions?', { reply_to_message: { message_id: questionMessage.message } }));
  await until(async () => (await f.store.readChat('task', task.id)).length);
  assert.equal((await f.store.getTask(task.id)).state, 'questions');
  await f.store.transition(task.id, 'answer', 'The Guide screen, portrait view.');
  assert.match((await f.store.getTask(task.id)).owner_notes, /The Guide screen, portrait view/);
  await f.store.updateTask(task.id, task => ({ ...task, plan: '1. Fix scroll.\n2. Check it.' }));
  await f.store.transition(task.id, 'plan-ready'); await f.telegram.idle();
  const answered = f.calls.find(c => c.method === 'editMessageText' && c.body.message_id === questionMessage.message && c.body.text.includes('Chosen:'))!;
  assert.deepEqual(answered.body.reply_markup.inline_keyboard.flat().map((b: any) => b.text), ['Open']);
  await assertOpenLink(f, questionMessage.message, answered.body.reply_markup.inline_keyboard[0][0].callback_data, '/t/' + task.id);
  const sent = f.calls.find(c => c.method === 'sendMessage' && c.body.text.includes('<b>Plan in brief</b>'))!;
  assert.equal(sent.body.message_thread_id, 77); assert.match(sent.body.text, /Fix scroll/);
  assert.equal(f.calls.filter(c => c.method === 'createForumTopic').length, 1);
  assert.deepEqual(sent.body.reply_markup.inline_keyboard.flat().map((b: any) => b.text), ['Approve plan', 'Approve to backlog', 'To backlog', 'Open']);
  await f.store.activity(task.id, 'Reading a file'); await f.telegram.idle();
  assert.equal(f.calls.filter(c => c.method === 'sendMessage' && c.body.text.includes('<b>Plan in brief</b>')).length, 1);
  f.push(f.message('/new Unauthorized', { message_thread_id: 77 }, 2));
  await new Promise(resolve => setTimeout(resolve, 80)); assert.equal((await f.store.listTasks()).length, 1);
  assert.equal((await f.json('/api/projects/ibird-react/telegram', 'DELETE')).data.configured, false);
});

test('Telegram plan-ready notice shows the plan in brief and approves from the phone', async t => {
  const f = await telegramFixture(t, true);
  const context = 'Show the whole picture when it opens, then let you tap to zoom.';
  const finding = '- Keep the existing swipe gesture.';
  const plan = ['## Before you approve', finding, '## Outcome', 'Code changes', '## Context', context,
    '## Needs approval', '- Keep the **original** image.', '| Control | Effect |', '| --- | --- |', '| `Zoom` | [Opens the original](https://example.com) |',
    '## Done when', 'Earlier draft.', '## Files expected to change', '- image.ts', '- image.test.ts', '## Done when', 'The picture can be zoomed.'].join('\n\n');
  const create = async () => {
    const task = await f.store.createTask('ibird-react', { title: 'Show the whole picture', request: 'Fix the viewer', lane: 'full' });
    await f.store.transition(task.id, 'start-planning');
    await f.store.updateTask(task.id, task => ({ ...task, plan, files: ['image.ts', 'image.test.ts'] }));
    return task;
  };
  const publish = async (id: string) => {
    const before = f.calls.length;
    await f.store.transition(id, 'plan-ready'); await f.telegram.idle();
    const ref = (await routing(f.store)).messages.findLast((r: any) => r.task === id && r.state === 'plan-ready');
    const messages = f.calls.slice(before).filter(c => c.method === 'sendMessage').map(c => c.body);
    return { ref, messages, buttons: messages[0].reply_markup.inline_keyboard.flat() };
  };
  const press = async (route: { message: number }, button: any) => {
    const before = f.calls.length;
    f.callback(button.callback_data, route.message);
    return (await until(async () => f.calls.slice(before).find(c => c.method === 'answerCallbackQuery'))).body.text;
  };
  const task = await create();
  const { ref, messages: [notice], buttons } = await publish(task.id);
  const open = `Open on your Mac: http://127.0.0.1:${process.env.FOREMAN_PORT || '4317'}/t/${task.id}`;
  const quotedPlan = [
    '<b>Before you approve</b>', '• Keep the existing swipe gesture.', '<b>Outcome</b>', 'Code changes', '<b>Context</b>', context,
    '<b>Needs approval</b>', '• Keep the original image.', 'Control, Effect\n\n\nZoom, Opens the original',
    '<b>Done when</b>', 'Earlier draft.', '<b>Files expected to change</b>', '• image.ts', '• image.test.ts',
    '<b>Done when</b>', 'The picture can be zoomed.',
  ].join('\n\n');
  assert.equal(notice.text, [
    '<b>Plan ready for you. Review the plan</b>', 'Show the whole picture\niBird React', '<b>Plan in brief</b>\n' + context,
    'Expand the details to read the findings before approving.', '<blockquote expandable>' + quotedPlan + '</blockquote>', open, task.id,
  ].join('\n\n'));
  assert.deepEqual(buttons.map((b: any) => b.text), ['Approve plan', 'Approve to backlog', 'To backlog', 'Open']);
  assert.equal(await press(ref, buttons[0]), undefined);
  await f.telegram.idle();
  assert.ok(f.calls.some(c => c.method === 'editMessageText' && c.body.message_id === ref.message && c.body.text.includes('Chosen: Approve plan')));
  assert.equal((await f.store.getTask(task.id)).state, 'queued');
  assert.equal(await press(ref, buttons[0]), 'That action is no longer available.');
  assert.equal((await f.store.readEvents(task.id)).filter(e => e.type === 'approved').length, 1);

  const replan = await create();
  const old = await publish(replan.id);
  await f.store.transition(replan.id, 'change-plan');
  const longFinding = '<&>🪶'.repeat(950);
  const plan_findings = [{ problem: 'Review the gesture', suggestion: 'Keep swiping. '.repeat(140).trim() }, { problem: 'Review all the marked samples', suggestion: longFinding }];
  const savedFindings = [finding, ...plan_findings.map(({ problem, suggestion }) => `- ${problem} — Suggested fix: ${suggestion}`)].join('\n');
  await f.store.updateTask(replan.id, task => ({ ...task, plan_findings,
    plan: plan.replace(finding, savedFindings).replace(context, `${context} ${'Keep the images in order. '.repeat(35).trim()}`),
  }));
  const current = await publish(replan.id);
  assert.ok(current.messages.length > 1);
  assert.ok(current.messages.every(body => body.parse_mode === 'HTML' && plain(body.text).length <= 4000));
  assert.ok(current.messages.some(body => body.text.length > 4000));
  assert.ok(current.messages.slice(1).every(body => !body.reply_markup && body.reply_parameters.message_id === current.ref.message && body.message_thread_id === 77));
  const detail = current.messages.map(body => plain(body.text.match(/<blockquote expandable>([\s\S]+)<\/blockquote>/)![1])).join(' ');
  assert.match(detail, /Review the gesture — Suggested fix: Keep swiping\./);
  assert.equal(detail.match(/Review the gesture/g)?.length, 1);
  assert.equal(detail.match(/Keep the existing swipe gesture/g)?.length, 1);
  assert.match(detail, /Review all the marked samples — Suggested fix: <&>/);
  assert.equal(detail.match(/Review all the marked samples/g)?.length, 1);
  assert.equal(detail.match(/<&>/g)?.length, 950);
  assert.ok(!detail.includes('🪶'));
  assert.match(current.messages[0].text, /More on the board\./);
  // A notice whose keyboard has not been disabled must still fail the version check.
  const routes = await routing(f.store);
  routes.messages.find((r: any) => r.id === old.ref.id).active = true;
  await writeFile(await f.store.path('telegram-state.json'), JSON.stringify(routes));
  assert.equal(await press(old.ref, old.buttons[0]), 'That action is no longer available.');
  assert.equal((await f.store.getTask(replan.id)).state, 'plan-ready');
  assert.equal(await press(current.ref, current.buttons[1]), undefined);
  const saved = await f.store.getTask(replan.id);
  assert.equal(saved.state, 'queued');
  assert.equal(saved.backlog, true);

  await f.store.transition(task.id, 'start'); await f.store.transition(task.id, 'check');
  const check_steps = ['Open a photo and see the whole picture.', 'Tap it and check that it zooms.'];
  await f.store.updateTask(task.id, task => ({ ...task, result: `${context}\nSwipe still goes to the next photo.\n\nHow to check it:\nSee the steps.\n\nBranch: viewer`, check_steps }));
  await f.store.transition(task.id, 'ready'); await f.telegram.idle();
  const ready = f.calls.find(c => c.method === 'sendMessage' && c.body.text.includes('Ready for you'))!.body;
  assert.ok(ready.text.includes(`${context}\nSwipe still goes to the next photo.`));
  assert.ok(ready.text.includes(`<blockquote expandable><b>How to check it</b>\n1. ${check_steps[0]}\n2. ${check_steps[1]}</blockquote>`));
  assert.ok(ready.text.endsWith(open + '\n\n' + task.id));
  assert.deepEqual(ready.reply_markup.inline_keyboard.flat().map((b: any) => b.text), ['Open']);
});

test('Telegram keeps the plan-ready buttons working when a follow-up message is rate limited', async t => {
  const f = await telegramFixture(t);
  const task = await f.store.createTask('ibird-react', { title: 'Long plan', request: 'Fix the viewer', lane: 'full' });
  await f.store.transition(task.id, 'start-planning');
  const plan_findings = [1, 2].map(n => ({ problem: `Finding ${n}`, suggestion: 'Keep swiping. '.repeat(200).trim() }));
  await f.store.updateTask(task.id, task => ({ ...task, plan: '## Context\n\nShow the whole picture when it opens.', plan_findings }));
  f.setLimited((method, body) => method === 'sendMessage' && body.reply_parameters !== undefined);
  const before = f.calls.length;
  await f.store.transition(task.id, 'plan-ready'); await f.telegram.idle();
  f.setLimited();
  const sent = f.calls.slice(before).filter(c => c.method === 'sendMessage');
  assert.ok(sent.length > 1 && sent[0].body.reply_markup && sent.slice(1).every(c => c.body.reply_parameters));
  const state = await routing(f.store);
  const ref = state.messages.find((r: any) => r.task === task.id && r.state === 'plan-ready');
  assert.equal(ref?.active, true);
  assert.ok(sent.slice(1).every(c => c.body.reply_parameters.message_id === ref.message));
  assert.ok(state.notified[task.id]);
  assert.ok((await f.store.readEvents(task.id)).some(e => e.type === 'telegram-error'));
  const approve = sent[0].body.reply_markup.inline_keyboard.flat().find((b: any) => b.text === 'Approve plan');
  const from = f.calls.length;
  f.callback(approve.callback_data, ref.message);
  const answer = await until(async () => f.calls.slice(from).find(c => c.method === 'answerCallbackQuery'));
  assert.equal(answer.body.text, undefined);
  await f.telegram.idle();
  assert.equal((await f.store.getTask(task.id)).state, 'queued');
  assert.equal((await f.store.readEvents(task.id)).filter(e => e.type === 'approved').length, 1);
});

test('Telegram sends a single short Verify stop with the full review available through Open', async t => {
  const f = await telegramFixture(t);
  const project = await f.store.getProject('ibird-react');
  const name = 'Review <project>';
  await f.store.writeProject({ ...project, name });
  const task = await f.store.createTask(project.id, { title: 'Long review', request: 'Fix' });
  await f.store.updateTask(task.id, task => ({ ...task, state: 'running' }));
  await f.store.transition(task.id, 'check');
  const headline = 'Adversarial review still fails after two fix attempts: 2 blocking findings.';
  const next = 'The report explains both findings and where they were found. Open the report before choosing how to continue.';
  const longFinding = '<&>🪶'.repeat(420) + ' End of first finding.';
  await f.store.updateTask(task.id, task => ({ ...task, gates: [
    { key: 'review', name: 'Adversarial review', why: '', status: 'failed', detail: headline, rounds: 1 },
  ] }));
  await f.store.appendEvent(task.id, { t: new Date().toISOString(), type: 'gate-finished', text: headline, data: {
    gate: 'review', status: 'failed', findings: [
      { id: 'first', priority: 'P1', file: 'src/first.ts:10', text: longFinding },
      { id: 'second', priority: 'P2', file: 'src/second.ts:20', text: 'Second finding.' },
    ], notes: [{ id: 'note', priority: 'P3', text: 'Last note.' }],
  } });

  const before = f.calls.length;
  await f.store.transition(task.id, 'stuck', `${headline} ${next}`);
  await f.telegram.idle();

  const messages = f.calls.slice(before).filter(c => c.method === 'sendMessage').map(c => c.body);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, [
    '<b>Stuck in Verify. Check what stopped</b>', 'Long review\nReview &lt;project&gt;', headline + ' ' + next,
    'Open the task to see what failed.',
    '<blockquote expandable><b>Findings</b>\n• src/first.ts:10:…\n• src/second.ts:20: Second finding.</blockquote>',
    `Open on your Mac: http://127.0.0.1:${process.env.FOREMAN_PORT || '4317'}/t/${task.id}`, task.id,
  ].join('\n\n'));
  const open = messages[0].reply_markup.inline_keyboard.flat().find((b: any) => b.text === 'Open');
  const ref = (await routing(f.store)).messages.find((r: any) => r.task === task.id && r.state === 'stuck');
  f.callback(open.callback_data, ref.message);
  await until(async () => f.calls.some(c => c.method === 'sendMessage' && c.body.reply_parameters?.message_id === ref.message && c.body.text.includes('/t/' + task.id)));
  assert.equal((await f.store.getTask(task.id)).state, 'stuck');
});

test('Telegram leaves merge resolution approval to the portal', async t => {
  const f = await telegramFixture(t);
  const task = await f.store.createTask('ibird-react', { title: 'Review the merge', request: '' });
  const merge_review = { files: ['bird.ts'], head: 'head', incoming: 'incoming', index: 'index', hashes: ['a'.repeat(64)] };
  await f.store.updateTask(task.id, task => ({ ...task, state: 'landing', merge_review }));
  await f.store.transition(task.id, 'stuck', 'Review the proposed merge.');
  await f.telegram.idle();
  const ref = (await routing(f.store)).messages.find((r: any) => r.task === task.id && r.state === 'stuck');
  const notice = f.calls.find(c => c.method === 'sendMessage' && c.body.text.includes(task.id))!;
  const actions = notice.body.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data);
  assert.ok(actions.includes(`f:${ref.id}:open`));
  assert.ok(!actions.includes(`f:${ref.id}:use-resolution`));
  assert.deepEqual(actions, [`f:${ref.id}:open`]);
  await assertOpenLink(f, ref.message, actions[0], '/t/' + task.id);
});

test('a snoozed task is not sent again when Telegram restarts', async t => {
  const f = await telegramFixture(t);
  await f.telegram.stop();
  for (const title of ['Awake plan', 'Snoozed plan']) {
    const task = await f.store.createTask('ibird-react', { title, request: '' });
    await f.store.updateTask(task.id, task => ({ ...task, state: 'plan-ready', needs_you: true, needs_you_reason: 'Review the plan.',
      snooze: title === 'Snoozed plan' ? { state: 'plan-ready', reason: 'Review the plan.' } : undefined }));
  }
  const from = f.calls.length;
  const restarted = new Telegram(f.store, f.jira, { fetch: f.transport });
  restarted.start(); f.beforeClose(() => restarted.stop()); await restarted.idle();
  const messages = f.calls.slice(from).filter(call => call.method === 'sendMessage').map(call => call.body.text);
  assert.ok(messages.some(text => text.includes('Awake plan')));
  assert.ok(!messages.some(text => text.includes('Snoozed plan')));
});

test('Telegram persisted routes survive restart and ticket imports use Jira core tasks', async t => {
  const f = await telegramFixture(t, true);
  await f.jira.connect('ibird-react', { site: 'https://jira.example', email: 'test@example.com', token: 'jira-fixture' });
  await f.store.writeProject({ ...await f.store.getProject('ibird-react'), jira: { project: 'HELP' } });
  f.jiraRequests.length = 0;
  const task = await f.store.createTask('ibird-react', { title: 'Persisted task', request: 'Fix' });
  await f.store.transition(task.id, 'stuck', 'The check failed.'); await f.telegram.idle();
  const ref = (await routing(f.store)).messages.find((r: any) => r.task === task.id);
  const sentBefore = f.calls.filter(c => c.method === 'sendMessage' && c.body.text.includes('Persisted task')).length;
  await f.telegram.stop();
  const routes = await routing(f.store);
  const ticket = { id: 'face', message: 900, bot: ref.bot, chat: ref.chat, thread: ref.thread, project: task.project, ticket: 'HELP-57', active: true };
  routes.messages.push(ticket);
  await writeFile(await f.store.path('telegram-state.json'), JSON.stringify(routes));
  const restarted = new Telegram(f.store, f.jira, { fetch: f.transport }); restarted.start(); f.beforeClose(() => restarted.stop());
  // A worker checkpoint save must not stale a notification or send it again.
  await f.store.updateTask(task.id, task => task); await restarted.idle();
  assert.equal(f.calls.filter(c => c.method === 'sendMessage' && c.body.text.includes('Persisted task')).length, sentBefore);
  await assertOpenLink(f, ref.message, `f:${ref.id}:open`, '/t/' + task.id);
  for (let press = 0; press < 2; press++) {
    const reply = await pressOldButton(f, ticket, 'import');
    assert.ok(reply.text.endsWith('/p/' + task.project));
    assert.equal(reply.message_thread_id, ref.thread);
  }
  assert.deepEqual((await f.store.listTasks()).map(t => t.id), [task.id]);
  await f.jira.idle();
  assert.deepEqual(f.jiraRequests, []);
  f.push(f.message('What failed?', { reply_to_message: { message_id: ref.message }, message_thread_id: ref.thread }));
  await until(async () => (await f.store.readChat('task', task.id)).some(m => m.text === 'What failed?'));
  assert.equal((await f.store.getTask(task.id)).state, 'stuck');
  f.push(f.message('Explain this project.', { message_thread_id: 77 }));
  await until(async () => (await f.store.readChat('project', 'ibird-react')).length);
  assert.equal((await f.store.readChat('project', 'ibird-react'))[0].text, 'Explain this project.');
  await f.store.saveChat('project', 'ibird-react', { ...(await f.store.readChat('project', 'ibird-react'))[0], state: 'answered' });
  f.push(f.message('/new Another issue\nCheck this.', { message_thread_id: 77 }));
  const created = await until(async () => (await f.store.listTasks()).find(task => task.title === 'Another issue'));
  assert.equal(created.project, 'ibird-react'); assert.equal(created.request, 'Another issue\nCheck this.');
  assert.equal(created.backlog, true);
});

test('Telegram reconnects after polling failure and ignores another pairing attempt', async t => {
  const f = await telegramFixture(t);
  const before = f.calls.filter(c => c.method === 'getUpdates').length;
  f.setFailed(true);
  await until(async () => f.calls.filter(c => c.method === 'getUpdates').length > before);
  f.setFailed(false);
  f.push(f.message('/pair 123456', {}, 2));
  f.push(f.message('/status'));
  await until(async () => f.calls.some(c => c.method === 'sendMessage' && c.body.text.startsWith('<b>iBird React: Status. Nothing needs you</b>')));
  assert.equal((await readSecrets(f.store)).projects?.['ibird-react']?.telegram?.owner_id, 1);
});

test('Telegram links to proposals in the project topic', async t => {
  const f = await telegramFixture(t, true);
  const { propose, getProposal, decideProposal } = await import('../src/core/proposals.ts');
  await f.store.writeProject({ ...await f.store.getProject('ibird-react'), repo: f.store.root });
  const p = await propose(f.store, 'ibird-react', { kind: 'rule-add', title: 'Use project checks', why: 'Two corrections.', after: 'Use project checks.' });
  await f.telegram.idle();
  const sent = f.calls.find(c => c.method === 'sendMessage' && c.body.text.includes('Use project checks'));
  assert.ok(sent); assert.equal(sent.body.message_thread_id, 77);
  const long = proposalText('iBird React', { ...p, before: 'Old contents '.repeat(500), after: 'New contents '.repeat(500) }, '');
  assert.ok(plain(long).length <= 4000);
  assert.match(long, /<blockquote expandable>[\s\S]*<b>Before<\/b>\nOld contents[\s\S]*More on the board\.[\s\S]*<b>After<\/b>\nNew contents[\s\S]*More on the board\.<\/blockquote>$/);
  assert.deepEqual(sent.body.reply_markup.inline_keyboard.flat().map((b: any) => b.text), ['Open']);
  const ref = (await routing(f.store)).messages.find((r: any) => r.proposal === p.id);
  for (const action of ['approve', 'reject']) {
    const from = f.calls.length;
    f.callback(`f:${ref.id}:${action}`, ref.message);
    const redirect = await until(async () => f.calls.slice(from).find(c => c.method === 'sendMessage' && c.body.reply_parameters?.message_id === ref.message));
    assert.match(redirect.body.text, /This is done on the board now\. Nothing was changed\./);
    assert.ok(redirect.body.text.endsWith('/p/ibird-react'));
    assert.equal((await getProposal(f.store, p.id)).status, 'open');
  }
  await decideProposal(f.store, p.id, false); await f.telegram.idle();
  const rejected = f.calls.find(c => c.method === 'editMessageText' && c.body.message_id === ref.message && c.body.text.includes('Chosen: Rejected'))!;
  await assertOpenLink(f, ref.message, rejected.body.reply_markup.inline_keyboard[0][0].callback_data, '/p/ibird-react/context');
});


test('projects sharing a bot poll once and pairing codes bind the correct chat and topic', async t => {
  const f = await telegramFixture(t, true);
  await f.store.writeProject({ ...await f.store.getProject('ibird-react'), id: 'second', name: 'Second' });
  await f.json('/api/projects/second/telegram', 'PUT', { token: 'fixture-private' });
  const { data: second } = await f.json('/api/projects/second/telegram', 'PUT', { same_as: 'ibird-react' });
  assert.equal(second.configured, true); assert.equal(second.paired, false);
  assert.deepEqual(second.shares_bot_with, ['ibird-react']);
  assert.equal(Object.keys((await readSecrets(f.store)).bots ?? {}).length, 1);
  assert.equal(f.calls.filter(c => c.method === 'getMe').length, 2);
  const before = f.calls.filter(c => c.method === 'getUpdates' && c.body.timeout === 30).length;
  await new Promise(resolve => setTimeout(resolve, 450));
  const polls = f.calls.filter(c => c.method === 'getUpdates' && c.body.timeout === 30).length - before;
  assert.ok(polls >= 1 && polls <= 3, 'one poll loop for the shared token');
  assert.equal(f.peakPolls(), 1, 'shared projects must not overlap long polls');
  assert.equal(f.calls.filter(c => c.method === 'getUpdates' && c.body.timeout === 0).length, 1);
  f.push(f.message('/pair ' + second.pairing_code, { chat: { id: 20, title: 'Second chat', is_forum: true } }, 2));
  await until(async () => (await readSecrets(f.store)).projects?.second?.telegram?.owner_id === 2);
  const secrets = await readSecrets(f.store);
  assert.equal(secrets.projects?.['ibird-react']?.telegram?.owner_id, 1);
  assert.equal(secrets.projects?.['ibird-react']?.telegram?.chat_id, 10);
  assert.equal(secrets.projects?.second?.telegram?.chat_id, 20);
  for (const project of ['ibird-react', 'second']) {
    const task = await f.store.createTask(project, { title: project + ' needs you', request: '' });
    await f.store.transition(task.id, 'stuck', 'Check failed.');
  }
  await f.telegram.idle();
  assert.equal(f.calls.filter(c => c.method === 'createForumTopic').length, 2);
  f.push(f.message('/new First project', { message_thread_id: 77 }));
  f.push(f.message('/new Wrong topic', { chat: { id: 20 }, message_thread_id: 77 }, 2));
  f.push(f.message('/new Second project', { chat: { id: 20 }, message_thread_id: 78 }, 2));
  f.push(f.message('/new Wrong owner', { chat: { id: 20 }, message_thread_id: 78 }, 1));
  await until(async () => (await f.store.listTasks()).some(task => task.title === 'Second project'));
  const tasks = await f.store.listTasks();
  assert.equal(tasks.find(task => task.title === 'First project')?.project, 'ibird-react');
  assert.equal(tasks.find(task => task.title === 'Second project')?.project, 'second');
  assert.ok(!tasks.some(task => task.title === 'Wrong owner' || task.title === 'Wrong topic'));
  // The same chat still separates projects by topic, even when they have the same owner.
  const sameChat = (await f.json('/api/projects/second/telegram', 'PUT', { same_as: 'ibird-react' })).data;
  f.push(f.message('/pair ' + sameChat.pairing_code));
  await until(async () => (await readSecrets(f.store)).projects?.second?.telegram?.thread === 79);
  f.push(f.message('/new Shared topic', { message_thread_id: 79 }));
  await until(async () => (await f.store.listTasks()).some(task => task.title === 'Shared topic' && task.project === 'second'));
  f.push(f.message('/new Fix it', { chat: { id: 20 }, message_thread_id: 78 }, 2));
  f.push(f.message('/new second: Fix export', { message_thread_id: 1 }));
  await until(async () => (await f.store.listTasks()).some(task => task.title === 'Fix export' && task.project === 'second' && task.backlog));
  assert.ok(!(await f.store.listTasks()).some(task => task.title === 'Fix it'));
  // Plain chats need a project only when more than one connection matches.
  f.setForum(false);
  const firstPlain = (await f.json('/api/projects/ibird-react/telegram', 'PUT', { same_as: 'second' })).data;
  const secondPlain = (await f.json('/api/projects/second/telegram', 'PUT', { same_as: 'ibird-react' })).data;
  f.push(f.message('/pair ' + firstPlain.pairing_code));
  f.push(f.message('/pair ' + secondPlain.pairing_code));
  await until(async () => (await readSecrets(f.store)).projects?.second?.telegram?.owner_id === 1);
  assert.equal((await f.json('/api/projects/second/connections')).data.telegram.pairing_code, undefined);
  f.push(f.message('/new Fix it'));
  const hint = await until(async () => f.calls.find(c => c.method === 'sendMessage' && c.body.text.includes('Which project do you mean?')));
  assert.match(hint.body.text, /Name it with \/new project: text or \/status project\./);
  assert.equal(hint.body.reply_markup, undefined);
  f.push(f.message('/new second: Plain task'));
  await until(async () => (await f.store.listTasks()).some(task => task.title === 'Plain task' && task.project === 'second'));
  await until(async () => f.calls.some(c => c.method === 'sendMessage' && c.body.text.startsWith('<b>Saved to the backlog. Start when you’re ready</b>\n\nPlain task')));
  assert.ok(!(await f.store.listTasks()).some(task => task.title === 'Fix it'));
  for (const task of await f.store.listTasks('second')) if (!task.backlog || !['inbox', 'queued'].includes(task.state)) await f.store.transition(task.id, 'cancel');
  assert.equal((await f.json('/api/projects/second/remove', 'DELETE')).data.removed, true);
  f.push(f.message('/new Still in this chat'));
  await until(async () => (await f.store.listTasks('ibird-react')).some(task => task.title === 'Still in this chat'));
  await f.store.moveProject({ folder: (await f.store.removedProjects())[0].folder });
  await f.json('/api/projects/second/telegram', 'DELETE');
  assert.equal(Object.keys((await readSecrets(f.store)).bots ?? {}).length, 1);
  await f.json('/api/projects/ibird-react/telegram', 'DELETE');
  assert.equal(Object.keys((await readSecrets(f.store)).bots ?? {}).length, 0);
});


test('Telegram retries rejected HTML once as plain text, preserving literal text', async t => {
  const f = await telegramFixture(t);
  const calls: any[] = [];
  const telegram = new Telegram(f.store, f.jira, { fetch: async (_url, init) => {
    const body = JSON.parse(String(init?.body)); calls.push(body);
    return body.parse_mode === 'HTML'
      ? new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: can't parse entities" }), { status: 400 })
      : new Response(JSON.stringify({ ok: true, result: { message_id: 900 } }));
  } });
  assert.equal(await telegram.sendProjectMessage('ibird-react', '<b>Title &amp; &lt;literal&gt;</b>\n\n<blockquote expandable>• <a href="https://example.com">Read the plan</a></blockquote>', { html: true }), true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].parse_mode, 'HTML');
  assert.equal(calls[1].parse_mode, undefined);
  assert.equal(calls[1].text, 'Title & <literal>\n\n• Read the plan');
  assert.equal(calls[1].chat_id, calls[0].chat_id);
});

test('Telegram hides a fake key in plans and review findings in HTML and plain text', async t => {
  const f = await telegramFixture(t);
  f.rejectHTML();
  const task = await f.store.createTask('ibird-react', { title: 'Check notices', request: 'Check notice delivery', lane: 'full' });
  const fakeKey = 'sk-made-up-for-telegram';
  const fakePassword = 'demo-value';
  const fakeToken = 'demo-token';
  const markdown = `**Password:** ${fakePassword}\n**\`token\`**: ${fakeToken}`;
  const maskedLabels = 'Password: [redacted]\ntoken: [redacted]';
  const checkDelivery = async (send: () => Promise<unknown>, text: string) => {
    const before = f.calls.length;
    await send();
    await f.telegram.idle();
    const bodies = f.calls.slice(before).filter(call => call.method === 'sendMessage').map(call => call.body);
    assert.deepEqual(bodies.map(body => body.parse_mode), ['HTML', undefined]);
    for (const body of bodies) {
      assert.ok([fakeKey, fakePassword, fakeToken].every(value => !body.text.includes(value)));
    }
    assert.ok(bodies[0].text.includes(text.replace('<example>', '&lt;example&gt;')));
    assert.ok(bodies[1].text.includes(text));
  };

  await f.store.transition(task.id, 'start-planning');
  await f.store.updateTask(task.id, record => ({ ...record, plan: `## Summary\n\nRemove ${fakeKey} from <example>.\n${markdown}` }));
  await checkDelivery(() => f.store.transition(task.id, 'plan-ready'), `Remove [redacted] from <example>.\n${maskedLabels}`);

  await f.store.updateTask(task.id, record => ({ ...record, state: 'running' }));
  await f.store.transition(task.id, 'check');
  await f.store.updateTask(task.id, record => ({ ...record, gates: [
    { key: 'review', name: 'Adversarial review', why: '', status: 'failed', detail: 'Review failed.', rounds: 1 },
  ] }));
  await f.store.appendEvent(task.id, { t: new Date().toISOString(), type: 'gate-finished', text: 'Review failed.', data: {
    gate: 'review', status: 'failed', findings: [{ file: 'config/auth', text: `password: ${fakePassword} in <example>.\n${markdown}` }],
  } });
  await checkDelivery(() => f.store.transition(task.id, 'stuck'), `config/auth: password: [redacted] in <example>. ${maskedLabels.replace('\n', ' ')}`);

  const incoming = f.message('Explain the finding');
  f.push(incoming);
  const [message] = await until(async () => {
    const messages = await f.store.readChat('project', task.project);
    return messages.length && messages;
  });
  await until(async () => f.calls.some(call => call.method === 'sendMessage' &&
    call.body.reply_parameters?.message_id === incoming.message_id && !call.body.parse_mode));
  await checkDelivery(() => f.store.saveChat('project', task.project, {
    ...message, id: 'redaction-reply', role: 'agent', state: 'answered', text: markdown, reply_to: message.id,
  }), maskedLabels);
});

test('Telegram puts the portal recommendation first and applies that decision', async t => {
  const f = await telegramFixture(t);
  const task = await f.store.createTask('ibird-react', { title: 'Pick a fix', request: 'Fix it' });
  const choices = [{ label: 'Basic logging', effect: 'Change the broken part.', action: 'code' }, { label: 'Basic metrics', effect: 'Use the stable path.', action: 'report' }];
  const decision = { headline: 'The current approach is blocked', report: 'The old service is unavailable.\n\n| Name | N |\n| --- | --- |', choices };
  const running = await f.store.updateTask(task.id, task => ({ ...task, state: 'running', decision }));
  const ask = makeAsk('decide', running, '', { head: '', base: '', dirty: false });
  const option = choices[1].label + ' — ' + choices[1].effect;
  for (let i = 0; i < 3; i++) {
    const at = (offset: number) => new Date(Date.now() - (3 - i) * 60000 + offset).toISOString();
    await f.store.appendEvent(task.id, { t: at(0), type: 'decision-needed', text: 'Needs your decision.', data: { from: 'running', to: 'decision', ask } });
    await f.store.appendEvent(task.id, { t: at(1000), type: 'decided', text: option, data: { from: 'decision', to: 'queued', action: 'choose', note: option } });
    await f.store.appendEvent(task.id, { t: at(2000), type: 'ready', text: 'Ready.', data: { from: 'checking', to: 'ready' } });
  }
  await f.store.transition(task.id, 'decide', undefined, undefined, { ask }); await f.telegram.idle();
  const sent = f.calls.find(c => c.method === 'sendMessage' && c.body.text.includes('Recommended: Choice 2. Basic [redacted]'))!;
  assert.equal(sent.body.text, [
    '<b>Needs your decision</b>', 'Pick a fix\niBird React', 'The current approach is blocked', 'Recommended: Choice 2. Basic [redacted]',
    '<blockquote expandable>The old service is unavailable.\n\nName, N\n\n<b>Choices</b>\n• Choice 1. Basic [redacted]: Change the broken part.\n• Choice 2. Basic [redacted]: Use the stable path.</blockquote>',
    `Open on your Mac: http://127.0.0.1:${process.env.FOREMAN_PORT || '4317'}/t/${task.id}`, task.id,
  ].join('\n\n'));
  assert.deepEqual(sent.body.reply_markup.inline_keyboard.flat().map((b: any) => b.text), ['Choice 2. Basic [redacted]', 'Choice 1. Basic [redacted]', 'Open']);
  const ref = (await routing(f.store)).messages.find((r: any) => r.task === task.id && r.state === 'decision');
  f.callback(sent.body.reply_markup.inline_keyboard[0][0].callback_data, ref.message);
  await until(async () => (await f.store.getTask(task.id)).state === 'queued');
  assert.match((await f.store.getTask(task.id)).request, /Use the stable path/);
});

test('Telegram announces only the finished successful release in the project topic', async t => {
  const f = await telegramFixture(t, true);
  const start = f.calls.length;
  const carried = await f.store.createTask('ibird-react', { title: 'Fix the viewer', request: '' });
  const release = { running: false, build: '240', carried: [carried.id], ok: true };
  f.store.changes.emit('release', 'ibird-react', { ...release, running: true });
  f.store.changes.emit('release', 'ibird-react', { ...release, ok: false });
  f.store.changes.emit('release', 'ibird-react', release);
  await f.telegram.idle();
  const sent = f.calls.slice(start).filter(c => c.method === 'sendMessage');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.text, '<b>iBird React: Build 240 is out. No action needed</b>\n\n<b>Included in the build (1)</b>\n• Fix the viewer');
  assert.equal(sent[0].body.message_thread_id, 77);
});

test('Telegram backlog pages keep their order and refresh the same message', async t => {
  const f = await telegramFixture(t);
  const ids = [];
  for (let i = 0; i < 45; i++) ids.push((await f.store.createTask('ibird-react', { title: 'Saved ' + i, request: '', backlog: true })).id);
  const tasks = await f.store.listTasks();
  const routes = await routing(f.store);
  const list = { id: 'face', chat: 10, message: 900, project: 'ibird-react', active: true, list: { kind: 'backlog', filter: '', page: 0 }, items: ids.slice(0, 10) };
  routes.messages.push(list);
  await writeFile(await f.store.path('telegram-state.json'), JSON.stringify(routes));
  const from = f.calls.length;
  f.push(f.message('/backlog'));
  const unknown = await until(async () => f.calls.slice(from).find(c => c.method === 'sendMessage'));
  assert.equal(unknown.body.text, '<b>I don’t know /backlog.</b>\n\nSend /help to see what I can do.');
  assert.equal(unknown.body.reply_markup, undefined);
  for (const action of ['page-1', 'page-2', 'page-3', 'page-4', 'refresh', 'refresh', 'start-0']) {
    const reply = await pressOldButton(f, list, action);
    assert.ok(reply.text.endsWith('/p/ibird-react'));
    assert.equal(reply.reply_markup, undefined);
  }
  assert.ok(!f.calls.slice(from).some(c => c.method.startsWith('editMessage')));
  assert.deepEqual(await routing(f.store), routes);
  assert.deepEqual(await f.store.listTasks(), tasks);
});

test('Telegram moves tasks through cards, lists, commands and confirmed stop proposals', async t => {
  const f = await telegramFixture(t, true);
  for (const source of ['notice', 'card']) {
    const task = await f.store.createTask('ibird-react', { title: 'Upgrade', request: 'Upgrade it', lane: 'full' });
    const from = f.calls.length;
    if (source === 'notice') {
      await f.store.transition(task.id, 'start-planning');
      await f.store.transition(task.id, 'plan-ready');
      await f.telegram.idle();
    } else {
      f.push(f.message('/task ' + task.id, { message_thread_id: 77 }));
    }
    const { body } = await until(async () => f.calls.slice(from).find(c => c.method === 'sendMessage'));
    const buttons = body.reply_markup.inline_keyboard.flat();
    const move = buttons.find((b: any) => b.text === 'To backlog');
    const open = buttons.find((b: any) => b.text === 'Open');
    assert.equal(move.text, 'To backlog');
    assert.equal(open.text, 'Open');
    assert.deepEqual(buttons.map((b: any) => b.text), source === 'notice' ? ['Approve plan', 'Approve to backlog', 'To backlog', 'Open'] : ['To backlog', 'Open']);
    const route = await until(async () => (await routing(f.store)).messages.find((r: any) => move.callback_data.startsWith('f:' + r.id + ':')));
    f.callback(move.callback_data, route.message, 2);
    f.push(f.message('/help', { message_thread_id: 77 }));
    await until(async () => f.calls.slice(from).some(c => c.method === 'sendMessage' && c.body.text.includes('<b>Foreman help for ')));
    assert.ok(!(await f.store.getTask(task.id)).backlog);
    f.callback(move.callback_data, route.message);
    const edited = await until(async () => f.calls.slice(from).find(c => c.method === 'editMessageText' && c.body.message_id === route.message && c.body.text.includes('Moved to the backlog')));
    assert.deepEqual(edited.body.reply_markup.inline_keyboard, []);
    assert.equal((await f.store.getTask(task.id)).backlog, true);
    assert.equal((await f.store.readEvents(task.id)).at(-1)?.type, 'backlogged');
  }
  const task = await f.store.createTask('ibird-react', { title: 'Upgrade in progress', request: 'Upgrade it' });
  await f.store.updateTask(task.id, saved => ({ ...saved, state: 'running' }));
  const tasks = await f.store.listTasks();
  const events = await f.store.readEvents(task.id);
  const send = async (text: string) => {
    const from = f.calls.length;
    f.push(f.message(text, { message_thread_id: 77 }));
    return (await until(async () => f.calls.slice(from).find(c => c.method === 'sendMessage'))).body;
  };
  const card = await send('/task ' + task.id);
  assert.deepEqual(card.reply_markup.inline_keyboard.flat().map((b: any) => b.text), ['Open']);
  const routes = await until(async () => {
    const saved = await routing(f.store);
    if (saved.messages.some((r: any) => r.task === task.id && r.card)) return saved;
  });
  const { bot, chat, thread, project, state, version } = routes.messages.find((r: any) => r.task === task.id && r.card);
  const stop = { id: 'fade', message: 900, bot, chat, thread, project, task: task.id, state, version, stopChoice: true, active: true };
  const confirm = { ...stop, id: 'cafe', message: 901, confirmCancel: true };
  const group = { id: 'aced', message: 902, bot, chat, thread, project, active: true, stops: [task.id], groupStop: true, versions: [version + '/' + state] };
  routes.messages.push(stop, confirm, group);
  await writeFile(await f.store.path('telegram-state.json'), JSON.stringify(routes));
  for (const [ref, action] of [[group, 'stop-0'], [group, 'stop-all'], [stop, 'stop-backlog'], [stop, 'cancel'], [stop, 'never-mind'], [confirm, 'confirm-cancel']] as const) {
    const reply = await pressOldButton(f, ref, action);
    assert.ok(reply.text.endsWith(ref === group ? '/p/' + project : '/t/' + task.id));
  }
  assert.deepEqual(await routing(f.store), routes);
  const number = String(Number(task.id.split('-').at(-1)));
  for (const command of ['/running', '/needs', '/next', '/backlog_task ' + number, '/backlog-task ' + number, '/stop ' + number, '/stop', '/stop all']) {
    const reply = await send(command);
    assert.equal(reply.text, `<b>I don’t know ${command.split(' ')[0]}.</b>\n\nSend /help to see what I can do.`);
    assert.equal(reply.reply_markup, undefined);
  }
  const status = await send('/status');
  assert.match(status.text, /No tasks are running/);
  assert.equal(status.reply_markup, undefined);
  const phrases = [task.id, 'stop everything on iBird', 'stop ibird ' + number + ' and put it back on the backlog', 'pause the upgrade task', 'start ' + task.id];
  for (const phrase of phrases) assert.match((await send(phrase)).text, /^<b>Received\. No reply needed yet<\/b>/);
  assert.deepEqual((await f.store.readChat('project', project)).map(m => m.text), phrases);
  assert.deepEqual(await f.store.listTasks(), tasks);
  assert.deepEqual(await f.store.readEvents(task.id), events);
});

test('Telegram starts a fresh backlog task once from a receipt, card or chat answer', async t => {
  const f = await telegramFixture(t);
  const project = 'ibird-react';
  const send = async (text: string, extra = {}) => {
    const from = f.calls.length;
    f.push(f.message(text, extra));
    return (await until(async () => f.calls.slice(from).find(c => c.method === 'sendMessage'))).body;
  };
  const buttons = (body: any) => body.reply_markup.inline_keyboard.flat().map((button: any) => button.text);
  const routeFor = async (body: any) => {
    const id = body.reply_markup.inline_keyboard[0][0].callback_data.split(':')[1];
    return until(async () => (await routing(f.store)).messages.find((ref: any) => ref.id === id));
  };
  const press = async (ref: { id: string; message: number }, action = 'start') => {
    const from = f.calls.length;
    f.callback(`f:${ref.id}:${action}`, ref.message);
    const answer = await until(async () => f.calls.slice(from).find(c => c.method === 'answerCallbackQuery'));
    return { text: answer.body.text, reply: f.calls.slice(from).find(c => c.method === 'sendMessage')?.body.text };
  };
  const unavailable = 'That action is no longer available.';
  const approveReply = '<b>Started. No action needed yet</b>\n\nIt will plan and then ask you to approve.';

  const receipt = await send('/new full: Add a footer note');
  assert.deepEqual(buttons(receipt), ['Start now']);
  const ref = await routeFor(receipt);
  const id = ref.start;
  const original = await f.store.readEvents(id);
  assert.equal((await press(ref, 'accept')).text, 'This is done on the board now. Nothing was changed.');
  const waiting = await f.store.getTask(id);
  assert.equal(waiting.backlog, true);
  assert.equal(waiting.state, 'inbox');
  assert.equal(waiting.landing, undefined);
  assert.deepEqual(await f.store.readEvents(id), original);
  assert.deepEqual(await press(ref), { text: undefined, reply: approveReply });
  assert.equal((await f.store.getTask(id)).backlog, false);
  const released = await f.store.readEvents(id);
  assert.deepEqual(released.slice(original.length).map(event => event.type), ['released']);
  assert.equal((await press(ref)).text, unavailable);
  assert.deepEqual(await f.store.readEvents(id), released);

  await f.store.editTask(id, { backlog: true });
  const returned = await send('/task ' + id);
  assert.deepEqual(buttons(returned), ['Open']);
  const backlogged = await f.store.readEvents(id);
  assert.equal((await press(await routeFor(returned))).text, unavailable);
  assert.deepEqual(await f.store.readEvents(id), backlogged);

  const full = await f.store.createTask(project, { title: 'Check a card', request: '', backlog: true, lane: 'full' });
  const card = await send('/task ' + full.id);
  assert.deepEqual(buttons(card), ['Start now', 'Open']);
  await f.store.appendEvent(full.id, { t: new Date().toISOString(), type: 'inbox', text: 'Updated the task state.', data: { from: 'inbox', to: 'inbox' } });
  const stale = await f.store.readEvents(full.id);
  assert.equal((await press(await routeFor(card))).text, unavailable);
  assert.deepEqual(await f.store.readEvents(full.id), stale);
  assert.equal((await f.store.getTask(full.id)).backlog, true);
  const fresh = await routeFor(await send('/task ' + full.id));
  assert.deepEqual(await press(fresh), { text: undefined, reply: approveReply });
  assert.equal((await f.store.getTask(full.id)).backlog, false);
  const refreshed = f.calls.find(c => c.method === 'editMessageText' && c.body.message_id === fresh.message)!.body;
  assert.deepEqual(buttons(refreshed), ['To backlog', 'Open']);
  assert.equal((await routeFor(refreshed)).active, true);

  const quick = await f.store.createTask(project, { title: 'Quick footer edit', request: '', backlog: true, lane: 'fast' });
  assert.match((await send('start ' + quick.id)).text, /^<b>Received\. No reply needed yet<\/b>/);
  assert.equal((await f.store.getTask(quick.id)).backlog, true);
  const [owner] = await f.store.readChat('project', project);
  assert.equal(owner.text, 'start ' + quick.id);
  await f.store.saveChat('project', project, { ...owner, id: 'start-answer', role: 'agent', state: 'answered', text: 'The task is in the backlog.', reply_to: owner.id });
  await f.telegram.idle();
  const reply = f.calls.find(c => c.method === 'sendMessage' && c.body.text.endsWith('The task is in the backlog.'))!.body;
  assert.deepEqual(buttons(reply), ['Start now']);
  assert.deepEqual(await press(await routeFor(reply)), { text: undefined, reply: '<b>Started. No action needed yet</b>\n\nIt will come back when it is ready to accept.' });
  assert.equal((await f.store.getTask(quick.id)).backlog, false);

  const research = await f.store.createTask(project, { title: 'Research footer options', request: '', kind: 'research', backlog: true });
  const researchCard = await send('/task ' + research.id);
  assert.deepEqual(buttons(researchCard), ['Open']);
  const researchEvents = await f.store.readEvents(research.id);
  assert.equal((await press(await routeFor(researchCard))).text, unavailable);
  assert.deepEqual(await f.store.readEvents(research.id), researchEvents);
});

test('Telegram answers removed buttons with a board link and acts only on the kept actions', async t => {
  const f = await telegramFixture(t);
  const project = 'ibird-react';
  await f.jira.connect(project, { site: 'https://jira.example', email: 'test@example.com', token: 'jira-fixture' });
  await f.store.writeProject({ ...await f.store.getProject(project), jira: { project: 'HELP', start_status: 'In Progress' } });
  f.jiraRequests.length = 0;
  f.jira.start();
  f.beforeClose(() => f.jira.stop());

  const keyboard = (body: any) => body.reply_markup.inline_keyboard.flat().map((b: any) => b.text);
  const send = async (text: string, extra = {}) => {
    const from = f.calls.length;
    f.push(f.message(text, extra));
    return (await until(async () => f.calls.slice(from).find(c => c.method === 'sendMessage'))).body;
  };
  const notice = (task: string, text: string) => f.calls.find(c => c.method === 'sendMessage' && c.body.text.includes(task) && c.body.text.includes(text))!.body;
  const photo = [{ file_id: 'fixture-photo' }];
  const task = await f.store.createTask(project, { title: 'Waiting to retry', request: 'Fix it', jira_key: 'HELP-57' });
  const reason = 'Ran out of its time budget.';
  // Another task's folder can be listed before task.md is available.
  t.mock.method(f.store, 'listTaskSummaries', async () => {
    throw new ForemanError('That file could not be found.', 404, 'NOT_FOUND');
  }, { times: 1 });
  await f.store.transition(task.id, 'stuck', reason);
  const landing = await f.store.createTask(project, { title: 'Waiting to land', request: 'Fix it' });
  await f.store.updateTask(landing.id, t => ({ ...t, state: 'landing', landing: { checks_pending: true } }));
  await f.store.transition(landing.id, 'stuck', reason);
  await f.telegram.idle();
  assert.deepEqual(keyboard(notice(task.id, reason)), ['Give it more time', 'Try again', 'Open']);
  assert.deepEqual(keyboard(notice(landing.id, reason)), ['Open']);

  const choices = [
    { label: 'Close it', effect: 'Finish with a report.', action: 'none' },
    { label: 'Accept the earlier work', effect: 'Continue from the earlier work.', action: 'code' },
    { label: 'Leave it here', effect: 'Keep the report.' },
  ];
  const decision = { headline: 'Pick a path', report: 'The earlier work is available to continue.', choices };
  const decisionTask = await f.store.createTask(project, { title: 'Pick a path', request: 'Fix it' });
  const review = await f.store.createTask(project, { title: 'Review gate', request: 'Fix it' });
  for (const [draft, gate] of [[decisionTask, undefined], [review, 'review']] as const) {
    await f.store.updateTask(draft.id, t => ({ ...t, state: 'running', decision: { ...decision, gate } }));
    await f.store.transition(draft.id, 'decide');
  }
  await f.telegram.idle();
  assert.deepEqual(keyboard(notice(decisionTask.id, 'Pick a path')), ['Accept the earlier work', 'Open']);
  assert.deepEqual(keyboard(notice(review.id, 'Review gate')), ['Open']);

  const routes = await routing(f.store);
  const stuck = routes.messages.find((r: any) => r.task === task.id && r.state === 'stuck');
  const pick = routes.messages.find((r: any) => r.task === decisionTask.id);
  const seed = (message: number, fields: object) => {
    const route = { id: message.toString(16), bot: stuck.bot, chat: stuck.chat, project, message, active: true, ...fields };
    routes.messages.push(route);
    return route;
  };
  const list = seed(900, { list: { kind: 'backlog', filter: '', page: 0 }, items: [task.id, landing.id] });
  const picker = seed(901, { draft: {}, choices: [project] });
  const ticket = seed(902, { ticket: 'HELP-57' });
  const intake = seed(903, { task: task.id, intake: true });
  const prompt = seed(904, { task: task.id, note: 'retry', active: false });
  const rename = seed(905, { task: task.id, rename: true });
  const draft = seed(906, { draft: { source: 907 } });
  const inactive = seed(908, { task: task.id, active: false });
  await writeFile(await f.store.path('telegram-state.json'), JSON.stringify(routes));

  const board = 'This is done on the board now. Nothing was changed.';
  for (const [ref, action] of [
    [stuck, 'accept'], [stuck, 'cancel'], [stuck, 'retry-note'], [stuck, 'confirm-cancel'], [stuck, 'approve'],
    [pick, 'choose-0'], [list, 'page-1'], [list, 'refresh'], [picker, 'pick-0'], [ticket, 'import'], [intake, 'rename'], [intake, 'open'],
    [inactive, 'retry'], [{ id: 'dead', message: 909 }, 'retry'],
  ] as const) {
    const from = f.calls.length;
    f.callback(`f:${ref.id}:${action}`, ref.message);
    const reply = (await until(async () => f.calls.slice(from).find(c => c.method === 'sendMessage' && c.body.reply_parameters?.message_id === ref.message))).body;
    assert.match(reply.text, /This is done on the board now\. Nothing was changed\./);
    assert.ok(reply.text.includes('Open on your Mac: http://127.0.0.1:'));
    assert.ok(reply.text.endsWith(ref.task ? '/t/' + ref.task : '/p/' + project));
    assert.ok(f.calls.slice(from).some(c => c.method === 'answerCallbackQuery' && c.body.text === board));
  }
  assert.deepEqual(await routing(f.store), routes);
  assert.ok(!f.calls.some(c => c.method === 'editMessageText' && c.body.message_id === list.message));
  assert.equal((await f.store.getTask(task.id)).state, 'stuck');
  assert.equal((await f.store.getTask(decisionTask.id)).state, 'decision');

  for (const old of [prompt, rename, intake, draft]) {
    const reply = await send(old === prompt ? 'Please change this.' : '/new https://example.com/old-reply', { reply_to_message: { message_id: old.message }, photo });
    if (old === draft) assert.match(reply.text, /^<b>Description needed<\/b>\n\nSend \/new with the whole description/);
    else {
      assert.ok(reply.text.includes(board));
      assert.ok(reply.text.endsWith('/t/' + task.id));
    }
  }
  assert.equal((await f.store.readChat('project', project)).length, 0);
  assert.equal((await f.store.readChat('task', task.id)).length, 0);
  assert.equal((await f.store.getTask(task.id)).request, 'Fix it');
  assert.equal((await f.store.listTasks()).length, 4);

  const plain = ['stop ' + task.id, 'pause it', 'start ' + task.id, task.id, 'what needs me', "what's running"];
  for (const text of plain) assert.match((await send(text)).text, /^<b>Received\. No reply needed yet<\/b>/);
  const projectChat = await f.store.readChat('project', project);
  assert.deepEqual(projectChat.map(message => message.text), plain);
  assert.equal((await f.store.getTask(task.id)).state, 'stuck');
  assert.equal((await f.store.getTask(decisionTask.id)).state, 'decision');
  assert.equal((await f.store.listTasks()).length, 4);
  const running = 'No tasks are running. Two are stuck, and two are waiting for a decision.';
  await f.store.saveChat('project', project, { ...projectChat.at(-1)!, id: 'status-reply', role: 'agent', state: 'answered', text: running, reply_to: projectChat.at(-1)!.id });
  await f.telegram.idle();
  const runningReply = f.calls.find(c => c.method === 'sendMessage' && c.body.text.endsWith(running));
  assert.ok(runningReply);
  assert.equal(runningReply.body.reply_markup, undefined);
  await send('', { caption: 'Try the helper.', reply_to_message: { message_id: stuck.message }, photo });
  const [question] = await f.store.readChat('task', task.id);
  assert.equal(question.text, 'Try the helper.');
  assert.equal(question.suggest_action, 'retry');
  await f.store.saveChat('task', task.id, { ...question, id: 'agent-reply', role: 'agent', state: 'answered', text: 'The helper could work.', reply_to: question.id });
  await f.telegram.idle();
  assert.equal(notice(task.id, 'The helper could work.').reply_markup, undefined);
  const answer = (await routing(f.store)).messages.findLast((r: any) => r.task === task.id && !r.incoming && r.id !== stuck.id);
  await send('How would that work?', { reply_to_message: { message_id: answer.message } });
  assert.equal((await f.store.readChat('task', task.id)).at(-1)?.text, 'How would that work?');
  assert.deepEqual((await f.store.getTask(task.id)).attachments, []);
  assert.ok(!f.calls.some(c => c.method === 'getFile'));

  await f.store.appendEvent(landing.id, { t: new Date(Date.now() - 3 * 86_400_000).toISOString(),
    type: 'stuck', text: 'Waiting for the landing check.', data: { from: 'landing', to: 'stuck' } });
  await f.store.updateTask(landing.id, record => ({ ...record, needs_you_reason: 'Waiting 42180 min.' }));
  const status = await send('/status ibird-react');
  assert.equal(status.reply_markup, undefined);
  assert.equal(status.parse_mode, 'HTML');
  assert.match(status.text, /^<b>iBird React: Status\. 4 tasks need you<\/b>/);
  assert.match(status.text, /<b>Make a decision \(2\)<\/b>\n• Pick a path[^\n]+\n• Review gate[^\n]+/);
  assert.ok(status.text.includes(`<b>Stuck (2)</b>\n• Waiting to land, 3 days. Waiting 29 days. (${landing.id})\n• Waiting to retry,`));
  assert.ok(status.text.includes(task.id));
  assert.deepEqual(f.calls.find(c => c.method === 'setMyCommands')?.body.commands.map((c: any) => c.command), ['status', 'task', 'new', 'help']);
  assert.equal((await send('/help')).text.split('\n')[0], '<b>Foreman help. No action needed</b>');
  assert.equal((await send('/start')).text, "<b>Connect Foreman to this chat</b>\n\nTo connect this chat, send /pair and the six-digit code from the project's Telegram settings.");
  assert.equal((await send('/task')).text, '<b>No matching task.</b>\n\nSend a task number such as ibird-0042.');
  for (const removed of ['/research', '/tickets', '/running', '/needs', '/backlog', '/next', '/stop', '/backlog_task', '/start_task']) {
    assert.equal((await send(removed)).text, `<b>I don’t know ${removed}.</b>\n\nSend /help to see what I can do.`);
  }
  const request = 'Could the board show more details?\n  Keep this spacing. ';
  const createdReply = await send('', { caption: '/new full: ' + request, photo });
  const created = (await f.store.listTasks()).find(t => t.request === request);
  assert.ok(created);
  assert.equal(created.title, 'Could the board show more details?');
  assert.equal(created.kind, undefined);
  assert.equal(created.lane, 'full');
  assert.equal(created.state, 'inbox');
  assert.equal(created.backlog, true);
  assert.deepEqual(created.attachments, []);
  assert.match(createdReply.text, /^<b>Saved to the backlog\. Start when you’re ready<\/b>\n\nCould the board show more details\?\n\nNothing starts until you tap Start now or start it on the board\./);
  assert.match(createdReply.text, /The picture was not saved/);
  assert.deepEqual(keyboard(createdReply), ['Start now']);

  const runningRoute = (await routing(f.store)).messages.find((r: any) => r.answer?.id === 'status-reply');
  await send('Add a board summary.', { reply_to_message: { message_id: runningRoute.message } });
  const idea = (await f.store.readChat('project', project)).at(-1)!;
  assert.equal(idea.text, 'Add a board summary.');
  const suggested = { type: 'task' as const, title: 'Add a board summary', request: 'Show the current tasks at a glance.' };
  await f.store.saveChat('project', project, {
    ...idea, id: 'suggested-task', role: 'agent', state: 'answered', text: 'A board summary could help.', reply_to: idea.id,
    suggestions: [{ type: 'rule', text: 'Use summaries.' }, suggested, { ...suggested, title: 'Another idea' }],
  });
  await f.telegram.idle();
  const suggestionCalls = () => f.calls.filter(c => c.method === 'sendMessage' && c.body.text.endsWith('A board summary could help.'));
  assert.deepEqual(keyboard(suggestionCalls()[0].body), ['Save to backlog']);
  const saveButton = suggestionCalls()[0].body.reply_markup.inline_keyboard[0][0];
  const saveRoute = (await routing(f.store)).messages.find((r: any) => r.answer?.id === 'suggested-task');
  const savedTasks = async () => (await f.store.listTasks()).filter(t => t.request === suggested.request);
  assert.equal((await savedTasks()).length, 0);
  f.callback(saveButton.callback_data, saveRoute.message);
  const saved = await until(async () => (await savedTasks())[0]);
  assert.equal(saved.title, suggested.title);
  assert.equal(saved.state, 'inbox');
  assert.equal(saved.backlog, true);
  assert.equal(saved.project, project);
  const savedReceipt = await until(async () => f.calls.find(c => c.method === 'sendMessage' && c.body.text.startsWith('<b>Saved to the backlog. Start when you’re ready</b>') && c.body.text.includes(saved.id)));
  assert.deepEqual(keyboard(savedReceipt.body), ['Start now']);
  await until(async () => f.calls.some(c => c.method === 'editMessageReplyMarkup' && c.body.message_id === saveRoute.message));
  const beforeRepeat = f.calls.length;
  f.callback(saveButton.callback_data, saveRoute.message);
  await until(async () => f.calls.slice(beforeRepeat).some(c => c.method === 'answerCallbackQuery'));
  await f.telegram.idle();
  assert.equal((await savedTasks()).length, 1);
  assert.equal(suggestionCalls().length, 1);

  await f.store.appendEvent(task.id, { t: new Date().toISOString(), type: 'stuck', text: 'Still stuck.', data: { from: 'stuck', to: 'stuck' } });
  const from = f.calls.length;
  f.callback(`f:${stuck.id}:retry`, stuck.message);
  await until(async () => f.calls.slice(from).some(c => c.method === 'answerCallbackQuery' && c.body.text === 'That action is no longer available.'));
  assert.equal((await f.store.getTask(task.id)).state, 'stuck');
  const held = await send('/task ' + landing.id);
  assert.match(held.text, /<b>Stuck in [^<]+\. Check what stopped<\/b>[\s\S]*Waiting 29 days\./);
  assert.doesNotMatch(held.text, /42180 min/);
  const card = await send('/task ' + task.id);
  assert.deepEqual(keyboard(card), ['Give it more time', 'Try again', 'Open']);
  const retry = card.reply_markup.inline_keyboard.flat().find((b: any) => b.text === 'Try again');
  const fresh = await until(async () => (await routing(f.store)).messages.find((r: any) => r.card && r.task === task.id));
  // A checkpoint can change the effect of retry without changing its transition stamp.
  const markLanding = async () => { await f.store.updateTask(task.id, t => ({ ...t, landing: { checks_pending: true } })); };
  f.store.changes.on('before-transition', markLanding);
  const beforeLanding = f.calls.length;
  f.callback(retry.callback_data, fresh.message);
  await until(async () => f.calls.slice(beforeLanding).some(c => c.method === 'answerCallbackQuery' && c.body.text === 'That action is no longer available.'));
  f.store.changes.off('before-transition', markLanding);
  assert.equal((await f.store.getTask(task.id)).state, 'stuck');
  await f.store.updateTask(task.id, t => ({ ...t, landing: undefined }));
  f.callback(retry.callback_data, fresh.message);
  await until(async () => (await f.store.getTask(task.id)).state === 'queued');
  await f.jira.idle();
  assert.deepEqual(f.jiraRequests, []);

  await f.store.updateTask(landing.id, t => ({ ...t, state: 'landing' }));
  await f.store.transition(landing.id, 'landed');
  await f.telegram.idle();
  assert.deepEqual(keyboard(notice(landing.id, '<b>Landed. No action needed</b>')), ['Open']);
});
