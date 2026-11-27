import { fallbackTitle, type inferIntake } from '../src/worker/intake.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './server-fixture.ts';
import { fakeHTTP } from './integration-fixture.ts';
import { Telegram, html } from '../src/integrations/telegram.ts';
import { Jira } from '../src/integrations/jira.ts';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { readSecrets } from '../src/core/settings.ts';
import { makeAsk } from '../src/core/owner-asks.ts';

const routing = async (store: any) => JSON.parse(await readFile(await store.path('telegram-state.json'), 'utf8'));

async function until(check: () => Promise<any>) {
  const end = Date.now() + 20000;
  while (Date.now() < end) { const value = await check().catch(error => { if (error.code === 'NOT_FOUND') return undefined; throw error; }); if (value) return value; await new Promise(resolve => setTimeout(resolve, 15)); }
  throw new Error('Timed out waiting for fake Telegram.');
}
const stubIntake: typeof inferIntake = async (_store, _project, text) => ({ title: fallbackTitle(text), project: '', questions: [] });
async function telegramFixture(t: test.TestContext, forum = false, intake = stubIntake) {
  const live = { active: [] as string[], chats: [] as string[], improvements: 0, closed: false, paused: false };
  let unchanged = false;
  const calls: { method: string; body: any }[] = []; const updates: any[] = []; let nextId = 100; let nextThread = 77; let fail = false;
  const remote = await fakeHTTP(t, (path, body, req, res) => {
    if (path.startsWith('/rest/api/3/search/jql')) return { issues: [{ key: 'HELP-57', fields: { summary: 'Ticket to import', status: { name: 'Open' } } }] };
    if (path === '/rest/api/3/issue/HELP-57') return { fields: { summary: 'Ticket to import', description: { type: 'doc', content: [] }, attachment: [] } };
    if (path.startsWith('/rest/api/3/issue/HELP-57/comment')) return { comments: [], total: 0 };
    const method = path.split('/').at(-1)!; calls.push({ method, body });
    if (unchanged && method === 'editMessageText') { res.statusCode = 400; return { ok: false, error_code: 400, description: 'Bad Request: message is not modified' }; }
    if (fail) { res.statusCode = 401; return { ok: false }; }
    if (method === 'getMe') return { ok: true, result: { id: 8, username: 'foreman_test_bot' } };
    if (method === 'getUpdates') return { ok: true, result: updates.splice(0) };
    if (method === 'getChat') return { ok: true, result: { id: 10, title: 'Team', is_forum: forum } };
    if (method === 'createForumTopic') return { ok: true, result: { message_thread_id: nextThread++ } };
    if (method === 'getFile') return { ok: true, result: { file_path: 'photos/photo.jpg', file_size: 3 } };
    if (path.includes('/file/')) { res.end('jpg'); return; }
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
    telegram = new Telegram(store, jira, { fetch: transport, intake, live: () => live }); return { telegram };
  });
  t.after(() => telegram.stop());
  const connection = (await json('/api/projects/ibird-react/telegram', 'PUT', { token: 'fixture-private' })).data;
  assert.equal(connection.configured, true); assert.equal(connection.paired, false); assert.match(connection.pairing_code, /^\d{6}$/);
  const message = (text: string, extra = {}, owner = 1) => ({ message_id: nextId++, from: { id: owner }, chat: { id: 10, type: forum ? 'supergroup' : 'private', is_forum: forum, title: 'Team' }, text, ...extra });
  let updateId = 1;
  const push = (message: any) => updates.push({ update_id: updateId++, message });
  telegram.start();
  push(message('/pair 000000', {}, 2)); push(message('/pair ' + connection.pairing_code));
  await until(async () => (await readSecrets(store)).projects?.['ibird-react']?.telegram?.owner_id === 1);
  await until(async () => calls.some(c => c.method === 'sendMessage' && c.body.text === '<b>Paired.</b>'));
  const callback = (data: string, message_id: number, owner = 1) => updates.push({ update_id: updateId++, callback_query: { id: 'cb-' + updateId, from: { id: owner }, data, message: message('', { message_id }) } });
  return { live, setUnchanged: () => { unchanged = true; }, store, json, beforeClose, telegram, jira, transport, peakPolls: () => peakPolls, calls, push, message, callback, setForum: (value: boolean) => { forum = value; }, setFailed: (value: boolean) => { fail = value; } };
}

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
  const received = 'Received. Foreman has your message.';
  assert.deepEqual(replies().map(c => c.body.text), [received]);
  const reason = 'Waiting for a test run to finish (usually about 6 minutes).';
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
  assert.deepEqual(replies().map(c => c.body.text), [received, reason, ready]);
  await f.store.saveChat('project', 'ibird-react', { ...message, state: 'answered' });
  const paragraph = 'Here is the full explanation. '.repeat(12) + 'End of answer.';
  const code = '    return  result;';
  const answer = [paragraph, '', code, '| Step | Result |', '| --- | --- |', '| Check | Passed · ready✅ |'].join('\n');
  await f.store.saveChat('project', 'ibird-react', { ...message, id: 'reply', role: 'agent', state: 'answered', text: answer, reply_to: message.id });
  await f.telegram.idle();
  assert.deepEqual(replies().map(c => c.body.text), [received, reason, ready, ['iBird React', paragraph, '', code, 'Step, Result', 'Check, Passed, ready'].join('\n')]);
});

test('Telegram pairs once, ignores non-owner, sends needs-you once and applies board buttons', async t => {
  const f = await telegramFixture(t, true);
  const configured = (await f.json('/api/projects/ibird-react/connections')).data.telegram;
  assert.equal(configured.configured, true); assert.equal(configured.bot_username, 'foreman_test_bot');
  assert.ok(!JSON.stringify(configured).includes('fixture-private'));
  const task = await f.store.createTask('ibird-react', { title: 'Scroll', request: 'Fix' });
  await f.store.transition(task.id, 'start-planning');
  await f.store.updateTask(task.id, task => ({ ...task, questions: ['Which screen?', 'Which view?'] }));
  await f.store.transition(task.id, 'ask'); await f.telegram.idle();
  const questionMessage = (await routing(f.store)).messages.find((r: any) => r.task === task.id && r.state === 'questions');
  assert.ok(f.calls.some(c => c.method === 'sendMessage' && c.body.text.includes('1. Which screen?') && c.body.text.includes('2. Which view?')));
  f.push(f.message('Why these questions?', { reply_to_message: { message_id: questionMessage.message } }));
  await until(async () => (await f.store.readChat('task', task.id)).length);
  assert.equal((await f.store.getTask(task.id)).state, 'questions');
  f.callback(`f:${questionMessage.id}:answer`, questionMessage.message);
  const answerPrompt = await until(async () => (await routing(f.store)).messages.find((r: any) => r.note === 'answer'));
  f.push(f.message('The Guide screen, portrait view.', { reply_to_message: { message_id: answerPrompt.message } }));
  await until(async () => (await f.store.getTask(task.id)).state === 'planning');
  assert.match((await f.store.getTask(task.id)).owner_notes, /The Guide screen, portrait view/);
  await f.store.updateTask(task.id, task => ({ ...task, plan: '1. Fix scroll.\n2. Check it.' }));
  await f.store.transition(task.id, 'plan-ready'); await f.telegram.idle();
  const sent = f.calls.find(c => c.method === 'sendMessage' && c.body.text.includes('Plan:'))!;
  assert.equal(sent.body.message_thread_id, 77); assert.match(sent.body.text, /Fix scroll/);
  assert.equal(f.calls.filter(c => c.method === 'createForumTopic').length, 1);
  assert.deepEqual(sent.body.reply_markup.inline_keyboard.flat().map((b: any) => b.text), ['Approve the plan', 'Approve and save to backlog', 'Change the plan', 'Cancel this task', 'To backlog', 'Open']);
  await f.store.activity(task.id, 'Reading a file'); await f.telegram.idle();
  assert.equal(f.calls.filter(c => c.method === 'sendMessage' && c.body.text.includes('Plan:')).length, 1);
  const approval = sent.body.reply_markup.inline_keyboard[0][0].callback_data;
  const msgId = (await routing(f.store)).messages.find((r: any) => r.task === task.id && r.state === 'plan-ready')!.message;
  f.callback(approval, msgId, 2); await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal((await f.store.getTask(task.id)).state, 'plan-ready');
  f.callback(approval, msgId);
  await until(async () => (await f.store.getTask(task.id)).state === 'queued');
  const chosen = await until(async () => f.calls.find(c => c.method === 'editMessageText' && c.body.text.includes('Chosen: Approve the plan')));
  assert.deepEqual(chosen.body.reply_markup.inline_keyboard.flat().map((b: any) => b.text), ['Open']);
  f.push(f.message('/new Unauthorized', { message_thread_id: 77 }, 2));
  await new Promise(resolve => setTimeout(resolve, 80)); assert.equal((await f.store.listTasks()).length, 1);
  assert.equal((await f.json('/api/projects/ibird-react/telegram', 'DELETE')).data.configured, false);
});

test('Telegram sends a single short Verify stop with the full review available through Open', async t => {
  const f = await telegramFixture(t);
  const project = await f.store.getProject('ibird-react');
  const name = 'Review <project>';
  await f.store.writeProject({ ...project, name });
  const task = await f.store.createTask(project.id, { title: 'Long review', request: 'Fix' });
  await f.store.updateTask(task.id, task => ({ ...task, state: 'running' }));
  await f.store.transition(task.id, 'check');
  const headline = 'Adversarial review still fails after two fix attempts: 2 blocking findings';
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
  await f.store.transition(task.id, 'stuck', headline);
  await f.telegram.idle();

  const messages = f.calls.slice(before).filter(c => c.method === 'sendMessage').map(c => c.body);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, html(`${task.id} (${name})\nStuck in Verify\nLong review\n${headline}.\nOpen the task to see what failed.\nNo recommendation yet.`));
  const open = messages[0].reply_markup.inline_keyboard.flat().find((b: any) => b.text === 'Open');
  const ref = (await routing(f.store)).messages.find((r: any) => r.task === task.id && r.state === 'stuck');
  f.callback(open.callback_data, ref.message);
  await until(async () => f.calls.some(c => c.method === 'sendMessage' && c.body.text.includes('/t/' + task.id)));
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
  assert.ok(actions.includes(`f:${ref.id}:resolve-myself`));
  assert.ok(!actions.includes(`f:${ref.id}:use-resolution`));
});

test('Telegram note prompts/replies, stale actions, private /new photos and done messages', async t => {
  const f = await telegramFixture(t);
  const original = f.message('', { caption: '/new ibird-react: Photo bug\nReproduce this screenshot.', photo: [{ file_id: 'photo1', file_unique_id: 'unique', file_size: 3 }] });
  f.push(original);
  const task = await until(async () => (await f.store.listTasks())[0]);
  await until(async () => (await f.store.getTask(task.id)).attachments.length);
  assert.equal(task.title, 'Photo bug'); assert.match(task.request, /Reproduce/);
  assert.equal((await f.store.readAttachment(task.id, 'telegram-unique.jpg')).toString(), 'jpg');
  f.push(f.message('', { reply_to_message: { message_id: original.message_id }, photo: [{ file_id: 'follow-up', file_unique_id: 'followup', file_size: 3 }] }));
  await until(async () => (await f.store.getTask(task.id)).attachments.length === 2);
  await f.store.transition(task.id, 'start-planning'); await f.store.transition(task.id, 'plan-ready'); await f.store.transition(task.id, 'approve');
  await f.store.transition(task.id, 'start'); await f.store.transition(task.id, 'check');
  await f.store.updateTask(task.id, task => ({ ...task, result: 'Fixed.\nHow to test: Open it.', check_steps: ['Open the species screen and tap Description.'] }));
  await f.store.transition(task.id, 'ready'); await f.telegram.idle();
  const sent = f.calls.filter(c => c.method === 'sendMessage' && c.body.reply_markup?.inline_keyboard?.flat().some((b: any) => b.text === 'Request changes')).at(-1)!;
  assert.match(sent.body.text, new RegExp(`^${task.id} \\(iBird React\\)\\nReady for you\\nPhoto bug\\nFixed\\.\\n\\d+ min working, \\d+ min waiting$`));
  const ref = (await routing(f.store)).messages.filter((r: any) => r.task === task.id && r.state === 'ready').at(-1)!;
  f.callback(sent.body.reply_markup.inline_keyboard.flat().find((b: any) => b.text === 'Request changes').callback_data, ref.message);
  await until(async () => f.calls.some(c => c.method === 'sendMessage' && c.body.text === `${task.id} (iBird React)\nSend your note as a reply to this message.`));
  const prompt = await until(async () => (await routing(f.store)).messages.find((r: any) => r.note === 'request-changes'));
  const note = f.message('Cover landscape too.', { reply_to_message: { message_id: prompt.message } });
  f.push(note);
  await until(async () => (await f.store.getTask(task.id)).state === 'queued');
  assert.ok(f.calls.some(c => c.method === 'sendMessage' && c.body.text === 'Received. Foreman has your note.' && c.body.reply_parameters?.message_id === note.message_id));
  assert.match((await f.store.getTask(task.id)).owner_notes, /Cover landscape/);
  f.callback(sent.body.reply_markup.inline_keyboard[0][0].callback_data, ref.message);
  await new Promise(resolve => setTimeout(resolve, 80)); assert.equal((await f.store.getTask(task.id)).state, 'queued');
  await f.store.transition(task.id, 'start'); await f.store.transition(task.id, 'stuck', 'Ran out of its time budget.'); await f.telegram.idle();
  const stuck = (await routing(f.store)).messages.filter((r: any) => r.task === task.id && r.state === 'stuck').at(-1)!;
  const stuckMessage = f.calls.filter(c => c.method === 'sendMessage' && c.body.reply_markup?.inline_keyboard?.flat().some((b: any) => b.text === 'Give it more time')).at(-1)!;
  assert.ok(stuckMessage);
  f.push(f.message('Try the helper.', { reply_to_message: { message_id: stuck.message } }));
  await until(async () => (await f.store.readChat('task', task.id)).some(m => m.text === 'Try the helper.'));
  assert.equal((await f.store.getTask(task.id)).state, 'stuck');
  assert.equal((await f.store.readChat('task', task.id)).find(m => m.text === 'Try the helper.')!.suggest_action, 'retry');
  await f.store.transition(task.id, 'retry');
  await f.store.transition(task.id, 'start'); await f.store.transition(task.id, 'check'); await f.store.transition(task.id, 'ready');
  await f.telegram.idle();
  f.push(f.message('Also check contrast.', { reply_to_message: { message_id: original.message_id } }));
  await until(async () => (await f.store.readChat('task', task.id)).some(m => m.text === 'Also check contrast.'));
  assert.equal((await f.store.getTask(task.id)).state, 'ready');
  await f.store.saveChat('task', task.id, { id: 'agent-reply', t: new Date().toISOString(), role: 'agent', text: 'The contrast is unchanged.', state: 'answered', reply_to: (await f.store.readChat('task', task.id)).at(-1)!.id });
  await f.telegram.idle();
  assert.ok(f.calls.some(c => c.method === 'sendMessage' && c.body.text === `${task.id} (iBird React)\nThe contrast is unchanged.` && c.body.reply_parameters.message_id));
  await f.telegram.idle(); await f.store.transition(task.id, 'accept'); await f.store.transition(task.id, 'landed'); await f.telegram.idle();
  assert.ok(f.calls.some(c => c.method === 'sendMessage' && c.body.text === `${task.id} (iBird React)\nLanded\nPhoto bug`));
  f.push(f.message('/status')); await until(async () => f.calls.some(c => c.method === 'sendMessage' && c.body.text.includes('Needs you')));
  f.setFailed(true); await assert.rejects(f.telegram.connect('ibird-react', { token: 'bad' }), /Telegram didn't accept/);
  assert.equal((await readSecrets(f.store)).projects?.['ibird-react']?.telegram?.owner_id, 1);
});

test('Telegram persisted routes survive restart and ticket imports use Jira core tasks', async t => {
  const f = await telegramFixture(t, true);
  await f.jira.connect('ibird-react', { site: 'https://jira.example', email: 'test@example.com', token: 'jira-fixture' });
  await f.store.writeProject({ ...await f.store.getProject('ibird-react'), jira: { project: 'HELP' } });
  const task = await f.store.createTask('ibird-react', { title: 'Persisted task', request: 'Fix' });
  await f.store.transition(task.id, 'stuck', 'The check failed.'); await f.telegram.idle();
  const ref = (await routing(f.store)).messages.find((r: any) => r.task === task.id)!;
  const sentBefore = f.calls.filter(c => c.method === 'sendMessage' && c.body.text.includes('Persisted task')).length;
  await f.telegram.stop();
  const restarted = new Telegram(f.store, f.jira, { fetch: f.transport, intake: stubIntake }); restarted.start(); f.beforeClose(() => restarted.stop());
  // A worker checkpoint save must not stale a notification or send it again.
  await f.store.updateTask(task.id, task => task); await restarted.idle();
  assert.equal(f.calls.filter(c => c.method === 'sendMessage' && c.body.text.includes('Persisted task')).length, sentBefore);
  f.push(f.message('', { reply_to_message: { message_id: ref.message }, photo: [{ file_id: 'reply-photo', file_unique_id: 'replyunique', file_size: 3 }] }));
  await until(async () => (await f.store.getTask(task.id)).attachments.length === 1);
  f.push(f.message('Explain this project.', { message_thread_id: 77 }));
  await until(async () => (await f.store.readChat('project', 'ibird-react')).length);
  assert.equal((await f.store.readChat('project', 'ibird-react'))[0].text, 'Explain this project.');
  await f.store.saveChat('project', 'ibird-react', { ...(await f.store.readChat('project', 'ibird-react'))[0], state: 'answered' });
  f.push(f.message('/task', { message_thread_id: 77 }));
  const conversationTask = await until(async () => (await f.store.listTasks()).find(task => task.title === 'Explain this project.'));
  assert.equal(conversationTask.state, 'inbox');
  f.push(f.message('/tickets', { message_thread_id: 77 }));
  const ticketRef = await until(async () => (await routing(f.store)).messages.find((r: any) => r.ticket === 'HELP-57'));
  f.callback(`f:${ticketRef.id}:import`, ticketRef.message);
  const imported = await until(async () => (await f.store.listTasks()).find(task => task.jira_key === 'HELP-57'));
  assert.equal(imported.source, 'jira');
  f.callback(`f:${ticketRef.id}:import`, ticketRef.message);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal((await f.store.listTasks()).filter(task => task.jira_key === 'HELP-57').length, 1);
  f.push(f.message('/new Another issue\nCheck this.', { message_thread_id: 77 }));
  const created = await until(async () => (await f.store.listTasks()).find(task => task.title === 'Another issue'));
  assert.equal(created.project, 'ibird-react'); assert.equal(created.request, 'Another issue\nCheck this.');
});

test('Telegram reconnects after polling failure and ignores another pairing attempt', async t => {
  const f = await telegramFixture(t);
  const before = f.calls.filter(c => c.method === 'getUpdates').length;
  f.setFailed(true);
  await until(async () => f.calls.filter(c => c.method === 'getUpdates').length > before);
  f.setFailed(false);
  f.push(f.message('/pair 123456', {}, 2));
  f.push(f.message('/status'));
  await until(async () => f.calls.some(c => c.method === 'sendMessage' && c.body.text.includes('Needs you')));
  assert.equal((await readSecrets(f.store)).projects?.['ibird-react']?.telegram?.owner_id, 1);
});

test('Telegram sends proposal buttons in the project topic and remembers owner rejection', async t => {
  const f = await telegramFixture(t, true);
  const { propose, getProposal } = await import('../src/core/proposals.ts');
  await f.store.writeProject({ ...await f.store.getProject('ibird-react'), repo: f.store.root });
  const p = await propose(f.store, 'ibird-react', { kind: 'rule-add', title: 'Use project checks', why: 'Two corrections.', after: 'Use project checks.' });
  await f.telegram.idle();
  const sent = f.calls.find(c => c.method === 'sendMessage' && c.body.text.includes('Use project checks'));
  assert.ok(sent); assert.equal(sent.body.message_thread_id, 77);
  assert.deepEqual(sent.body.reply_markup.inline_keyboard.flat().map((b: any) => b.text), ['Approve', 'Reject', 'Open']);
  const ref = (await routing(f.store)).messages.find((r: any) => r.proposal === p.id);
  f.callback(sent.body.reply_markup.inline_keyboard[0][1].callback_data, ref.message);
  await until(async () => (await getProposal(f.store, p.id)).status === 'rejected');
  const repeated = await propose(f.store, 'ibird-react', { kind: 'rule-add', title: 'Same suggestion', why: 'Again.', after: 'Use project checks.' });
  assert.equal(repeated.id, p.id); assert.equal(repeated.status, 'rejected');
});


test('projects sharing a bot poll once and pairing codes bind the correct chat and topic', async t => {
  const f = await telegramFixture(t, true, async (_store, _project, text) => ({
    title: fallbackTitle(text), project: text.includes('export') ? 'second' : '', questions: text === 'Fix it' ? ['What should change?'] : [],
  }));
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
  f.push(f.message('/new Fix export'));
  await until(async () => (await f.store.listTasks()).some(task => task.title === 'Fix export' && task.project === 'second'));
  f.push(f.message('/new Fix it'));
  const choice = await until(async () => (await routing(f.store)).messages.find((r: any) => r.choices && r.draft.text === 'Fix it'));
  f.callback(`f:${choice.id}:pick-${choice.choices.indexOf('second')}`, choice.message);
  const prompt = await until(async () => (await routing(f.store)).messages.find((r: any) => !r.choices && r.draft?.text === 'Fix it'));
  assert.ok(!(await f.store.listTasks()).some(task => task.title === 'Fix it'));
  f.push(f.message('Restore the export button.', { reply_to_message: { message_id: prompt.message } }));
  await until(async () => (await f.store.listTasks()).some(task => task.project === 'second' && task.request === 'Fix it\n\nAnswers:\nRestore the export button.'));
  // Plain chats need a project only when more than one connection matches.
  f.setForum(false);
  const firstPlain = (await f.json('/api/projects/ibird-react/telegram', 'PUT', { same_as: 'second' })).data;
  const secondPlain = (await f.json('/api/projects/second/telegram', 'PUT', { same_as: 'ibird-react' })).data;
  f.push(f.message('/pair ' + firstPlain.pairing_code));
  f.push(f.message('/pair ' + secondPlain.pairing_code));
  await until(async () => (await readSecrets(f.store)).projects?.second?.telegram?.owner_id === 1);
  assert.equal((await f.json('/api/projects/second/connections')).data.telegram.pairing_code, undefined);
  f.push(f.message('/new Ambiguous'));
  await until(async () => f.calls.some(c => c.method === 'sendMessage' && c.body.text.includes('Which project do you mean?')));
  f.push(f.message('/new second: Plain task'));
  await until(async () => (await f.store.listTasks()).some(task => task.title === 'Plain task' && task.project === 'second'));
  await until(async () => f.calls.some(c => c.method === 'sendMessage' && /Plain task.*Project: Second.*Kind: change/s.test(c.body.text)));
  assert.ok(!(await f.store.listTasks()).some(task => task.title === 'Ambiguous'));
  await f.json('/api/projects/second/telegram', 'DELETE');
  assert.equal(Object.keys((await readSecrets(f.store)).bots ?? {}).length, 1);
  await f.json('/api/projects/ibird-react/telegram', 'DELETE');
  assert.equal(Object.keys((await readSecrets(f.store)).bots ?? {}).length, 0);
});


test('Telegram cancellation explains deletion and requires a fresh confirmation', async t => {
  const f = await telegramFixture(t);
  const task = await f.store.createTask('ibird-react', { title: 'Cancel safely', request: 'Fix' });
  await f.store.updateTask(task.id, task => ({ ...task, worktree: '/tmp/fixture-task', branch: 'foreman/' + task.id }));
  await f.store.transition(task.id, 'stuck', 'Check failed.'); await f.telegram.idle();
  const ref = (await routing(f.store)).messages.find((r: any) => r.task === task.id);
  f.callback(`f:${ref.id}:cancel`, ref.message);
  const prompt = await until(async () => (await routing(f.store)).messages.find((r: any) => r.confirmCancel));
  const sent = f.calls.find(c => c.method === 'sendMessage' && c.body.text.includes('permanently deletes'))!;
  assert.match(sent.body.text, /stops all its work/);
  assert.match(sent.body.text, /\/tmp\/fixture-task/);
  assert.ok(sent.body.text.includes('foreman/' + task.id));
  assert.match(sent.body.text, /history and usage are kept/);
  assert.equal((await f.store.getTask(task.id)).state, 'stuck');
  await f.store.transition(task.id, 'retry');
  f.callback(`f:${prompt.id}:confirm-cancel`, prompt.message);
  await until(async () => f.calls.some(c => c.method === 'answerCallbackQuery' && c.body.text === 'That action is no longer available.'));
  assert.equal((await f.store.getTask(task.id)).state, 'queued');
  await f.store.transition(task.id, 'start'); await f.store.transition(task.id, 'stuck', 'Check failed again.'); await f.telegram.idle();
  const fresh = (await routing(f.store)).messages.filter((r: any) => r.task === task.id && r.active && !r.confirmCancel).at(-1);
  f.callback(`f:${fresh.id}:cancel`, fresh.message);
  const confirmation = await until(async () => (await routing(f.store)).messages.find((r: any) => r.confirmCancel && r.active && r.id !== prompt.id));
  assert.equal((await f.store.getTask(task.id)).state, 'stuck');
  f.callback(`f:${confirmation.id}:confirm-cancel`, confirmation.message);
  await until(async () => (await f.store.getTask(task.id)).state === 'cancelled');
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
  assert.equal(await telegram.sendProjectMessage('ibird-react', '<b>Title &amp; &lt;literal&gt;</b>', { html: true }), true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].parse_mode, 'HTML');
  assert.equal(calls[1].parse_mode, undefined);
  assert.equal(calls[1].text, 'Title & <literal>');
  assert.equal(calls[1].chat_id, calls[0].chat_id);
});

test('Telegram puts the portal recommendation first and applies that decision', async t => {
  const f = await telegramFixture(t);
  const task = await f.store.createTask('ibird-react', { title: 'Pick a fix', request: 'Fix it' });
  const choices = [{ label: 'Patch it', effect: 'Change the broken part.' }, { label: 'Try the fallback', effect: 'Use the stable path.' }];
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
  const sent = f.calls.find(c => c.method === 'sendMessage' && c.body.text.includes('Recommended: Try the fallback'))!;
  assert.equal(sent.body.text, `${task.id} (iBird React)\nNeeds your decision\nPick a fix\nThe current approach is blocked.\nThe old service is unavailable.\nRecommended: Try the fallback`);
  assert.deepEqual(sent.body.reply_markup.inline_keyboard.flat().map((b: any) => b.text), ['Try the fallback', 'Patch it', 'Answer in my own words', 'Stop here, nothing more needed', 'Cancel and clean up', 'Open']);
  const ref = (await routing(f.store)).messages.find((r: any) => r.task === task.id && r.state === 'decision');
  f.callback(sent.body.reply_markup.inline_keyboard[0][0].callback_data, ref.message);
  await until(async () => (await f.store.getTask(task.id)).state === 'queued');
  assert.match((await f.store.getTask(task.id)).request, /Use the stable path/);
});

test('Telegram announces only the finished successful release in the project topic', async t => {
  const f = await telegramFixture(t, true);
  const start = f.calls.length;
  const release = { running: false, build: '240', carried: ['ibird-react-0010'], ok: true };
  f.store.changes.emit('release', 'ibird-react', { ...release, running: true });
  f.store.changes.emit('release', 'ibird-react', { ...release, ok: false });
  f.store.changes.emit('release', 'ibird-react', release);
  await f.telegram.idle();
  const sent = f.calls.slice(start).filter(c => c.method === 'sendMessage');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.text, 'ibird-react-0010 (iBird React)\nBuild 240 is out');
  assert.equal(sent[0].body.message_thread_id, 77);
});

test('Telegram infers a title without altering the request and keeps a fallback when inference fails', async t => {
  const f = await telegramFixture(t, false, async (_store, _project, text) => {
    if (text.startsWith('Add')) throw new Error('Unavailable');
    return { title: 'Compare agent settings', project: '', questions: [] };
  });
  const question = 'Compare “agent” settings.\r\n  Which options fit?  ';
  f.push(f.message('/new backlog: ' + question));
  const research = await until(async () => (await f.store.listTasks()).find(t => t.title === 'Compare agent settings'));
  assert.equal(research.request, question);
  assert.equal(research.kind, 'research');
  assert.equal(research.backlog, true);
  await until(async () => f.calls.some(c => c.method === 'sendMessage' && c.body.text.includes('Kind: research')));
  const confirmation = await until(async () => (await routing(f.store)).messages.find((r: any) => r.intake && !r.incoming && r.task === research.id));
  f.push(f.message('Include the current choices.', { reply_to_message: { message_id: confirmation.message } }));
  await until(async () => (await f.store.getTask(research.id)).request.endsWith('Include the current choices.'));
  f.push(f.message('/new Add settings. Keep both agents available.'));
  const change = await until(async () => (await f.store.listTasks()).find(t => t.title === 'Add settings.'));
  assert.equal(change.kind, undefined);
});

test('Telegram scopes live lists, task cards and actions to the paired owner', async t => {
  const f = await telegramFixture(t, true);
  const first = await f.store.getProject('ibird-react');
  for (const id of ['second','hidden']) await f.store.writeProject({ ...first, id, name: id });
  const other = (await f.json('/api/projects/hidden/telegram', 'PUT', { same_as: first.id })).data;
  f.push(f.message('/pair ' + other.pairing_code, { chat: { id: 20, is_forum: true } }, 2));
  await until(async () => (await readSecrets(f.store)).projects?.hidden?.telegram?.owner_id === 2);
  const make = (project: string, title: string, backlog = false) => f.store.createTask(project, { title, request: title, backlog });
  const working = await make(first.id, 'Agent at work');
  await f.store.transition(working.id, 'start-planning');
  await f.store.appendEvent(working.id, { t: new Date(Date.now() - 365000).toISOString(), type: 'transition', text: 'Planning', data: { to: 'planning' } });
  f.live.active.push(working.id);
  const waiting = await make('second', 'Waiting for chat');
  f.live.chats.push('task:' + waiting.id);
  const hidden = await make('hidden', 'Other owner', true);
  const saved = await make('second', 'Saved for later', true);
  const review = await make('second', 'Review plan');
  await f.store.transition(review.id, 'start-planning');
  await f.store.transition(review.id, 'plan-ready');
  const stuck = await make(first.id, 'Check stopped');
  await f.store.transition(stuck.id, 'stuck', 'Check failed.');
  await f.telegram.idle();
  const send = async (text: string, extra = {}) => {
    const from = f.calls.length;
    f.push(f.message(text, extra));
    return (await until(async () => f.calls.slice(from).find(c => c.method === 'sendMessage'))).body;
  };
  const running = (await send('What is running?')).text;
  assert.match(running, new RegExp(working.id + ' planning, 6 min'));
  assert.ok(running.indexOf(waiting.id) > running.indexOf('Waiting to start'));
  assert.match(running, /waiting for its chat to finish/);
  assert.deepEqual(await f.store.readChat('project', first.id), []);
  assert.ok(!(await send('/running', { message_thread_id: 77 })).text.includes(waiting.id));
  assert.ok(!(await send('/running second')).text.includes(working.id));
  const needs = (await send('/needs')).text;
  assert.ok(needs.indexOf(stuck.id) >= 0 && needs.indexOf(stuck.id) < needs.indexOf(review.id));
  assert.match((await send('/next')).text, new RegExp('Could start now from the backlog[\\s\\S]*' + saved.id));
  f.live.improvements = 3;
  assert.match((await send('/next')).text, /slots busy/i);
  f.live.improvements = 0;
  const list = await send('/backlog');
  assert.ok(!list.text.includes(hidden.id));
  assert.match((await send('/start-task ' + hidden.id)).text, /No matching task/);
  const button = list.reply_markup.inline_keyboard.flat().find((b: any) => b.text === 'Start ' + saved.id);
  const route = await until(async () => (await routing(f.store)).messages.find((r: any) => button.callback_data.startsWith('f:' + r.id + ':')));
  const before = f.calls.filter(c => ['sendMessage','answerCallbackQuery'].includes(c.method)).length;
  f.push(f.message('/running', {}, 2)); f.push(f.message(saved.id, {}, 2)); f.callback(button.callback_data, route.message, 2);
  await send('/foo').then(body => assert.match(body.text, /\/help/));
  assert.equal(f.calls.filter(c => ['sendMessage','answerCallbackQuery'].includes(c.method)).length, before + 1);
  assert.equal((await f.store.getTask(saved.id)).backlog, true);
  f.callback(button.callback_data, route.message);
  await until(async () => f.calls.some(c => c.body.text?.includes('Started ' + saved.id + '. Planning now.')));
  assert.equal((await f.store.getTask(saved.id)).backlog, false);
  assert.match((await send('/start_task ' + saved.id)).text, /already started/);
  const another = await make('second', 'Queued by command', true);
  assert.match((await send('/start_task second-' + Number(another.id.split('-')[1]))).text, /Planning now/);
  const batchItem = await make('second', 'Plan together', true);
  const batchPeer = await make('second', 'Related change', true);
  await f.json('/api/projects/second/batches', 'POST', { tasks: [batchItem.id, batchPeer.id] });
  assert.match((await send('start ' + batchItem.id)).text, /open batch/);
  assert.equal((await f.store.getTask(batchItem.id)).backlog, true);
  const dependent = await f.store.createTask('second', { title: 'Build after review', request: '', kind: 'research', after: [review.id], backlog: true });
  assert.match((await send('start ' + dependent.id)).text, new RegExp('waits for ' + review.id));
  assert.match((await send('/running')).text, new RegExp(dependent.id + ' waits for ' + review.id));
  const card = await send(review.id);
  assert.match(card.text, /Open on your Mac/);
  const cardRoute = await until(async () => (await routing(f.store)).messages.find((r: any) => r.card && r.task === review.id));
  f.callback('f:' + cardRoute.id + ':change-plan', cardRoute.message);
  const prompt = await until(async () => (await routing(f.store)).messages.find((r: any) => r.note === 'change-plan'));
  f.push(f.message('Include the missing detail', { reply_to_message: { message_id: prompt.message } }));
  await until(async () => (await f.store.getTask(review.id)).state === 'planning');
  await f.store.transition(review.id, 'plan-ready');
  await send(review.id);
  const refreshed = await until(async () => (await routing(f.store)).messages.findLast((r: any) => r.card && r.task === review.id && r.state === 'plan-ready' && r.id !== cardRoute.id && !r.note));
  f.callback('f:' + refreshed.id + ':approve', refreshed.message);
  await until(async () => (await f.store.getTask(review.id)).state === 'queued');
});

test('Telegram backlog pages keep their order and refresh the same message', async t => {
  const f = await telegramFixture(t);
  const ids = [];
  for (let i = 0; i < 45; i++) ids.push((await f.store.createTask('ibird-react', { title: 'Saved ' + i, request: '', backlog: true })).id);
  f.push(f.message('/backlog'));
  const page = (n: number) => until(async () => (await routing(f.store)).messages.find((r: any) => r.list?.page === n));
  let route = await page(0);
  const message = route.message;
  assert.deepEqual(route.items, ids.slice(0, 10));
  for (let i = 1; i <= 4; i++) {
    f.callback('f:' + route.id + ':page-' + i, message);
    route = await page(i);
    assert.equal(route.message, message);
    assert.deepEqual(route.items, ids.slice(i * 10, i * 10 + 10));
  }
  const edits = f.calls.filter(c => c.method === 'editMessageText');
  assert.ok(edits.every(c => c.body.message_id === message));
  assert.match(edits.at(-1)!.body.text, /Page 5 of 5/);
  await until(async () => f.calls.filter(c => c.method === 'answerCallbackQuery').length === 4);
  f.setUnchanged();
  f.callback('f:' + route.id + ':refresh', message); f.callback('f:' + route.id + ':refresh', message);
  await until(async () => f.calls.filter(c => c.method === 'answerCallbackQuery').length === 6);
  assert.ok(f.calls.filter(c => c.method === 'answerCallbackQuery').every(c => !c.body.text));
});

test('Telegram moves tasks through cards, lists, commands and confirmed stop proposals', async t => {
  const f = await telegramFixture(t, true);
  const project = 'ibird-react';
  const cases = [
    ['notification', 'plan-ready', 'to-backlog'], ['ID', 'inbox', 'to-backlog'],
    ['/running', 'planning', 'stop-0', 'stop-backlog'], ['/needs', 'plan-ready', 'tobacklog-0'],
    ['/next', 'inbox', 'tobacklog-0'], ['/status', 'inbox', 'tobacklog-0'],
    ['/backlog_task N', 'inbox'], ['/backlog-task N', 'inbox'],
    ['/stop N', 'running', 'stop-backlog'], ['/stop', 'planning', 'stop-0', 'stop-backlog'],
    ['/stop all', 'running', 'stop-all'], ['stop everything on iBird', 'running', 'stop-all'],
    ['stop ibird N and put it back on the backlog', 'planning', 'stop-backlog'],
    ['pause the upgrade task', 'running', 'stop-backlog'],
    ['/stop N', 'running', 'cancel', 'never-mind'], ['/stop N', 'running', 'cancel', 'confirm-cancel'],
    ['/stop N', 'checking'], ['/backlog_task N', 'release'],
  ] as const;
  for (const [command, state, ...buttons] of cases) {
    const task = await f.store.createTask(project, { title: 'Upgrade', request: 'Upgrade it' });
    const from = f.calls.length;
    if (command === 'notification') {
      await f.store.transition(task.id, 'start-planning');
      await f.store.transition(task.id, 'plan-ready');
      await f.telegram.idle();
    } else {
      await f.store.updateTask(task.id, saved => ({ ...saved, state: state === 'release' ? 'inbox' : state, needs_you: state === 'plan-ready' }));
      f.live.active = [task.id];
      if (command === '/next' || command === '/status') f.live.active = [];
      if (state === 'release') {
        const releaseFile = await f.store.path('projects', project, 'release.json');
        await writeFile(releaseFile, '{"running":true}');
        f.beforeClose(() => rm(releaseFile, { force: true }));
      }
      if (command === '/backlog-task N') await f.store.createTask(project, { title: 'Dependent', request: '', after: [task.id], backlog: true });
      const text = command.replace('ID', task.id).replace('N', String(Number(task.id.split('-')[1])));
      f.push(f.message('/backlog_task ' + task.id, {}, 2));
      f.push(f.message(text, { message_thread_id: command.startsWith('stop ') ? 1 : 77 }));
    }
    let body = (await until(async () => f.calls.slice(from).find(c => c.method === 'sendMessage'))).body;
    let messageId: number | undefined;
    for (const action of buttons) {
      const button = body.reply_markup.inline_keyboard.flat().find((b: any) => b.callback_data.endsWith(':' + action));
      assert.ok(button, command + ' should offer ' + action);
      const route = await until(async () => (await routing(f.store)).messages.find((r: any) => button.callback_data.startsWith('f:' + r.id + ':')));
      messageId ??= route.message;
      assert.equal(route.message, messageId);
      assert.ok(!(await f.store.getTask(task.id)).backlog);
      const edits = f.calls.length;
      f.callback(button.callback_data, route.message, 2);
      f.callback(button.callback_data, route.message);
      body = (await until(async () => f.calls.slice(edits).find(c => c.method === 'editMessageText' && c.body.message_id === messageId))).body;
      if (action === 'cancel') assert.match(body.text, /permanently deletes.*branch/);
    }
    if (!buttons.length) body = (await until(async () => f.calls.slice(from).find(c => c.method === 'editMessageText'))).body;
    assert.deepEqual(body.reply_markup.inline_keyboard, []);
    assert.equal(f.calls.slice(from).filter(c => c.method === 'sendMessage').length, 1);
    const saved = await f.store.getTask(task.id);
    if (state === 'checking' || state === 'release') {
      assert.match(body.text, state === 'checking' ? /It is checking the work/ : /A release is running/);
      assert.ok(!saved.backlog);
    } else if (buttons.at(-1) === 'never-mind') {
      assert.match(body.text, /Nothing was stopped/);
      assert.equal(saved.state, 'running');
      await f.store.updateTask(task.id, t => ({ ...t, state: 'done' }));
    } else if (buttons.at(-1) === 'confirm-cancel') {
      assert.equal(saved.state, 'cancelled');
      assert.match(body.text, /cancelled and cleaned up/);
    } else {
      assert.equal(saved.backlog, true);
      assert.equal((await f.store.readEvents(task.id)).at(-1)?.type, 'backlogged');
      if (command === '/backlog-task N') assert.match(body.text, /was waiting for this/);
    }
  }
});
