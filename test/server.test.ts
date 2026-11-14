import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Agent } from 'node:http';
import { ForemanStore } from '../src/core/index.ts';
import { createServer } from '../src/server/app.ts';
import { memoryAgent, httpFetch } from './http-fixture.ts';

async function fixture(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'foreman-http-'));
  const store = await ForemanStore.open(dir);
  const server = createServer(store);
  t.after(() => store.close());
  let agent: Agent | undefined;
  try { server.listen(0, '127.0.0.1'); await once(server, 'listening'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error; agent = memoryAgent(server); }
  const port = (server.address() as { port: number } | null)?.port ?? 4317;
  const fetch = httpFetch(agent);
  t.after(async () => { agent?.destroy(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}`;
  const json = async (path: string, method = 'GET', body?: unknown) => {
    const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() as any };
  };
  return { dir, store, server, base, port, json, fetch };
}

// Catches wrong routes/envelopes, non-persisted transitions, unsafe inputs and omitted records.
test('HTTP lifecycle creates, plans, approves, checks, retries and accepts a task', async t => {
  const { store, dir, base, json, fetch } = await fixture(t);
  const created = await json('/api/projects/ibird-react/tasks', 'POST', {
    title: 'Keep species headings visible', request: 'Scroll the tapped heading into view.',
    attachments: [{ name: 'screen.txt', base64: Buffer.from('Screenshot notes').toString('base64') }],
  });
  assert.equal(created.status, 201);
  const id = created.data.task.id;
  assert.equal(created.data.task.state, 'inbox');
  const action = (name: string, note?: string) => json(`/api/tasks/${id}/actions/${name}`, 'POST', { note });
  assert.equal((await action('approve')).status, 409);
  assert.ok((await store.transition(id, 'start-planning')).ok);
  await store.updateTask(id, task => ({ ...task, plan: 'Fix scroll.\n\n**Done when**: checks pass.' }));
  assert.ok((await store.transition(id, 'plan-ready')).ok);
  assert.equal((await action('change-plan', 'Cover landscape too.')).data.task.state, 'planning');
  await store.transition(id, 'plan-ready');
  assert.equal((await action('approve')).data.task.state, 'queued');
  await store.transition(id, 'start'); await store.transition(id, 'check');
  await store.transition(id, 'stuck', 'Ran out of its time budget');
  assert.equal((await action('more-budget')).data.task.budget.minutes, 90);
  await store.transition(id, 'stuck', 'The check failed.');
  assert.equal((await action('retry', 'Try the existing helper.')).data.task.state, 'queued');
  await store.transition(id, 'start'); await store.transition(id, 'check'); await store.transition(id, 'ready');
  assert.equal((await action('request-changes', 'Also test landscape.')).data.task.state, 'queued');
  await store.transition(id, 'start'); await store.transition(id, 'check'); await store.transition(id, 'ready');
  assert.equal((await action('accept')).data.task.state, 'done');
  const receipt = { run: 1, agent: 'codex' as const, model: '', step: 'code' as const,
    started: new Date().toISOString(), ended: new Date().toISOString(), exit: 0,
    tokens: { input: 100, cached: 20, output: 30 }, commits: [], session_id: 'test-session' };
  await store.recordRun(id, receipt, { prompt: 'Fix scrolling.', transcript: '{"text":"done"}\n' });
  const detail = (await json(`/api/tasks/${id}`)).data;
  assert.equal(detail.task.state, 'done'); assert.equal(detail.runs.length, 1);
  assert.ok(detail.events.some((event: any) => event.type === 'approved'));
  assert.match(detail.task.owner_notes, /landscape/);
  assert.equal((await json('/api/projects')).data.projects.length, 1);
  assert.equal((await json('/api/projects/ibird-react')).data.tasks.length, 1);
  assert.equal((await json('/api/overview')).data.recent[0].id, id);
  assert.equal((await json(`/api/tasks/${id}/diff`)).data.diff, '');
  // A branch still has a useful diff after its worktree has been removed.
  const repo = join(dir, 'diff-fixture'); await mkdir(repo);
  const git = (...args: string[]) => promisify(execFile)('git', args, { cwd: repo, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
  await git('init', '--quiet', '--initial-branch=main');
  await writeFile(join(repo, 'screen.txt'), 'Before\n'); await git('add', 'screen.txt');
  await git('-c', 'user.name=Foreman Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Base');
  await git('checkout', '--quiet', '-b', `foreman/${id}`);
  await writeFile(join(repo, 'screen.txt'), 'After\n'); await git('add', 'screen.txt');
  await git('-c', 'user.name=Foreman Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Fix');
  await store.writeProject({ ...await store.getProject('ibird-react'), repo });
  await store.updateTask(id, task => ({ ...task, branch: `foreman/${id}`, base: 'main', worktree: join(dir, 'removed-worktree') }));
  assert.match((await json(`/api/tasks/${id}/diff`)).data.diff, /-Before\n\+After/);
  assert.equal(await (await fetch(`${base}/api/tasks/${id}/attachments/screen.txt`)).text(), 'Screenshot notes');
  assert.equal((await json('/api/notes/ibird-react/patterns.md', 'PUT', { content: '# Scroll helpers\n' })).status, 200);
  assert.equal((await json('/api/notes/ibird-react')).data.notes.length, 1);
  assert.equal((await json('/api/notes/ibird-react/patterns.md')).data.content, '# Scroll helpers\n');
  assert.equal((await json('/api/usage?project=ibird-react')).data.totals.input, 100);
  assert.equal((await json('/api/usage?project=other')).data.usage.length, 0);
  assert.equal((await json('/api/projects/ibird-react/tasks', 'POST', { title: 'Unsafe', request: 'No', attachments: [{ name: '../escape', base64: 'aGk=' }] })).status, 400);
  assert.equal((await json('/api/projects/ibird-react/tasks', 'POST', { title: '' })).status, 400);
  assert.equal((await json(`/api/tasks/${id}/actions/start`, 'POST', {})).status, 400);
  const forbidden = await fetch(base + '/api/overview', { headers: { Host: 'evil.example' } });
  assert.equal(forbidden.status, 403); await forbidden.text();
});

// Catches missing notifications for API writes and external atomic edits, or wrong SSE payloads.
test('SSE delivers full task changes, external file changes and owner-readable activity', async t => {
  const { store, base, json, fetch } = await fixture(t);
  const abort = new AbortController(); t.after(() => abort.abort());
  const stream = await fetch(base + '/api/stream', { signal: abort.signal });
  assert.equal(stream.headers.get('content-type'), 'text/event-stream');
  const reader = stream.body!.getReader(); const decoder = new TextDecoder(); let buffer = '';
  async function until(event: string, predicate: (value: any) => boolean) {
    const timeout = setTimeout(() => abort.abort(), 5000);
    try {
      while (true) {
        const boundary = buffer.indexOf('\n\n');
        if (boundary >= 0) {
          const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
          if (frame.startsWith(`event: ${event}\n`)) { const value = JSON.parse(frame.slice(frame.indexOf('data: ') + 6)); if (predicate(value)) return value; }
        } else { const chunk = await reader.read(); assert.ok(!chunk.done); buffer += decoder.decode(chunk.value, { stream: true }); }
      }
    } finally { clearTimeout(timeout); }
  }
  const task = (await json('/api/projects/ibird-react/tasks', 'POST', { title: 'Scroll correctly', request: 'Keep heading visible.' })).data.task;
  assert.equal((await until('task', value => value.id === task.id)).state, 'inbox');
  const path = await store.taskFile(task.id);
  await writeFile(path, (await readFile(path, 'utf8')).replace('title: Scroll correctly', 'title: External edit'));
  assert.equal((await until('task', value => value.title === 'External edit')).id, task.id);
  await store.appendEvent(task.id, { t: new Date().toISOString(), type: 'activity', text: 'Reading the species screen.', data: {} });
  assert.equal((await until('activity', value => value.id === task.id)).text, 'Reading the species screen.');
  await store.activity(task.id, 'Reading answer.js');
  assert.equal((await until('activity', value => value.id === task.id)).text, 'Reading answer.js');
  assert.ok(!(await store.readEvents(task.id)).some(event => event.text === 'Reading answer.js'));
  abort.abort();
});
