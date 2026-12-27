import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { repoCheck } from '../src/core/repositories.ts';
import { fixture } from './server-fixture.ts';

async function repoFixture(t: any) {
  const repo = await realpath(await mkdtemp(join(tmpdir(), 'foreman-setup-')));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Base', '--allow-empty');
  return { repo, git };
}

test('plain Node checks survive the Add form and HTTP save, with a separate Try-it port', async t => {
  const { repo, git } = await repoFixture(t), { json } = await fixture(t);
  await mkdir(join(repo, 'src'));
  await writeFile(join(repo, 'package.json'), JSON.stringify({ scripts: { test: 'node --test test/*.test.ts', start: 'node src/server.ts' } }));
  await writeFile(join(repo, 'src/server.ts'), 'const port = process.env.APP_PORT || 4000;');
  git('branch', 'develop');
  const r = (await json('/api/repo-check', 'POST', { path: repo })).data;
  assert.equal(r.suggestion.gates.tests, 'node --test {files}');
  assert.equal(r.suggestion.base, 'develop');
  assert.match(r.suggestion.try[0].full, /APP_PORT=\{port\}/);
  assert.notEqual(r.suggestion.try[0].full, 'npm run start');
  assert.match(r.suggestion.reasons['gates.tests'], /test script/);
  const { setupProject } = await import('../src/ui/setup.js');
  const input = setupProject(r);
  const saved = await json('/api/projects', 'POST', { ...input, repo, subdir: '' });
  assert.equal(saved.status, 201);
  assert.deepEqual(saved.data.project.checks, []);
  assert.equal(saved.data.project.gates.tests, 'node --test {files}');
  assert.equal(saved.data.project.gates.tests_full, 'npm test');
  await writeFile(join(repo, 'src/server.ts'), 'const port = 4000;');
  const unknown = await repoCheck(repo);
  assert.equal(unknown.suggestion.try.length, 0);
  assert.match(unknown.suggestion.notes.join(' '), /port/i);
  git('update-ref', 'refs/remotes/origin/trunk', 'HEAD'); git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  assert.equal((await repoCheck(repo)).suggestion.base, 'trunk');
});

test('lint suggestions explain missing, nested and root linters', async t => {
  const { repo } = await repoFixture(t);
  const empty = (await repoCheck(repo)).suggestion;
  assert.equal(empty.gates.lint, undefined);
  assert.match(empty.notes.join(' '), /No linter is set up/);
  await mkdir(join(repo, 'client'));
  await writeFile(join(repo, 'client/package.json'), JSON.stringify({ eslintConfig: { extends: 'react-app' } }));
  const nested = (await repoCheck(repo)).suggestion;
  assert.equal(nested.gates.lint, 'cd client && npx eslint {files}');
  assert.match(nested.reasons['gates.lint'], /client/);
  await writeFile(join(repo, '.swiftlint.yml'), '');
  assert.equal((await repoCheck(repo)).suggestion.gates.lint, 'swiftlint lint --quiet {files}');
});

test('justfile and Cargo markers produce explained checks without running recipes', async t => {
  const { repo } = await repoFixture(t);
  await writeFile(join(repo, 'justfile'), 'test:\n  echo test\nlint:\n  echo lint\n');
  let s = (await repoCheck(repo)).suggestion;
  assert.ok(s.checks.includes('just test')); assert.equal(s.gates.lint, 'just lint');
  assert.match(s.reasons['just test'], /justfile/);
  await rm(join(repo, 'justfile')); await writeFile(join(repo, 'Cargo.toml'), '[package]\nname="trial"\n');
  s = (await repoCheck(repo)).suggestion;
  assert.ok(s.checks.includes('cargo test')); assert.ok(s.checks.includes('cargo clippy'));
  assert.match(s.reasons['cargo test'], /Cargo.toml/);
});

test('one read-only setup draft filters unsafe advice and saves no settings', async t => {
  const { repo, git } = await repoFixture(t), { json, store, dir } = await fixture(t, undefined, { inMemory: true });
  const answer = { setup: 'npm ci', checks: [{ command: 'npm test', why: 'Short tests.' }, { command: 'npm run deploy', why: 'Bad advice.' }], gates: { tests: 'npm test' }, try: [], release: { command: 'bundle exec fastlane beta', why: 'Release lane.' }, base: 'main', share: [{ path: '../outside', why: 'Invalid.' }], sensitive: ['auth'], rules: ['Keep tests short.'], questions: ['Which device?'], notes: 'About a minute.' };
  const fake = join(dir, 'setup-agent.mjs');
  await writeFile(fake, `
    const prefix = 'mcp_servers.research_files.args=';
    const withheld = JSON.parse(process.argv.find(arg => arg.startsWith(prefix)).slice(prefix.length))[1];
    let p=''; for await (const c of process.stdin) p+=c; if (!p.includes('READ ONLY') || !p.includes('STRICT JSON') || !process.argv.some(a => a.includes('read-only'))) process.exit(2); console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({...${JSON.stringify(answer)}, sensitive:JSON.parse(withheld)})}})); console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:12,output_tokens:8}}));`);
  const settings = await store.readSettings();
  await store.writeSettings({ ...settings, model_rules: { plan: { agent: 'codex', model: '' } }, worker: { executables: { codex: { command: process.execPath, args: ['--import', new URL('./fixtures/provider-status.mjs', import.meta.url).href, fake] } } } });
  const before = await store.listProjects(), status = git('status', '--porcelain');
  const r = await json('/api/projects/setup-draft', 'POST', { folder: repo });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.sensitive, []);
  assert.deepEqual(r.data.checks, [{ command: 'npm test', why: 'Short tests.' }]);
  assert.deepEqual(r.data.share, []); assert.equal(r.data.release.command, answer.release.command);
  assert.match(r.data.notes, /deploy/i); assert.match(r.data.notes, /share/i);
  assert.deepEqual(await store.listProjects(), before); assert.equal(git('status', '--porcelain'), status);
  assert.ok((await store.readUsage({})).some(u => u.task === `setup:${repo.split('/').at(-1)}`));
  const created = await json('/api/projects', 'POST', { name: 'Trial', repo, base: 'main', share_agents: { 'private.txt': false } });
  const p = created.data.project;
  const redraft = await json(`/api/projects/${p.id}/setup-draft`, 'POST', {});
  assert.equal(redraft.status, 200);
  assert.deepEqual(redraft.data.sensitive, ['private.txt']);
  assert.deepEqual(await store.getProject(p.id), p);
});

test('setup detects a compile-only simulator command from scripts, justfile or shared schemes', async t => {
  for (const [workspace, scheme, config] of [
    ['ios/Bird.xcworkspace', 'Bird Dev', { 'package.json': JSON.stringify({ scripts: { ios: 'expo run:ios --scheme "Bird Dev"', 'ios:local': 'expo run:ios --scheme "Bird Local"' }, dependencies: { expo: '*' } }) }],
    ['Bird.xcworkspace', 'Pro', { justfile: 'scheme := env_var_or_default("BIRD_SCHEME", "Pro")' }],
    ['Example/Bird.xcworkspace', 'Bird App', { 'Example/Bird.xcodeproj/xcshareddata/xcschemes/Bird App.xcscheme': '<Scheme/>' }],
  ] as const) await t.test(scheme, async t => {
    const { repo, git } = await repoFixture(t);
    for (const [file, value] of Object.entries({ ...config, [workspace + '/contents.xcworkspacedata']: '<Workspace/>' })) {
      await mkdir(join(repo, file, '..'), { recursive: true });
      await writeFile(join(repo, file), value);
    }
    git('add', '.');
    const check = await repoCheck(repo);
    const { setupProject } = await import('../src/ui/setup.js');
    const gate = setupProject(check).build_gate;
    assert.equal(gate.enabled, true);
    assert.ok(gate.command.startsWith(`xcodebuild -workspace '${workspace}' -scheme '${scheme}' -configuration Debug -sdk iphonesimulator`));
    assert.match(gate.command, /CODE_SIGNING_ALLOWED=NO build$/);
    if (scheme === 'Bird Dev') assert.match(gate.command, /-derivedDataPath ios\/build/);
  });
});
