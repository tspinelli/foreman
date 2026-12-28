import './process-fixture.ts';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { Agent } from 'node:http';
import { ForemanStore } from '../src/core/index.ts';
import { createServer } from '../src/server/app.ts';
import { MorningSummary } from '../src/server/summary.ts';
import { recordProviderProbe } from '../src/worker/providers.ts';
import { memoryAgent, httpFetch } from './http-fixture.ts';

export function addSampleProject(store: ForemanStore, repo: string) {
  const owner = { agent: 'codex' as const, rules: '' };
  return store.writeProject({ ...owner, id: 'ibird-react', name: 'iBird React', repo, subdir: '', base: 'Develop',
    setup: 'npm ci --ignore-scripts', checks: ['npx tsc --noEmit'], shared_rules: '' });
}

export async function fixture(t: test.TestContext, options: (store: ForemanStore) => Parameters<typeof createServer>[1] = () => ({}), { sample = true, inMemory = false, cleanupRetries = 0 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'foreman-http-'));
  const store = await ForemanStore.open(dir, { watch: false });
  if (sample) await addSampleProject(store, dir);
  const settings = await store.readSettings();
  const cli = { command: process.execPath, args: [join(import.meta.dirname, 'fixtures/agent.mjs')] };
  const fixtureSettings = { ...settings, worker: { ...settings.worker, executables: { codex: cli, claude: cli }, worktree_root: join(dir, 'worktrees') } };
  await store.writeSettings(fixtureSettings);
  // Explicit summary ticks use healthy fake providers.
  for (const agent of ['codex', 'claude'] as const) {
    await recordProviderProbe(store, fixtureSettings, agent, { installed: true, signed_in: true, version: '1.0.0' });
  }
  const services = options(store);
  // Tests drive summary ticks explicitly. A startup tick can race seeded alerts and teardown.
  t.mock.method(MorningSummary.prototype, 'start', () => {});
  const server = createServer(store, { ...services, models: { codex: '/usr/bin/false', claude: '/usr/bin/false', ...services?.models }, loginItem: { home: dir, checkout: dir, launchctl: '/usr/bin/false', loginPath: '/usr/bin:/bin', exit: () => {}, ...services?.loginItem } });
  const cleanups: (() => void | Promise<void>)[] = [];
  const beforeClose = (cleanup: () => void | Promise<void>) => cleanups.push(cleanup);
  let agent: Agent | undefined;
  if (inMemory) agent = memoryAgent(server);
  else try { server.listen(0, '127.0.0.1'); await once(server, 'listening'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error; agent = memoryAgent(server); }
  const port = (server.address() as { port: number } | null)?.port ?? 14317;
  const fetch = httpFetch(agent);
  t.after(async () => { for (const cleanup of cleanups) await cleanup(); await services?.telegram?.stop(); services?.jira?.stop(); await services?.jira?.idle(); store.close(); agent?.destroy(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(dir, { recursive: true, force: true, maxRetries: cleanupRetries }); });
  const base = `http://127.0.0.1:${port}`;
  const json = async (path: string, method = 'GET', body?: unknown) => {
    const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, data: await response.json() as any };
  };
  return { dir, store, server, base, port, json, fetch, beforeClose };
}

