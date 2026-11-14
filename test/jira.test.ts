import test from 'node:test';
import assert from 'node:assert/strict';
import { stat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from './server-fixture.ts';
import { fakeHTTP } from './integration-fixture.ts';
import { Jira, adfMarkdown } from '../src/integrations/jira.ts';

const doc = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });
test('ADF renders headings, lists, code and linked text', () => {
  const markdown = adfMarkdown({ type: 'doc', content: [
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Steps' }] },
    { type: 'bulletList', content: [{ type: 'listItem', content: [doc('Open it').content[0]] }] },
    { type: 'codeBlock', attrs: { language: 'js' }, content: [{ type: 'text', text: 'run()' }] },
    { type: 'paragraph', content: [{ type: 'text', text: 'Guide', marks: [{ type: 'link', attrs: { href: 'https://example.com' } }] }] },
  ] });
  assert.match(markdown, /## Steps/); assert.match(markdown, /- Open it/);
  assert.match(markdown, /```js\nrun\(\)\n```/); assert.match(markdown, /\[Guide\]\(https:\/\/example.com\)/);
});

test('Jira verifies privately, caches tickets, imports once and syncs without affecting tasks', async t => {
  const { store, dir, json } = await fixture(t);
  let failed = false, searches = 0;
  const comments: any[] = [];
  const remote = await fakeHTTP(t, (path, body, req, res) => {
    if (failed) { res.statusCode = 401; return { error: 'never reflect this remote response' }; }
    if (path === '/rest/api/3/myself') return { accountId: 'owner' };
    if (path.startsWith('/rest/api/3/search/jql')) { searches++; return { issues: [{ key: 'HELP-57', fields: { summary: 'Fix scrolling', status: { name: 'Open' }, issuetype: { name: 'Bug' }, updated: 'now' } }] }; }
    if (path === '/rest/api/3/issue/HELP-57') return { key: 'HELP-57', fields: { summary: 'Fix scrolling', description: doc('Reproduce scrolling.'), attachment: [{ id: '1', filename: 'screen.png', mimeType: 'image/png', size: 3, content: 'https://jira.example/image' }] } };
    if (path === '/image') { res.end('png'); return; }
    if (path.startsWith('/rest/api/3/issue/HELP-57/comment') && req.method === 'GET') return { comments: [
      { author: { displayName: 'Customer' }, body: doc('Please fix.'), properties: [{ key: 'sd.public.comment', value: { internal: false } }] },
      { body: doc('Private staff note'), properties: [{ key: 'sd.public.comment', value: { internal: true } }] },
    ], total: 2 };
    if (path.startsWith('/rest/api/3/issue/HELP-57/transitions') && req.method === 'GET') return { transitions: [{ id: '11', to: { statusCategory: { key: 'indeterminate' } } }] };
    if (path === '/rest/api/3/issue/HELP-57/comment') { comments.push(body); return { id: 'comment' }; }
    return {};
  });
  const jira = new Jira(store, { fetch: remote.fetch }); jira.start(); t.after(() => jira.stop());
  await store.writeProject({ ...await store.getProject('ibird-react'), jira: { project: 'HELP' } });
  await assert.rejects(jira.tickets('ibird-react'), /Connect Jira/);
  await jira.connect({ site: 'https://jira.example', email: 'test@example.com', token: 'fixture-private' });
  assert.equal((await stat(join(dir, 'secrets.json'))).mode & 0o777, 0o600);
  assert.ok((await readFile(join(dir, '.gitignore'), 'utf8')).includes('secrets.json'));
  const old = await readFile(join(dir, 'secrets.json'), 'utf8');
  failed = true;
  await assert.rejects(jira.connect({ site: 'https://jira.example', email: 'other@example.com', token: 'bad' }), /Jira didn't accept that/);
  assert.equal(await readFile(join(dir, 'secrets.json'), 'utf8'), old); failed = false;
  await jira.tickets('ibird-react'); await jira.tickets('ibird-react'); assert.equal(searches, 1);
  await jira.tickets('ibird-react', '', true); assert.equal(searches, 2);
  const [task, duplicate] = await Promise.all([jira.importTicket('ibird-react', 'HELP-57'), jira.importTicket('ibird-react', 'HELP-57')]);
  assert.equal(task.id, duplicate.id); assert.equal((await store.listTasks()).length, 1);
  assert.match(task.request, /## Comments[\s\S]*Customer: Please fix/); assert.ok(!task.request.includes('Private staff'));
  assert.equal((await store.readAttachment(task.id, '1-screen.png')).toString(), 'png');
  assert.equal((await jira.tickets('ibird-react'))[0].task_id, task.id);
  await store.transition(task.id, 'start-planning'); await store.transition(task.id, 'plan-ready'); await store.transition(task.id, 'approve');
  await store.transition(task.id, 'start'); await store.transition(task.id, 'check');
  await store.updateTask(task.id, task => ({ ...task, result: 'Summary: Fixed scrolling.\nHow to test: Open the page.' }));
  await store.transition(task.id, 'ready'); await jira.idle();
  assert.equal(comments.length, 2); assert.match(adfMarkdown(comments[1].body), /How to test/);
  assert.ok(comments.every(c => c.properties[0].key === 'sd.public.comment' && c.properties[0].value.internal === true));
  failed = true;
  assert.equal((await store.transition(task.id, 'accept')).ok, true); await jira.idle();
  assert.equal((await store.getTask(task.id)).state, 'done');
  assert.ok((await store.readEvents(task.id)).some(e => e.text.startsWith("Couldn't update Jira: ")));
  assert.ok(!JSON.stringify((await json('/api/settings')).data).includes('fixture-private'));
  await jira.disconnect(); assert.equal((await json('/api/settings')).data.connections.jira.configured, false);
});

test('Jira HTTP endpoints and disabled sync preserve core task behavior', async t => {
  const calls: string[] = [];
  const remote = await fakeHTTP(t, (path, body, req) => {
    calls.push(req.method + ' ' + path);
    if (path.includes('search/jql')) return { issues: [] };
    return {};
  });
  let jira!: Jira;
  const { store, json } = await fixture(t, store => { jira = new Jira(store, { fetch: remote.fetch }); return { jira }; });
  jira.start(); t.after(() => jira.stop());
  assert.equal((await json('/api/projects/ibird-react/jira/tickets')).status, 409);
  assert.equal((await json('/api/settings/jira', 'PUT', { site: 'https://jira.example', email: 'test@example.com', token: 'fixture-only' })).data.configured, true);
  await store.writeProject({ ...await store.getProject('ibird-react'), jira: { project: 'HELP', sync: false } });
  assert.deepEqual((await json('/api/projects/ibird-react/jira/tickets?q=scroll&refresh=1')).data, { tickets: [] });
  assert.equal((await json('/api/projects/ibird-react/jira/tickets/OTHER-1/import', 'POST', {})).status, 400);
  const task = await store.createTask('ibird-react', { title: 'No sync', request: '', jira_key: 'HELP-57' });
  await store.transition(task.id, 'cancel'); await jira.idle();
  assert.ok(calls.every(call => call.startsWith('GET ')));
  assert.equal((await json('/api/settings/jira', 'DELETE')).data.configured, false);
});
