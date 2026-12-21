import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { atomicWrite } from '../src/core/files.ts';
import { updateSecrets } from '../src/core/settings.ts';
import { defaultSettings } from '../src/core/store.ts';
import { quickChangeLimits } from '../src/worker/config.ts';
import { recordProviderProbe } from '../src/worker/providers.ts';
import { setupActionReady, setupHtml, waitForSetup } from '../src/ui/page-setup.js';
import { addSampleProject, fixture } from './server-fixture.ts';

const fresh = (t: test.TestContext) => fixture(t, undefined, { sample: false, inMemory: true });

test('a fresh board shows seven setup cards and already has the recommended values', async t => {
  const { store, json } = await fresh(t);
  assert.deepEqual(await store.listProjects(), []);
  const response = await json('/api/setup');
  assert.equal(response.status, 200);
  const status = response.data, html = setupHtml(status);
  assert.deepEqual([status.projects, status.tasks, status.finished], [0, 0, false]);
  assert.equal((html.match(/class="adv setup-step"/g) ?? []).length, 7);
  assert.match(html, /The recommended settings are already in place/);
  assert.match(html, /See what this sets/);
  assert.doesNotMatch(html, /Use the recommended settings|Go to the board/);
  for (const field of status.recommended.fields) assert.equal(field.state, 'matching');
  assert.deepEqual(status.recommended.quickChangeLimits, quickChangeLimits);
  assert.equal((await json('/api/setup?finished')).data.finished, false);
});

test('only the next unfinished step opens and Later starts folded until setup is ready', async t => {
  const { json } = await fresh(t);
  const { data } = await json('/api/setup');
  const status = { ...data, mac: { node: "26.0.0", nodeReady: true, git: true } };
  const freshHtml = setupHtml(status);
  const openSteps = [...freshHtml.matchAll(/id="setup-step-([^"]+)"[^>]* open>/g)].map(match => match[1]);
  assert.deepEqual(openSteps, ['project']);
  assert.match(freshHtml, /2 of 3 done/);
  assert.match(freshHtml, /id="setup-later">/);
  const readyHtml = setupHtml({ ...status, projects: 1, ready: true });
  assert.match(readyHtml, /id="setup-later" open>/);
});

test('one usable agent can finish setup and optional connections only expose their status', async t => {
  const { store, dir, json, server } = await fresh(t);
  await addSampleProject(store, dir);
  await recordProviderProbe(store, await store.readSettings(), 'claude', { installed: true, signed_in: false });
  const dummy = 'private-fixture-value';
  await updateSecrets(store, value => { value.projects = { 'ibird-react': { jira: { site: 'https://example.invalid', email: 'demo@example.invalid', token: dummy } } }; });
  const { data } = await json('/api/setup');
  const html = setupHtml(data);
  assert.match(html, /Installed, sign-in needed/);
  assert.match(html, /another model or a fresh session.*hits a limit, work waits/);
  assert.match(html, /<a class="btn board-primary" href="\/">Go to the board<\/a>/);
  assert.doesNotMatch(html, /setup-ring|setup-progress/);
  assert.equal(data.extras.jira, 'ibird-react');
  assert.ok(!JSON.stringify(data).includes(dummy));
  const marker = await readFile(await store.path('setup.json'), 'utf8');
  assert.ok(Date.parse(JSON.parse(marker).finished_at));
  await recordProviderProbe(store, await store.readSettings(), 'codex', { installed: false });
  const missing = (await json('/api/setup')).data;
  assert.equal(missing.ready, false);
  const local = setupHtml({ ...missing, local: true, login: { active: false } });
  assert.match(local, /Sign in to Claude/);
  assert.match(local, /Install Codex/);
  assert.match(local, /Turn on start at login/);
  assert.doesNotMatch(local, /Copy login command/);
  const remote = setupHtml({ ...missing, local: false });
  assert.match(remote, /Open setup on the Mac/);
  assert.doesNotMatch(remote, /data-setup-action|data-setup-fix|Node paths/);
  assert.equal(missing.mac.path, undefined);
  assert.equal(missing.login?.node, undefined);
  assert.equal(missing.restart, undefined);
  server.prependListener('connection', socket => Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1' }));
  const refreshed = (await json('/api/setup?agents=1')).data;
  assert.equal(refreshed.mac.path, process.execPath);
  assert.equal(refreshed.providers.claude.signed_in, true);
  assert.equal(refreshed.providers.codex.installed, true);
  assert.equal((await json('/api/setup?finished')).data.finished, true);
  assert.equal(await readFile(await store.path('setup.json'), 'utf8'), marker);
  const complete = setupHtml({ ...data, copies: { ...data.copies, backup: 'excluded' }, login: { active: true, installed: true }, extras: { ...data.extras, telegram: 'ibird-react', gitleaks: true } });
  assert.match(complete, /You're set up/);
  assert.doesNotMatch(complete, /Turn on start at login/);
  assert.match(complete, /<details class="adv"><summary>Setup checklist/);
});

test('apply fills missing routing and budget values while keeping custom choices on every press', async t => {
  const { store, json } = await fresh(t);
  const file = await store.path('foreman.json'), settings = JSON.parse(await readFile(file, 'utf8'));
  const minutes = defaultSettings.budget.minutes + 1;
  settings.budget = { minutes };
  const { plan, execute, review } = defaultSettings.model_rules;
  await store.writeModelCache(JSON.stringify({ agents: { codex: [{ id: execute.model }] } }));
  for (const stored of [{ execute }, [{ ...execute, step: 'code' }]]) {
    settings.model_rules = stored;
    await atomicWrite(file, JSON.stringify(settings));
    const before = (await json('/api/setup')).data;
    assert.equal(before.recommended.fields.filter((field: { state: string }) => field.state === 'missing').length, 3);
    assert.match(setupHtml(before), /Use the recommended settings/);
    assert.doesNotMatch(setupHtml(before), /Kept your choice/);
    const applied = await json('/api/setup/defaults', 'POST');
    assert.equal(applied.status, 200);
    assert.equal(applied.data.applied.length, 3);
    assert.deepEqual(applied.data.kept, [`Minutes per task: ${minutes} (recommended ${defaultSettings.budget.minutes})`]);
    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.deepEqual(saved.budget, { ...defaultSettings.budget, minutes });
    assert.deepEqual(saved.model_rules, Array.isArray(stored) ? [...stored, { ...plan, step: 'plan' }, { ...review, step: 'review' }] : defaultSettings.model_rules);
    const html = setupHtml((await json('/api/setup')).data, applied.data);
    assert.match(html, /In place, with your own choices/);
    assert.match(html, /Use the recommended settings/);
    assert.match(html, /id="setup-step-defaults"[^>]* open>/);
    assert.match(html, /Kept your choice: Minutes per task.*href="\/settings/s);
    assert.deepEqual((await json('/api/setup/defaults', 'POST')).data, { applied: [], kept: applied.data.kept });
  }
});

test('a board with existing tasks stays finished without a marker or a usable agent', async t => {
  const { store, dir, json } = await fresh(t);
  const project = await addSampleProject(store, dir);
  await store.createTask(project.id, { title: 'Existing work', request: '' });
  for (const agent of ['claude', 'codex'] as const) await recordProviderProbe(store, await store.readSettings(), agent, { installed: false });
  assert.deepEqual((await json('/api/setup?finished')).data, { finished: true });
  const { data } = await json('/api/setup');
  assert.equal(data.finished, true);
  assert.equal(data.ready, false);
  await assert.rejects(readFile(await store.path('setup.json')), { code: 'ENOENT' });
});

test('waitForSetup keeps polling through errors and stale answers', async () => {
  const target = '/new/node', ready = (s: unknown) => setupActionReady('repair', target, s);
  const status = (path: string, node: string, active = true) => ({ mac: { path, nodeReady: true }, login: { node, active } });
  const updated = status(target, target);
  const replies = [new Error('Restarting'), status('/old/node', target), status(target, '/old/node'), status(target, target, false), updated];
  const options = {
    wait: async (ms: number) => { assert.equal(ms, 2000); }, current: () => true, ready,
    call: async (path: string) => { assert.equal(path, '/api/setup'); const next = replies.shift(); if (next instanceof Error) throw next; return next; },
  };
  assert.deepEqual(await waitForSetup(options), { status: updated });
  assert.equal(replies.length, 0);
  assert.ok(setupActionReady('repair', target, status(target, '/stable/node'), '/stable/node'));
  const timeout = await waitForSetup({ ...options, call: async () => status('/old/node', target), tries: 2 });
  assert.ok(timeout.message);
  assert.match(timeout.message, /Reopen setup to check its status/);
});
