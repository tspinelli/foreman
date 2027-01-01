import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { stat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from './server-fixture.ts';
import { fakeHTTP } from './integration-fixture.ts';
import { Jira, adfMarkdown } from '../src/integrations/jira.ts';

process.env.FOREMAN_WORKER = 'off';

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
  const comments: any[] = [], transitions: any[] = [], assignments: any[] = [];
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
    if (path === '/rest/api/3/project/HELP/statuses') return [{ statuses: [{ name: 'In Progress' }, { name: 'Resolved' }] }];
    if (path.startsWith('/rest/api/3/user/assignable/search')) return [{ accountId: 'owner-id', displayName: 'Owner' }];
    if (path.startsWith('/rest/api/3/issue/HELP-57/transitions') && req.method === 'GET') return { transitions: [{ id: '11', to: { name: 'In Progress' } }, { id: '12', to: { name: 'Resolved' } }] };
    if (path.endsWith('/transitions')) transitions.push(body);
    if (path.endsWith('/assignee')) assignments.push(body);
    if (path === '/rest/api/3/issue/HELP-57/comment') { comments.push(body); return { id: 'comment' }; }
    return {};
  });
  const jira = new Jira(store, { fetch: remote.fetch }); jira.start(); t.after(() => jira.stop());
  await store.writeProject({ ...await store.getProject('ibird-react'), jira: { project: 'HELP', start_status: 'In Progress', done_status: 'Resolved', done_assignee: 'owner-id', done_assignee_name: 'Owner' } });
  await assert.rejects(jira.tickets('ibird-react'), /Connect Jira/);
  await jira.connect('ibird-react', { site: 'https://jira.example', email: 'test@example.com', token: 'fixture-private' });
  assert.equal((await stat(join(dir, 'secrets.json'))).mode & 0o777, 0o600);
  assert.ok((await readFile(join(dir, '.gitignore'), 'utf8')).includes('secrets.json'));
  const old = await readFile(join(dir, 'secrets.json'), 'utf8');
  failed = true;
  await assert.rejects(jira.connect('ibird-react', { site: 'https://jira.example', email: 'other@example.com', token: 'bad' }), /Jira didn't accept that/);
  assert.ok(await readFile(join(dir, 'secrets.json'), 'utf8') === old); failed = false;
  assert.deepEqual(await jira.options('ibird-react'), { statuses: [{ name: 'In Progress' }, { name: 'Resolved' }], assignees: [{ accountId: 'owner-id', name: 'Owner' }] });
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
  assert.equal(comments.length, 0); assert.deepEqual(transitions, [{ transition: { id: '11' } }]);
  // A coding retry must never repeat the first-start Jira transition.
  await store.transition(task.id, 'request-changes'); await store.transition(task.id, 'start');
  await store.transition(task.id, 'check'); await store.transition(task.id, 'ready');
  assert.equal((await store.transition(task.id, 'accept', undefined, undefined, { build: '104' })).ok, true); await jira.idle();
  assert.equal(comments.length, 0); await store.transition(task.id, 'landed'); await jira.idle();
  assert.deepEqual(transitions, [{ transition: { id: '11' } }, { transition: { id: '12' } }]);
  assert.deepEqual(assignments, [{ accountId: 'owner-id' }]);
  assert.equal(comments.length, 1); assert.equal(adfMarkdown(comments[0].body), 'Resolved in build 104.');
  assert.equal(comments[0].properties[0].value.internal, true);
  const failing = await store.createTask('ibird-react', { title: 'Failure is best effort', request: '', jira_key: 'HELP-57' });
  await store.updateTask(failing.id, task => ({ ...task, state: 'queued', plan: 'Fix it.' }));
  failed = true; await store.transition(failing.id, 'start'); await jira.idle();
  assert.equal((await store.getTask(failing.id)).state, 'running');
  assert.ok((await store.readEvents(failing.id)).some(e => e.text.startsWith("Couldn't update Jira: ")));
  assert.ok(!JSON.stringify((await json('/api/settings')).data).includes('fixture-private'));
  await jira.disconnect('ibird-react'); assert.equal((await json('/api/projects/ibird-react/connections')).data.jira.configured, false);
});

test('the shared start queues backlog IDs and an imported Jira ticket in order', async t => {
  const project = 'ibird-react', path = `/api/projects/${project}/start-selection`;
  const writes: string[] = [];
  let jira!: Jira;
  const { store, json } = await fixture(t, store => {
    jira = new Jira(store, { fetch: async (url, init) => {
      const { pathname } = new URL(url);
      if (init?.method === 'POST') writes.push(pathname);
      if (pathname.endsWith('/transitions')) return Response.json({ transitions: [{ id: '11', to: { name: 'In Progress' } }] });
      if (pathname.endsWith('/HELP-71')) return Response.json({ fields: { summary: 'Fix Jira issue' } });
      return Response.json({});
    } });
    jira.start();
    return { jira };
  });
  await store.writeProject({ ...await store.getProject(project), jira: { project: 'HELP', start_status: 'In Progress' } });
  await json(`/api/projects/${project}/jira/connection`, 'PUT', { site: 'https://jira.example', email: 'test@example.com', token: 'fixture-only' });
  const first = await store.createTask(project, { title: 'First', request: '', backlog: true });
  const second = await store.createTask(project, { title: 'Second', request: '', backlog: true, after: [first.id] });
  const invalid = await json(path, 'POST', { mode: 'ordered', tasks: [second.id, first.id] });
  assert.equal(invalid.status, 409);
  assert.equal((await store.getTask(first.id)).backlog, true);
  const started = await json(path, 'POST', { mode: 'ordered', feature: '', tasks: [first.id, second.id], jira: ['help-71'] });
  assert.equal(started.status, 201);
  const [one, two, three] = started.data.tasks;
  assert.deepEqual([one.id, two.id, three.jira_key], [first.id, second.id, 'HELP-71']);
  assert.deepEqual(two.after, [first.id]);
  assert.deepEqual(three.after, [second.id]);
  assert.ok(started.data.tasks.every((task: { backlog: boolean }) => task.backlog === false));
  assert.deepEqual(writes, []);
  // The worker clears Starts after once the preceding task lands.
  await store.editTask(three.id, { after: [] });
  await store.transition(three.id, 'start-planning');
  await store.transition(three.id, 'plan-ready');
  await store.transition(three.id, 'approve');
  assert.equal((await store.transition(three.id, 'start')).ok, true);
  await jira.idle();
  assert.deepEqual(writes, ['/rest/api/3/issue/HELP-71/transitions']);
  const additional = await store.createTask(project, { title: 'Independent', request: '', backlog: true });
  const parallel = await json(path, 'POST', { mode: 'parallel', tasks: [additional.id] });
  assert.equal(parallel.status, 201);
  assert.deepEqual(parallel.data.tasks[0].after ?? [], []);
  const batchItems = await Promise.all(['Batch one', 'Batch two'].map(title => store.createTask(project, { title, request: '', backlog: true })));
  const batch = await json(path, 'POST', { mode: 'batch', feature: '', tasks: batchItems.map(task => task.id) });
  assert.equal(batch.status, 201);
  assert.deepEqual(batch.data.task.batch.items, batchItems.map(task => task.id));
  assert.equal((await store.getTask(batchItems[0].id)).backlog, true);
});

test('Jira HTTP endpoints and unset write settings preserve core task behavior', async t => {
  const calls: string[] = [];
  const remote = await fakeHTTP(t, (path, body, req) => {
    calls.push(req.method + ' ' + path);
    if (path.includes('search/jql')) return { issues: [] };
    return {};
  });
  let jira!: Jira;
  const { store, json } = await fixture(t, store => { jira = new Jira(store, { fetch: remote.fetch }); return { jira }; });
  jira.start(); t.after(() => jira.stop());
  assert.equal((await json('/api/projects/ibird-react/jira/options')).status, 409);
  assert.equal((await json('/api/projects/ibird-react/jira/tickets')).status, 409);
  assert.equal((await json('/api/projects/ibird-react/jira/connection', 'PUT', { site: 'https://jira.example', email: 'test@example.com', token: 'fixture-only' })).data.configured, true);
  await store.writeProject({ ...await store.getProject('ibird-react'), jira: { project: 'HELP' } });
  assert.deepEqual((await json('/api/projects/ibird-react/jira/tickets?q=scroll&refresh=1')).data, { tickets: [] });
  assert.equal((await json('/api/projects/ibird-react/jira/tickets/OTHER-1/import', 'POST', {})).status, 400);
  const task = await store.createTask('ibird-react', { title: 'No sync', request: '', jira_key: 'HELP-57' });
  await store.updateTask(task.id, task => ({ ...task, state: 'queued' }));
  await store.transition(task.id, 'start'); await store.transition(task.id, 'check'); await store.transition(task.id, 'ready');
  await store.transition(task.id, 'accept'); await store.transition(task.id, 'landed'); await jira.idle();
  const cancelled = await store.createTask('ibird-react', { title: 'Cancel without comment', request: '', jira_key: 'HELP-58' });
  await store.transition(cancelled.id, 'cancel'); await jira.idle();
  assert.ok(calls.every(call => call.startsWith('GET ')));
  assert.equal((await json('/api/projects/ibird-react/jira/connection', 'DELETE')).data.configured, false);
});


test('startup migrates global connections once and later projects start disconnected', async t => {
  const { store, dir, json } = await fixture(t);
  await store.writeProject({ ...await store.getProject('ibird-react'), id: 'second', name: 'Second' });
  await writeFile(join(dir, 'secrets.json'), JSON.stringify({ jira: { site: 'https://old.example', email: 'owner@example.com', token: 'migration-jira' }, telegram: { token: 'migration-bot', bot_username: 'old_bot', offset: 19, owner_id: 7, chat_id: 8, chat_title: 'Old chat', is_forum: true, topics: { 'ibird-react': 21, second: 22 } } }));
  await store.init();
  const { readSecrets } = await import('../src/core/settings.ts');
  const secrets = await readSecrets(store);
  assert.ok(!Object.hasOwn(secrets, 'jira') && !Object.hasOwn(secrets, 'telegram'));
  assert.equal(Object.keys(secrets.bots ?? {}).length, 1);
  for (const [id, thread] of [['ibird-react', 21], ['second', 22]] as const) {
    const connection = secrets.projects?.[id];
    assert.equal(connection?.jira?.site, 'https://old.example');
    assert.ok(connection?.jira?.token === 'migration-jira');
    assert.equal(connection?.telegram?.thread, thread);
    assert.equal(connection?.telegram?.owner_id, 7);
    assert.equal(secrets.bots?.[connection!.telegram!.bot]?.offset, 19);
  }
  assert.equal((await stat(join(dir, 'secrets.json'))).mode & 0o777, 0o600);
  const before = await readFile(join(dir, 'secrets.json'), 'utf8');
  await store.init(); assert.ok(await readFile(join(dir, 'secrets.json'), 'utf8') === before);
  await store.writeProject({ ...await store.getProject('second'), id: 'later' });
  assert.deepEqual((await json('/api/projects/later/connections')).data, { jira: { configured: false }, telegram: { configured: false, paired: false } });
});

test('projects use their own Jira credentials and cache, and can copy a connection', async t => {
  const seen: string[] = [];
  const { store, json } = await fixture(t, store => ({ jira: new Jira(store, { fetch: async (url, init) => {
    if (url.includes('/search/jql')) seen.push(new URL(url).origin + ':' + Buffer.from(String((init?.headers as any).Authorization).slice(6), 'base64').toString().split(':')[0]);
    return Response.json(url.includes('/search/jql') ? { issues: [] } : { values: [{ key: 'HELP', name: 'Help' }] });
  } }) }));
  for (const id of ['ibird-react', 'second']) await store.writeProject({ ...await store.getProject('ibird-react'), id, jira: { project: 'HELP' } });
  for (const [id, site, email] of [['ibird-react', 'https://one.example', 'one@example.com'], ['second', 'https://two.example', 'two@example.com']]) {
    assert.equal((await json(`/api/projects/${id}/jira/connection`, 'PUT', { site, email, token: 'fake-private' })).status, 200);
    assert.equal((await json(`/api/projects/${id}/jira/projects`)).status, 200);
    await json(`/api/projects/${id}/jira/tickets`); await json(`/api/projects/${id}/jira/tickets`);
  }
  assert.deepEqual(seen, ['https://one.example:one@example.com', 'https://two.example:two@example.com']);
  assert.equal((await json('/api/projects/second/jira/connection', 'PUT', { same_as: 'ibird-react' })).status, 200);
  assert.equal((await json('/api/projects/second/connections')).data.jira.site, 'https://one.example');
  assert.equal((await json('/api/settings')).data.connections, undefined);
  assert.equal((await json('/api/settings/jira', 'PUT', {})).status, 404);
  assert.equal((await json('/api/settings/telegram', 'DELETE')).status, 404);
  assert.equal((await json('/api/jira/projects')).status, 404);
});

test('failed done-sync stays pending with its build and retry reports the real result', async t => {
  let reject = true;
  const { store, json } = await fixture(t, store => ({ jira: new Jira(store, { fetch: async (url, init) => {
    if (init?.method === 'POST' && reject) return Response.json({}, { status: 401 });
    return Response.json(url.endsWith('/transitions') ? { transitions: [{ id: '1', to: { name: 'Done' } }] } : {});
  } }) }));
  await store.writeProject({ ...await store.getProject('ibird-react'), jira: { project: 'HELP', done_status: 'Done' } });
  await json('/api/projects/ibird-react/jira/connection', 'PUT', { site: 'https://fixture.invalid', email: 'test@example.invalid', token: 'fake-only' });
  const task = await store.createTask('ibird-react', { title: 'Pending', request: '', jira_key: 'HELP-1' });
  await store.updateTask(task.id, t => ({ ...t, state: 'done' }));
  assert.equal((await json(`/api/tasks/${task.id}/jira/sync`, 'POST', { build: '2' })).status, 502);
  const pending = await store.getTask(task.id);
  assert.equal(pending.build, '2'); assert.ok(pending.jira_pending?.reason);
  assert.ok(!(await store.readEvents(task.id)).some(e => e.type === 'jira-updated'));
  assert.equal((await json('/api/projects/ibird-react/release')).data.jira_pending[0].id, task.id);
  reject = false;
  assert.equal((await json(`/api/tasks/${task.id}/jira/sync`, 'POST', {})).status, 200);
  assert.equal((await store.getTask(task.id)).jira_pending, undefined);
});

test('done-sync serializes by ticket and persists each build step across calls and instances', async t => {
  let rejectAssignee = true, loseResponse = false, visible = true;
  let status = 'Open', assignee: string | null = null;
  const writes: string[] = [], notes: any[] = [];
  const transport = async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST' || init?.method === 'PUT') {
      writes.push(url.split('/').at(-1)!);
      if (url.endsWith('/assignee') && rejectAssignee) return Response.json({}, { status: 401 });
      if (url.endsWith('/transitions')) status = 'Done';
      if (url.endsWith('/assignee')) assignee = 'owner';
      if (url.endsWith('/comment')) { notes.push(JSON.parse(String(init.body))); if (loseResponse) throw new Error('Response lost'); }
    }
    if (url.includes('?fields=')) return Response.json({ fields: { status: { name: status }, assignee: assignee && { accountId: assignee } } });
    if (url.includes('/comment?')) return Response.json({ comments: visible ? notes : [], total: visible ? notes.length : 0 });
    return Response.json(url.endsWith('/transitions') ? { transitions: [{ id: '1', to: { name: 'Done' } }] } : {});
  };
  const { store } = await fixture(t);
  const jira = new Jira(store, { fetch: transport });
  await store.writeProject({ ...await store.getProject('ibird-react'), jira: { project: 'HELP', done_status: 'Done', done_assignee: 'owner' } });
  await jira.connect('ibird-react', { site: 'https://fixture.invalid', email: 'test@example.invalid', token: 'fake-only' });
  const tasks: { id: string }[] = [];
  for (let i = 0; i < 2; i++) { const task = await store.createTask('ibird-react', { title: 'Same ticket', request: '', jira_key: 'HELP-2' }); tasks.push(await store.updateTask(task.id, t => ({ ...t, state: 'done' }))); }
  const lastEvent = async (type: string) => (await store.readEvents(tasks[0].id)).findLast(e => e.type === type)?.data;
  await assert.rejects(jira.syncDone(tasks[0].id, '7'));
  assert.deepEqual(await lastEvent('jira-error'), { build: '7', steps: {
    transition: { result: 'done', status: 'Done', confirmed: true },
    assignee: { result: 'failed', status: 'the configured assignee', reason: 'check the site, email and API token.' }, note: { result: 'done' },
  } });
  rejectAssignee = false;
  const restarted = new Jira(store, { fetch: transport });
  await Promise.all([jira.syncDone(tasks[0].id, '7'), restarted.syncDone(tasks[1].id, '7'), restarted.markDone('ibird-react', 'HELP-2', '7')]);
  await restarted.syncDone(tasks[0].id, '7');
  assert.deepEqual(await lastEvent('jira-updated'), { build: '7', steps: {
    transition: { result: 'already', status: 'Done', confirmed: true }, assignee: { result: 'already', status: 'the configured assignee' }, note: { result: 'already' },
  } });
  assert.equal(writes.filter(step => step === 'transitions').length, 1);
  assert.equal(writes.filter(step => step === 'assignee').length, 2);
  assert.equal(notes.length, 1); assert.equal(adfMarkdown(notes[0].body), 'Resolved in build 7.');
  assert.deepEqual(notes[0].properties, [{ key: 'sd.public.comment', value: { internal: true } }]);
  loseResponse = true; visible = false;
  await assert.rejects(jira.syncDone(tasks[0].id, '8'));
  await assert.rejects(new Jira(store, { fetch: transport }).syncDone(tasks[0].id, '8'), /may already have reached/);
  assert.equal(notes.length, 2);
  visible = true;
  await new Jira(store, { fetch: transport }).syncDone(tasks[0].id, '8');
  assert.equal(notes.length, 2);
  loseResponse = false;
  await jira.syncDone(tasks[0].id, '9');
  assert.deepEqual(await lastEvent('jira-updated'), { build: '9', steps: {
    transition: { result: 'done', status: 'Done', confirmed: true }, assignee: { result: 'done', status: 'the configured assignee' }, note: { result: 'done' },
  } });
});

test('keeping Jira open is per task and each build comment is posted once in either order', async t => {
  const writes: string[] = [], comments: any[] = [];
  let jira!: Jira, status = 'Open', assignee: string | undefined;
  const { store, json } = await fixture(t, store => {
    jira = new Jira(store, { fetch: async (url, init) => {
      const path = new URL(url).pathname;
      if (init?.method === 'POST' || init?.method === 'PUT') {
        writes.push(path.split('/').at(-1)!);
        if (path.endsWith('/transitions')) status = 'Done';
        if (path.endsWith('/assignee')) assignee = JSON.parse(String(init.body)).accountId;
        if (path.endsWith('/comment')) comments.push(JSON.parse(String(init.body)));
      }
      if (url.includes('?fields=')) return Response.json({ fields: { status: { name: status }, assignee: { accountId: assignee } } });
      if (path.endsWith('/search/jql')) return Response.json({ issues: [{ key: 'HELP-2', fields: { status: { name: status } } }] });
      if (url.includes('/comment?')) return Response.json({ comments });
      return Response.json({ transitions: [{ id: '1', to: { name: 'Done' } }] });
    } });
    return { jira };
  }, { inMemory: true });
  const project = { ...await store.getProject('ibird-react'), release: 'true', jira: { project: 'HELP', done_status: 'Done', done_assignee: 'owner' } };
  await store.writeProject(project);
  await jira.connect(project.id, { site: 'https://fixture.invalid', email: 'test@example.invalid', token: 'fake-only' });
  const create = async () => {
    const task = await store.createTask(project.id, { title: 'Same ticket', request: '', jira_key: 'HELP-2' });
    return store.updateTask(task.id, t => ({ ...t, state: 'done' }));
  };
  for (const build of ['7', '8']) {
    const close = await create(), keep = await create();
    const path = `/api/tasks/${keep.id}/jira/keep-open`;
    assert.equal((await json(path, 'PUT', { keep_open: true })).data.task.jira_keep_open, true);
    assert.equal((await jira.tickets(project.id))[0].task_keep_open, true);
    writes.length = 0; status = 'Open'; assignee = undefined;
    if (build === '8') await jira.syncDone(close.id, build);
    const beforeKeep = { status, assignee };
    await jira.syncDone(keep.id, build);
    await jira.syncDone(keep.id);
    assert.deepEqual({ status, assignee }, beforeKeep);
    if (build === '7') {
      assert.deepEqual(writes, ['comment']);
      await jira.syncDone(close.id, build);
    }
    await jira.syncDone(close.id);
    assert.equal(status, 'Done');
    assert.equal(assignee, 'owner');
    assert.equal(writes.filter(write => write === 'comment').length, 2);
    assert.ok(comments.slice(-2).every(comment => comment.properties[0].value.internal === true));
    const content = comments.slice(-2).map(comment => adfMarkdown(comment.body));
    const open = `Included in build ${build}. The ticket stays open.`, resolved = `Resolved in build ${build}.`;
    assert.deepEqual(content, build === '7' ? [open, resolved] : [resolved, open]);
    assert.equal((await json(path, 'PUT', { keep_open: false })).status, 409);
    assert.equal((await store.getTask(keep.id)).build, build);
    assert.match((await store.readEvents(keep.id)).findLast(event => event.type === 'jira-updated')!.text, /Kept HELP-2 open/);
  }
  const noNumber = await create(), noNumberPath = `/api/tasks/${noNumber.id}/jira/keep-open`;
  assert.equal((await json(noNumberPath, 'PUT', { keep_open: true })).status, 200);
  writes.length = 0;
  assert.equal((await jira.syncDone(noNumber.id, '')).build, undefined);
  assert.deepEqual(writes, []);
  assert.equal((await json(noNumberPath, 'PUT', { keep_open: false })).status, 409);
  const normal = await create();
  await jira.syncDone(normal.id, '');
  assert.equal((await jira.status(normal.id)).waiting, true);
  assert.equal((await jira.tickets(project.id))[0].task_waiting, true);
  assert.equal((await json(`/api/tasks/${normal.id}/jira/keep-open`, 'PUT', { keep_open: true })).status, 409);

  // A project without a release command uses the saved choice as soon as the task lands.
  await store.writeProject({ ...project, release: undefined });
  const local = await store.createTask(project.id, { title: 'Lands without a release', request: '', jira_key: 'HELP-3' });
  await store.updateTask(local.id, task => ({ ...task, state: 'landing' }));
  const path = `/api/tasks/${local.id}/jira/keep-open`;
  assert.equal((await json(path, 'PUT', { keep_open: true })).status, 200);
  writes.length = 0;
  jira.start();
  assert.equal((await store.transition(local.id, 'landed')).ok, true);
  await jira.idle();
  assert.deepEqual(writes, []);
  assert.match((await store.readEvents(local.id)).findLast(event => event.type === 'jira-updated')!.text, /Kept HELP-3 open/);
  assert.equal((await json(path, 'PUT', { keep_open: false })).status, 409);
});

test('a Jira note keeps line breaks and visibility and reports and records send failures', async t => {
  const writes: string[] = [], comments: any[] = [];
  let assignmentFails = false, loseNote = false, rejectNote = false;
  const { store, json } = await fixture(t, store => ({ jira: new Jira(store, { fetch: async (url, init) => {
    if (init?.method === 'PUT') {
      writes.push(JSON.parse(String(init.body)).accountId);
      if (assignmentFails) return Response.json({}, { status: 403 });
    }
    if (init?.method === 'POST') {
      writes.push('comment');
      if (rejectNote) return Response.json({}, { status: 403 });
      comments.push(JSON.parse(String(init.body)));
      if (loseNote) throw new Error('Response lost');
    }
    return Response.json({ fields: { status: { name: 'Open' } } });
  } }) }), { inMemory: true });
  const project = 'ibird-react';
  const configured = { ...await store.getProject(project), jira: { project: 'HELP', done_assignee: 'owner', done_assignee_name: 'Mitch' } };
  await store.writeProject(configured);
  await json(`/api/projects/${project}/jira/connection`, 'PUT', { site: 'https://fixture.invalid', email: 'test@example.invalid', token: 'fake-only' });
  const task = await store.createTask(project, { title: 'Write a note', request: '', jira_key: 'HELP-2' });
  const path = `/api/tasks/${task.id}/jira`, text = 'First line\n\nSecond line.';
  const { data: preview } = await json(path + '/status');
  assert.equal(preview.done_assignee_name, 'Mitch');
  const assign = { accountId: preview.done_assignee, name: preview.done_assignee_name };
  assert.deepEqual(writes, []);
  assert.equal((await json(path + '/note', 'POST', { text })).status, 200);
  assert.equal((await json(path + '/note', 'POST', { text, public: true, assign })).status, 200);
  assert.deepEqual(writes, ['comment', 'owner', 'comment']);
  assert.deepEqual(comments.map(note => note.properties[0].value.internal), [true, false]);
  assert.deepEqual(comments.map(note => adfMarkdown(note.body)), [text, text]);

  await store.writeProject({ ...configured, jira: { ...configured.jira, done_assignee: 'someone-else' } });
  const stale = await json(path + '/note', 'POST', { text, assign });
  assert.equal(stale.status, 409);
  assert.match(stale.data.error, /Review the refreshed Jira preview/);
  assert.deepEqual(writes, ['comment', 'owner', 'comment']);
  await store.writeProject(configured);

  assignmentFails = true;
  const assignment = await json(path + '/note', 'POST', { text, assign });
  assert.equal(assignment.status, 502);
  assert.match(assignment.data.error, /Could not assign HELP-2 to Mitch.*No note was sent/);
  assert.equal(comments.length, 2);
  assignmentFails = false; rejectNote = true;
  const rejected = await json(path + '/note', 'POST', { text, assign });
  assert.match(rejected.data.error, /Assigned HELP-2 to Mitch\. Jira rejected the note/);
  rejectNote = false; loseNote = true;
  const lost = await json(path + '/note', 'POST', { text, assign });
  assert.equal(lost.status, 502);
  assert.match(lost.data.error, /Assigned HELP-2 to Mitch\. The note may have arrived.*Check HELP-2 in Jira before sending again/);
  assert.equal(comments.length, 3);
  const events = (await store.readEvents(task.id)).filter(event => event.type.startsWith('jira-note-'));
  assert.deepEqual(events.map(event => event.type), [
    'jira-note-sent', 'jira-note-sent', 'jira-note-error', 'jira-note-error', 'jira-note-error', 'jira-note-error',
  ]);
  assert.ok(events.every(event => event.data.note === text));
});

test('owner Jira update re-checks the live ticket; automatic update leaves a reopened ticket alone', async t => {
  const project = 'ibird-react', key = 'HELP-52', build = '9', site = 'https://fixture.invalid';
  const writes: string[] = [];
  let status = 'Open', assignee = 'reporter', liveReads = 0, canMove = true;
  const fields = () => ({ summary: 'Reopened ticket', status: { name: status }, assignee: { accountId: assignee } });
  let jira!: Jira;
  const { store, json } = await fixture(t, store => ({ jira: jira = new Jira(store, { fetch: async (url, init) => {
    const { pathname, search } = new URL(url);
    const endpoint = pathname.split('/').at(-1)!;
    if (init?.method === 'POST' || init?.method === 'PUT') {
      writes.push(endpoint);
      if (endpoint === 'transitions') {
        status = 'Pending on reporter';
        assignee = 'reporter';
      }
      if (endpoint === 'assignee') assignee = JSON.parse(String(init.body)).accountId;
      return new Response(null, { status: 204 });
    }
    if (search === '?fields=status,assignee') liveReads++;
    if (endpoint === key) return Response.json({ fields: fields() });
    if (endpoint === 'jql') return Response.json({ issues: [{ key, fields: fields() }] });
    if (endpoint === 'comment') return Response.json({ comments: [{ body: doc('Resolved in build 9.'), jsdPublic: false }], total: 1 });
    if (endpoint === 'transitions') return Response.json({ transitions: canMove ? [{ id: '1', to: { name: 'Pending on reporter' } }] : [] });
    return Response.json({});
  } }) }));
  await store.writeProject({ ...await store.getProject(project), release: 'false', jira: { project: 'HELP', done_status: 'Pending on reporter', done_assignee: 'owner' } });
  await jira.connect(project, { site, email: 'test@example.invalid', token: 'fake-only' });
  const task = await store.createTask(project, { title: 'Reopened ticket', request: '', jira_key: key }, task => ({ ...task, state: 'done' }));
  const lastEvent = async (type = 'jira-updated') => (await store.readEvents(task.id)).findLast(e => e.type === type)!;
  const sync = () => json(`/api/tasks/${task.id}/jira/sync`, 'POST', {});
  assert.equal((await jira.tickets(project))[0].task_waiting, true);
  await jira.syncDone(task.id, build);
  assert.match((await lastEvent()).text, /^Updated HELP-52 in Jira: moved to Pending on reporter/);
  assert.deepEqual(writes, ['transitions', 'assignee']);
  assert.equal(liveReads, 0);
  assert.equal((await jira.status(task.id)).moved, 'Pending on reporter');

  status = 'Open'; assignee = 'reporter';
  await jira.syncDone(task.id);
  const left = await lastEvent();
  assert.match(left.text, /^Nothing changed in HELP-52 in Jira:.*reopened in Jira after Foreman moved it/);
  assert.deepEqual(left.data.steps, {
    transition: { result: 'left', status: 'Open', confirmed: true, reason: 'reopened in Jira after Foreman moved it' },
    assignee: { result: 'left', reason: 'Jira now shows a different assignee. Automatic updates leave it alone.' },
    note: { result: 'already' },
  });
  assert.equal((await store.getTask(task.id)).jira_pending, undefined);
  assert.deepEqual(writes, ['transitions', 'assignee']);
  assert.equal(liveReads, 1);
  const [ticket] = await jira.tickets(project);
  assert.deepEqual([ticket.status, ticket.task_build, ticket.task_moved, ticket.task_waiting], ['Open', build, 'Pending on reporter', false]);

  assert.equal((await sync()).status, 200);
  assert.match((await lastEvent()).text, /^Updated HELP-52 in Jira: moved to Pending on reporter/);
  assert.deepEqual(writes, ['transitions', 'assignee', 'transitions', 'assignee']);
  assert.equal((await sync()).status, 200);
  assert.match((await lastEvent()).text, /^Nothing changed in HELP-52 in Jira: already Pending on reporter in Jira/);
  assert.equal(liveReads, 4);

  const hash = createHash('sha256').update(site + '/' + key).digest('hex');
  await writeFile(await store.path('jira-done', hash + '.json'), JSON.stringify({ [build]: { transition: true, assignee: true, note: true } }));
  status = 'Open';
  await jira.syncDone(task.id);
  assert.match((await lastEvent()).text, /Jira shows Open, not Pending on reporter.*was not confirmed, so it was left alone/);
  assert.equal((await jira.status(task.id)).moved, undefined);
  canMove = false;
  assert.equal((await sync()).status, 502);
  assert.match((await lastEvent('jira-error')).text, /^Nothing changed.*could not move to Pending on reporter: Jira offers no move from Open to Pending on reporter/);
  assert.deepEqual(writes, ['transitions', 'assignee', 'transitions', 'assignee']);

  canMove = true;
  const marked = await json(`/api/projects/${project}/jira/tickets/${key}/done`, 'POST', { build });
  assert.equal(marked.status, 200);
  assert.match(marked.data.text, /^Updated HELP-52 in Jira: moved to Pending on reporter\. Assigned to the configured assignee/);
  assert.deepEqual(writes, ['transitions', 'assignee', 'transitions', 'assignee', 'transitions', 'assignee']);
});

test('task status returns the configured destination and caches the live Jira status', async t => {
  let reads = 0;
  const remote = await fakeHTTP(t, path => {
    if (path === '/rest/api/3/issue/HELP-32?fields=status') {
      reads++;
      return { fields: { status: { name: 'Open' } } };
    }
    return {};
  });
  const { store, json } = await fixture(t, store => ({ jira: new Jira(store, { fetch: remote.fetch }) }));
  await store.writeProject({ ...await store.getProject('ibird-react'), jira: { project: 'HELP', done_status: 'Ready for test' } });
  await json('/api/projects/ibird-react/jira/connection', 'PUT', { site: 'https://jira.example', email: 'test@example.com', token: 'fixture-only' });
  const task = await store.createTask('ibird-react', { title: 'Check status', request: '', jira_key: 'HELP-32' });
  for (let i = 0; i < 2; i++) {
    const response = await json(`/api/tasks/${task.id}/jira/status`);
    assert.equal(response.status, 200);
    assert.deepEqual(response.data, { key: 'HELP-32', status: 'Open', done_status: 'Ready for test', url: 'https://jira.example/browse/HELP-32', waiting: false });
  }
  assert.equal(reads, 1);
});

test('a reopened ticket starts another task from public comments since the last landing', async t => {
  const project = 'ibird-react', key = 'HELP-93';
  const fields = { summary: 'Scrolling', status: { name: 'Open', statusCategory: { key: 'new' } }, description: doc('Original steps'),
    attachment: [{ id: '1', filename: 'screen.png', mimeType: 'image/png', content: 'https://jira.example/image' }] };
  const comment = (created: string, text: string, jsdPublic = true) => ({ created, body: doc(text), jsdPublic, author: { displayName: 'Mitch' } });
  const comments = [comment('2026-12-01T12:00:00Z', 'Earlier')];
  const writes: string[] = [];
  const { store } = await fixture(t, undefined, { inMemory: true });
  const jira = new Jira(store, { fetch: async (url, options) => {
    if ((options?.method ?? 'GET') !== 'GET') writes.push(url);
    if (url.includes('/search/jql')) return Response.json({ issues: [{ key, fields }] });
    if (url.endsWith('/transitions')) {
      if (options?.method === 'POST') fields.status.name = 'Work in progress';
      return Response.json({ transitions: [{ id: '11', to: { name: 'Work in progress' } }] });
    }
    if (url.includes('/comment?')) return Response.json({ comments });
    if (url.endsWith('/image')) return new Response('png');
    return Response.json({ key, fields });
  } });
  await store.writeProject({ ...await store.getProject(project), jira: { project: 'HELP', start_status: 'Work in progress', done_status: 'Pending on reporter' } });
  await jira.connect(project, { site: 'https://jira.example', email: 'test@example.com', token: 'fixture-only' });
  const first = await jira.importTicket(project, key);
  const cancelled = await store.createTask(project, { title: 'Later', request: '', jira_key: key }, task => ({ ...task, state: 'cancelled' }));
  const row = async () => (await jira.tickets(project, '', true))[0];
  assert.equal((await row()).can_work_again, false);
  await assert.rejects(jira.importTicket(project, key, false, false, { note: 'Another tab' }), { status: 409 });
  await store.updateTask(first.id, task => ({ ...task, state: 'done' }));
  await store.appendEvent(first.id, { type: 'done', t: comments[0].created, data: { action: 'landed', to: 'done' }, text: 'Landed' });
  assert.equal((await row()).task_id, cancelled.id);
  fields.status.name = 'Work in progress';
  assert.equal((await row()).can_work_again, false);
  await assert.rejects(jira.importTicket(project, key, false, false, { request: first.request }), { status: 409 });
  fields.status.name = 'Open';
  assert.equal((await row()).can_work_again, true);
  assert.equal((await jira.ticket(project, key)).request, first.request);
  comments.push(comment('2026-12-01T08:00:00-0500', 'Still broken'), comment('2026-12-01T14:00:00Z', 'Newest'), comment('2026-12-01T15:00:00Z', 'Private', false));
  const draft = await jira.ticket(project, key);
  assert.equal(draft.request, 'New since the last fix\n\nMitch: Newest\n\nMitch: Still broken\n\nAlready done earlier\n\n' + first.request);
  fields.status.name = 'Pending on reporter';
  assert.equal((await row()).can_work_again, false);
  fields.status = { name: 'Closed', statusCategory: { key: 'done' } };
  await assert.rejects(jira.importTicket(project, key, false, false, { request: draft.request }), { status: 409 });
  fields.status = { name: 'Reopened', statusCategory: { key: 'new' } };
  const next = await jira.importTicket(project, key, false, false, { request: draft.request, note: 'Check both' });
  assert.deepEqual([next.jira_key, next.request, next.owner_notes], [key, draft.request, 'Check both']);
  assert.equal((await store.readAttachment(next.id, '1-screen.png')).toString(), 'png');
  assert.equal((await row()).task_id, next.id);
  assert.equal((await row()).can_work_again, false);
  assert.equal((await jira.importTicket(project, key)).id, next.id);
  assert.deepEqual(writes, []);

  jira.start(); t.after(() => jira.stop());
  for (const action of ['start-planning', 'plan-ready', 'approve', 'start'] as const) await store.transition(next.id, action);
  await jira.idle();
  await store.transition(next.id, 'cancel');
  const [afterCancel] = await jira.tickets(project);
  assert.deepEqual([afterCancel.task_state, afterCancel.status, afterCancel.can_work_again], ['cancelled', 'Work in progress', false]);
});

test('Jira import saves edits and the owner note before planning and sends only the start move to Jira', async t => {
  const writes: unknown[] = [];
  let visibleAtDownload = -1;
  let jira!: Jira;
  const { store, json } = await fixture(t, store => {
    jira = new Jira(store, { fetch: async (url, options) => {
      if ((options?.method ?? 'GET') !== 'GET') writes.push([String(url), options?.body]);
      if (String(url).endsWith('/transitions')) return Response.json({ transitions: [{ id: '11', to: { name: 'Working' } }] });
      if (url.endsWith('/image')) {
        visibleAtDownload = (await store.listTasks()).length;
        return new Response('png');
      }
      return Response.json({ key: 'HELP-57', fields: { summary: 'Original', description: doc('Ticket'),
        attachment: [{ id: '2', filename: 'screen.png', mimeType: 'image/png', content: 'https://jira.example/image' }] } });
    } });
    return { jira };
  }, { inMemory: true });
  jira.start();
  await store.writeProject({ ...await store.getProject('ibird-react'), jira: { project: 'HELP', start_status: 'Working' } });
  await jira.connect('ibird-react', { site: 'https://jira.example', email: 'test@example.com', token: 'fixture-private' });
  const path = '/api/projects/ibird-react/jira/tickets/HELP-57/import';
  const edits = { title: 'Local title', request: 'Local text', note: 'Owner instruction' };
  const { data, status } = await json(path, 'POST', edits);
  assert.equal(status, 201);
  const task = await store.getTask(data.task.id);
  assert.deepEqual([task.state, task.title, task.request, task.owner_notes], ['inbox', edits.title, edits.request, edits.note]);
  assert.equal(visibleAtDownload, 0);
  assert.equal((await store.readAttachment(task.id, '2-screen.png')).toString(), 'png');
  assert.equal((await json(path, 'POST', { ...edits, note: 'Other tab' })).status, 409);
  assert.equal((await store.getTask(task.id)).owner_notes, edits.note);
  assert.deepEqual(writes, []);
  for (const action of ['start-planning', 'plan-ready', 'approve', 'start'] as const) await store.transition(task.id, action);
  await jira.idle();
  assert.deepEqual(writes, [['https://jira.example/rest/api/3/issue/HELP-57/transitions', JSON.stringify({ transition: { id: '11' } })]]);
  for (const invalid of [{ title: ' ' }, { request: 1 }, { note: null }]) assert.equal((await json(path, 'POST', invalid)).status, 400);
});
