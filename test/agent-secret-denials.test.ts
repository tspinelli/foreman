import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { blocked } from '../src/worker/research-files.ts';
import { runAgent, subscriptionEnvironment } from '../src/worker/runner.ts';

const patterns = ['secrets*.json', '.env*', '*.pem', '*.key', '.netrc', '.npmrc', '.git-credentials',
  '*credentials*.json', '.ssh', '.ssh/**', '.aws', '.aws/**'];
const keys = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'GITHUB_TOKEN'];

async function temporaryFolder(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'agent-denials-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function launch(dir: string, agent: 'claude' | 'codex', readonly: boolean) {
  const cli = join(dir, 'cli.mjs');
  await writeFile(cli, `
    const text = JSON.stringify({ args: process.argv.slice(2), env: Object.keys(process.env) });
    console.log(JSON.stringify(process.argv.includes('-p') ? { type: 'result', result: text }
      : { type: 'item.completed', item: { type: 'agent_message', text } }));
  `);
  const original = process.env;
  try {
    process.env = { PATH: original.PATH, HOME: original.HOME, TMPDIR: original.TMPDIR,
      ...Object.fromEntries(keys.map(key => [key, 'fake'])) };
    const { parser, exit } = await runAgent({
      agent, readonly, research: readonly, model: '', cwd: dir, prompt: '', transcript: join(dir, 'transcript'),
      executable: { command: process.execPath, args: [cli] }, signal: AbortSignal.timeout(5000), onEvent() {},
    });
    assert.equal(exit, 0);
    const { args, env }: { args: string[], env: string[] } = JSON.parse(parser.final);
    for (const key of keys) assert.ok(!env.includes(key), key);
    for (const key of ['PATH', 'HOME']) assert.ok(env.includes(key), key);
    return args;
  } finally {
    process.env = original;
  }
}

function values(args: string[], flag: string) {
  return args.filter((_, i) => args[i - 1] === flag);
}

// Claude applies its sandbox only during a signed-in model run, so check its launch settings here.
for (const readonly of [false, true]) {
  test(`Claude ${readonly ? 'read-only' : 'coding'} launch denies private files and strips keys`, async t => {
    const args = await launch(await temporaryFolder(t), 'claude', readonly);
    const { sandbox, permissions } = JSON.parse(values(args, '--settings')[0]);
    assert.equal(sandbox.enabled, true);
    assert.equal(sandbox.allowUnsandboxedCommands, false);
    const tools = ['Read', 'Glob', 'Grep'];
    for (const pattern of [...patterns, '*credentials*']) {
      const expected = readonly || pattern !== '*credentials*';
      assert.equal(sandbox.filesystem.denyRead.includes('/**/' + pattern), expected, pattern);
      for (const tool of tools) assert.equal(permissions.deny.includes(`${tool}(//**/${pattern})`), expected, pattern);
    }
    if (readonly) {
      const denied = values(args, '--disallowedTools')[0].split(',');
      for (const tool of tools) {
        for (const path of ['//**/secrets.json', '**/.env', '**/.env.*', '**/.netrc', '**/.npmrc',
          '**/*.pem', '**/*.key', '**/*credentials*', '**/.aws/**', '**/.ssh/**']) {
          assert.ok(denied.includes(`${tool}(${path})`), `${tool} ${path}`);
        }
      }
    }
  });
}

test('Codex coding launch selects the workspace profile with private file denials and strips keys', async t => {
  const dir = await temporaryFolder(t);
  const args = await launch(dir, 'codex', false);
  assert.ok(args.includes('--strict-config'));
  const config = values(args, '-c');
  assert.ok(config.includes('default_permissions="foreman"'));
  assert.ok(config.includes('permissions.foreman.extends=":workspace"'));
  const filesystem = config.find(value => value.startsWith('permissions.foreman.filesystem='));
  assert.ok(filesystem);
  for (const pattern of patterns) assert.ok(filesystem.includes(`"/**/${pattern}"="deny"`), pattern);
  assert.ok(!filesystem.includes('"/**/*credentials*"'));

  // Only the live filesystem check depends on local sandbox support.
  const sandbox = await prepareSandbox(dir, config);
  await t.test('macOS Codex coding sandbox refuses fake secrets while allowing ordinary files', {
    skip: sandbox.reason,
  }, () => {
    assert.ok(sandbox.read);
    const notes = sandbox.read('notes.txt');
    assert.equal(notes.status, 0, notes.stderr);
    assert.equal(notes.stdout, 'fixture');
    for (const file of secrets) {
      const result = sandbox.read(file);
      assert.equal(result.status, 1, file);
      assert.match(result.stderr, /operation not permitted|permission denied/i, file);
      assert.equal(result.stdout, '', file);
    }
  });
});

test('Codex read-only launch disables shells, uses the filtered file tool and strips keys', async t => {
  const args = await launch(await temporaryFolder(t), 'codex', true);
  const disabled = values(args, '--disable');
  for (const tool of ['shell_tool', 'unified_exec']) assert.ok(disabled.includes(tool), tool);
  const config = values(args, '-c');
  assert.ok(config.includes('sandbox_mode="read-only"'));
  const prefix = 'mcp_servers.research_files.args=';
  const files = config.find(value => value.startsWith(prefix));
  assert.ok(files);
  assert.equal(JSON.parse(files.slice(prefix.length))[0], join(import.meta.dirname, '../src/worker/research-files.ts'));
  for (const path of ['secrets.json', '.env', '.env.local', '.netrc', '.npmrc', '.git-credentials', 'key.pem',
    'aws-credentials.txt', '.aws/credentials', '.ssh/id_ed25519']) assert.ok(blocked(path), path);
  assert.equal(blocked('notes.txt'), false);
});

const secrets = ['secrets.json', '.env', '.ssh/id_ed25519', '.aws/credentials'];

async function prepareSandbox(dir: string, config: string[]) {
  if ('CLAUDECODE' in process.env || 'CODEX_SANDBOX' in process.env) {
    return { reason: "Agents may not run the real Codex CLI. Foreman's checks and the owner run this." };
  }
  if (process.platform !== 'darwin') return { reason: 'Requires the macOS sandbox' };
  const env = { ...subscriptionEnvironment(), CODEX_HOME: join(dir, 'home') };
  if (spawnSync('/usr/bin/which', ['codex'], { env }).status !== 0) return { reason: 'No codex on PATH' };
  try {
    for (const folder of ['.ssh', '.aws', 'home']) await mkdir(join(dir, folder));
    for (const file of [...secrets, 'notes.txt']) await writeFile(join(dir, file), 'fixture');
  } catch (error) {
    return { reason: `Cannot create fake files: ${error}` };
  }
  const profile = config
    .filter(value => value.startsWith('permissions.foreman.') || value.startsWith('default_permissions='))
    .flatMap(value => ['-c', value]);
  const read = (file: string, args = profile) => spawnSync('codex', ['sandbox', 'macos', ...args, '--', '/bin/cat', join(dir, file)], {
    cwd: dir, env, encoding: 'utf8', timeout: 10000,
  });
  // Establish sandbox availability independently so a broken Foreman profile fails the test.
  const notes = read('notes.txt', []);
  if (notes.status !== 0) return { reason: `Sandbox unavailable: ${notes.error || notes.stderr || notes.signal || notes.status}` };
  return { read };
}
