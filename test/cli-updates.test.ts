import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { fixture } from './context-fixture.ts';
import { CliUpdates } from '../src/server/cli-updates.ts';

test('CLI updates wait for idle, refresh models on success and keep a failed provider paused until retested', async t => {
  const { store } = await fixture(t);
  let idle = false, recoveryOnly = false, repaired = false, refreshes = 0, installs = 0;
  let claudeChecks = 0, codexChecks = 0;
  const versions = { claude: '1.0.0', codex: '1.0.0' };
  const updates = new CliUpdates(store, {
    enabled: true, idle: async recovering => idle && (!recoveryOnly || recovering), resume() {}, refresh: async () => { refreshes++; },
    backoff: [0, 0],
    resolvePath: async agent => '/usr/local/lib/node_modules/' + agent,
    run: async (file, args, cwd) => {
      if (args[0] === '--version') return versions[file as keyof typeof versions];
      if (file === 'npm' && args[0] === 'view') return '1.1.0';
      if (file === 'npm' && args[0] === 'install') {
        installs++;
        if (args[2].includes('codex')) throw new Error('EACCES');
        versions.claude = '1.1.0'; return '';
      }
      assert.ok(cwd);
      if (args[0] === 'auth') return JSON.stringify({ authMethod: 'claude.ai' });
      if (args[0] === 'login') return 'Logged in using ChatGPT';
      if (file === 'claude' && ++claudeChecks === 1) return 'Not ready';
      if (file === 'codex') {
        codexChecks++;
        if (!repaired) throw new Error('Sign in again.');
      }
      return 'OK';
    },
  });
  assert.equal((await updates.check()).agents.codex?.state, 'available');
  assert.equal(installs, 0);
  assert.equal((await updates.check(true, undefined, 'claude')).agents.claude?.state, 'queued');
  idle = true;
  await updates.check(false);
  const manual = (await updates.check(true, undefined, 'codex')).agents.codex!;
  assert.equal(manual.state, 'needs-owner');
  versions.codex = '1.1.0';
  manual.at = new Date(0).toISOString();
  await updates.save();
  assert.deepEqual((await updates.check(false)).agents.codex, manual);
  const { agents } = await updates.check();
  assert.equal(installs, 2); assert.equal(refreshes, 1);
  assert.equal(claudeChecks, 2);
  assert.equal(codexChecks, 3);
  assert.equal(updates.history.filter(row => row.text.includes('check failed')).length, 4);
  assert.equal(agents.codex?.error, 'Sign in again.');
  assert.equal(agents.codex?.rollback, 'npm install -g @openai/codex@1.0.0');
  assert.ok((await store.chatPauses()).codex!.until > Date.now());
  assert.ok((await store.chatPauses()).claude!.until <= Date.now());
  const task = await store.createTask('trial', { title: 'Parked review', request: 'Review the change.' });
  await store.updateTask(task.id, current => ({ ...current, state: 'checking', worker: {
    epoch: 'parked', spent_ms: 0, tokens: 0, pause: { agent: 'codex', kind: 'upgrade', until: 8640000000000000 },
  } }));
  repaired = true;
  recoveryOnly = true;
  assert.equal((await updates.check(false)).agents.codex?.state, 'failed');
  assert.equal(codexChecks, 3);
  const path = await store.path('cli-updates.json');
  const saved = JSON.parse(await readFile(path, 'utf8'));
  saved.agents.codex.at = new Date(Date.now() - 16 * 60000).toISOString();
  await writeFile(path, JSON.stringify(saved));
  idle = false;
  assert.equal((await updates.check(false)).agents.codex?.state, 'failed');
  assert.equal(codexChecks, 3);
  idle = true;
  assert.equal((await updates.check(false)).agents.codex?.state, 'passed');
  assert.equal(codexChecks, 4);
  assert.equal(installs, 2);
  assert.ok((await store.chatPauses()).codex!.until <= Date.now());
  assert.equal((await store.getTask(task.id)).worker?.pause, undefined);
  assert.equal(refreshes, 2);
});
