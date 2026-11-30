import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, symlink, readdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fixture } from './context-fixture.ts';
import { promptFor } from '../src/worker/prompts.ts';
import { propose, decideProposal, listProposals } from '../src/core/proposals.ts';
import { projectContext } from '../src/core/context.ts';
import { createServer } from '../src/server/app.ts';
import { memoryAgent, httpFetch } from './http-fixture.ts';

// Catch duplicated pointer content, wrong checkout selection and shared rules leaking through off.
test('prompts load workspace then worktree rules, skip CLAUDE imports, and retain legacy rules', async t => {
  const f = await fixture(t), project = await f.store.getProject('trial');
  await writeFile(join(f.root, 'AGENTS.md'), 'Workspace rule.\n');
  await writeFile(join(f.repo, 'AGENTS.md'), 'Checkout rule.\n');
  f.git('add', '.'); f.git('commit', '-qm', 'Rules');
  const tree = join(f.root, 'tree'); f.git('worktree', 'add', '-q', '--detach', tree, 'main');
  await writeFile(join(tree, 'AGENTS.md'), '../AGENTS.md\nWorktree rule.\n');
  await mkdir(join(tree, 'docs')); await writeFile(join(tree, 'docs/agent-handoff.md'), 'PRIVATE HANDOFF BODY');
  const task = { ...await f.store.createTask('trial', { title: 'Task', request: 'Task request' }), worktree: tree };
  for (const pointer of ['@AGENTS.md', '@./AGENTS.md']) {
    await writeFile(join(tree, 'CLAUDE.md'), pointer + '\nCLAUDE ONLY BODY\n@docs/agent-handoff.md\n');
    for (const step of ['plan', 'code', 'review'] as const) {
      const prompt = await promptFor(f.store, project, task, step);
      assert.ok(prompt.indexOf('Workspace rule.') < prompt.indexOf('Worktree rule.'));
      assert.ok(prompt.indexOf('Worktree rule.') < prompt.indexOf('Task request'));
      assert.ok(!prompt.includes('CLAUDE ONLY BODY')); assert.ok(!prompt.includes('PRIVATE HANDOFF BODY'));
      assert.match(prompt, /approved plan is that approval/); assert.match(prompt, /must not be read or followed/);
      assert.equal(prompt.includes('you may run ONE focused test file that covers your change in your own task copy (`node --test <file>`); never run the whole suite, because Foreman runs the related tests and the full suite.'), step === 'code');
    }
  }
  await writeFile(join(tree, 'CLAUDE.md'), 'Legacy Claude rule.\n');
  const legacy = await promptFor(f.store, project, task, 'plan');
  assert.match(legacy, /Worktree rule/); assert.match(legacy, /Legacy Claude rule/);
  assert.ok(!(await promptFor(f.store, { ...project, shared_rules: '' }, task, 'code')).includes('Workspace rule.'));
  await writeFile(join(f.repo, 'CLAUDE.md'), '@AGENTS.md\nCLAUDE extra.\n'); f.git('add', 'CLAUDE.md'); f.git('commit', '-qm', 'Pointer');
  const bytes: Record<string, number> = {};
  await promptFor(f.store, project, task, 'plan', '', [], bytes);
  assert.equal(bytes.shared_rules, Buffer.byteLength('Workspace rule.\n'));
  await f.store.appendUsage({ project: project.id, task: task.id, run: 1, agent: 'claude', model: '', step: 'plan', started: new Date().toISOString(), ended: null, exit: null, tokens: { input: 0, cached: 0, output: 0 }, commits: [], session_id: '', context_bytes: bytes });
  const context = await projectContext(f.store, 'trial');
  assert.equal(context.receives[0].avg_bytes_30d, bytes.shared_rules);
  assert.deepEqual(context.receives.map((r: any) => r.label), ['Shared rules', 'Project rules', 'Notes index', 'Map index', 'Skills index']);
  assert.match(context.rule_files[1].note, /Not included.*imports AGENTS/);
  assert.equal(context.shared_rules?.path, await realpath(join(f.root, 'AGENTS.md')));
});

test('shared setting validates outside regular rules files and preserves explicit off', async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, 'AGENTS.md'), 'Shared.');
  await f.store.saveProject({ shared_rules: '' }, 'trial');
  assert.equal((await f.store.getProject('trial')).shared_rules, '');
  assert.equal((await projectContext(f.store, 'trial')).shared_rules, null);
  for (const path of ['relative.md', f.root, join(f.repo, 'AGENTS.md'), join(f.root, 'settings.json'), join(f.root, 'secrets.json')]) {
    await assert.rejects(f.store.saveProject({ shared_rules: path }, 'trial'));
  }
  await writeFile(join(f.root, 'large.md'), 'x'.repeat(200 * 1024 + 1));
  await symlink(join(f.root, 'AGENTS.md'), join(f.root, 'link.md'));
  for (const path of [join(f.root, 'large.md'), join(f.root, 'link.md')]) await assert.rejects(f.store.saveProject({ shared_rules: path }, 'trial'));
  await f.store.saveProject({ shared_rules: join(f.root, 'AGENTS.md') }, 'trial');
  await f.store.saveProject({ shared_rules: null }, 'trial');
  assert.equal((await f.store.getProject('trial')).shared_rules, undefined);
  await rm(join(f.root, 'AGENTS.md')); await mkdir(join(f.root, 'AGENTS.md'));
  assert.equal((await projectContext(f.store, 'trial')).shared_rules, null);
  await rm(join(f.root, 'AGENTS.md'), { recursive: true }); await writeFile(join(f.root, 'AGENTS.md'), 'x'.repeat(200 * 1024 + 1));
  await f.store.saveProject({ shared_rules: '' }, 'trial');
  const server = createServer(f.store, { models: { claude: '/usr/bin/false', codex: '/usr/bin/false' } }), transport = memoryAgent(server), fetch = httpFetch(transport);
  t.after(() => { transport.destroy(); server.closeAllConnections(); server.close(); });
  // An invalid detected default must not block the settings screen used to turn it off.
  assert.equal((await fetch('http://127.0.0.1:4319/api/projects/trial')).status, 200);
});

// Catch commits that sweep unrelated staged/dirty files into a shared edit.
test('one shared proposal appears in both projects and commits only its file', async t => {
  const f = await fixture(t), git = (...args: string[]) => execFileSync('git', ['-C', f.root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  const path = join(f.root, 'AGENTS.md'); await writeFile(path, 'Shared before.\n'); await writeFile(join(f.root, 'other.txt'), 'Before.\n');
  git('add', 'AGENTS.md', 'other.txt'); git('commit', '-qm', 'Workspace');
  await writeFile(join(f.root, 'other.txt'), 'Dirty.\n'); git('add', 'other.txt');
  await f.store.writeProject({ ...await f.store.getProject('trial'), id: 'second', name: 'Second' });
  const p = await propose(f.store, 'trial', { kind: 'shared-rules-file', title: 'Shared edit', why: 'Owner edit.', after: 'Shared after.\n' });
  const second = (await listProposals(f.store, 'second')).find(x => x.id === p.id);
  assert.equal(second?.path, await realpath(path));
  assert.equal((await propose(f.store, 'second', { kind: 'shared-rules-file', title: 'Same edit', why: 'Owner edit.', after: 'Shared after.\n' })).id, p.id);
  assert.deepEqual((await f.store.overview()).proposals?.map(p => p.project).sort(), ['second', 'trial']);
  assert.equal((await readdir(join(f.store.root, 'projects/second/proposals')).catch(() => [])).length, 0);
  assert.equal((await decideProposal(f.store, p.id, true)).status, 'approved');
  assert.equal(await readFile(path, 'utf8'), 'Shared after.\n');
  assert.equal(git('show', '--format=', '--name-only', 'HEAD'), 'AGENTS.md');
  assert.equal(git('log', '-1', '--format=%s'), 'Update shared agent rules (via Foreman)');
  assert.equal(git('status', '--porcelain', '--', 'other.txt'), 'M  other.txt'.trim());
  assert.equal((await listProposals(f.store, 'second')).find(x => x.id === p.id)?.status, 'approved');
  // A valid rules filename must never become a git option or a wildcard pathspec.
  const literal = '-rules[1].md'; await writeFile(join(f.root, literal), 'Literal before.\n');
  git('--literal-pathspecs', 'add', '--', literal); git('--literal-pathspecs', 'commit', '--only', '-qm', 'Literal fixture', '--', literal);
  await f.store.saveProject({ shared_rules: join(f.root, literal) }, 'trial');
  const named = await propose(f.store, 'trial', { kind: 'shared-rules-file', title: 'Literal edit', why: 'Owner edit.', after: 'Literal after.\n' });
  await decideProposal(f.store, named.id, true);
  assert.equal(git('show', '--format=', '--name-only', 'HEAD'), literal);
  assert.equal(git('status', '--porcelain', '--', 'other.txt'), 'M  other.txt'.trim());

});

test('shared proposals refuse stale or dirty files and git commit refusals, and plain folders write', async t => {
  const f = await fixture(t), path = join(f.root, 'AGENTS.md'); await writeFile(path, 'Before.\n');
  const input = { kind: 'shared-rules-file' as const, title: 'Edit', why: 'Owner edit.', after: 'After.\n' };
  const p = await propose(f.store, 'trial', input);
  await writeFile(path, 'Changed.\n');
  await assert.rejects(decideProposal(f.store, p.id, true), /changed.*proposal/i);
  assert.equal((await listProposals(f.store, 'trial')).find(x => x.id === p.id)?.status, 'open');
  await writeFile(path, 'Before.\n');
  assert.equal((await decideProposal(f.store, p.id, true)).status, 'approved');
  const git = (...args: string[]) => execFileSync('git', ['-C', f.root, ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid'); git('add', 'AGENTS.md'); git('commit', '-qm', 'Base');
  await writeFile(path, 'Dirty.\n');
  const dirty = await propose(f.store, 'trial', { ...input, after: 'Next.\n' });
  await assert.rejects(decideProposal(f.store, dirty.id, true), /uncommitted/);
  git('add', 'AGENTS.md'); git('commit', '-qm', 'Owner update');
  await writeFile(join(f.root, '.git/index.lock'), 'Held by another git process.');
  await assert.rejects(decideProposal(f.store, dirty.id, true), /commit.*refused/i);
  assert.equal(await readFile(path, 'utf8'), 'Dirty.\n');
  assert.equal((await listProposals(f.store, 'trial')).find(x => x.id === dirty.id)?.status, 'open');
});

test('one rules review turn creates valid proposals and drops nonunique and marker edits', async t => {
  const f = await fixture(t), source = 'Specific rule.\nRepeat.\nRepeat.\n<!-- foreman:start -->\nManaged.\n<!-- foreman:end -->\n';
  await writeFile(join(f.root, 'AGENTS.md'), 'General rule.\n'); await writeFile(join(f.repo, 'AGENTS.md'), source); f.git('add', '.'); f.git('commit', '-qm', 'Rules');
  const secondRepo = join(f.root, 'second'); execFileSync('git', ['clone', '-q', f.repo, secondRepo]);
  await f.store.writeProject({ ...await f.store.getProject('trial'), id: 'second', name: 'Second', repo: secondRepo, rules: 'Second owner rule.' });
  await f.store.writeProject({ ...await f.store.getProject('trial'), id: 'off', name: 'Off', repo: secondRepo, shared_rules: '' });
  await writeFile(join(f.repo, 'AGENTS.md'), 'Dirty checkout text.');
  await writeFile(await f.store.path('projects', 'second', 'lessons.jsonl'), JSON.stringify({ task: 'second-0001', kind: 'retry', text: 'Repeated layout feedback.' }) + '\n');
  await f.store.writeNote('second', 'layout.md', '---\ndescription: Layout choices.\n---\nPrivate note body is not supplied.\n');
  const evidenceTask = await f.store.createTask('second', { title: 'Layout', request: '' });
  await f.store.appendEvent(evidenceTask.id, { t: new Date().toISOString(), type: 'check-failed', text: 'Types failed.', data: { gate: 'types' } });
  const answer = { proposals: [
    { target: 'shared', title: 'Tighten shared', why: 'Repeated feedback.', evidence: ['lesson 1'], edits: [{ find: 'General rule.', replace: 'Clear general rule.' }] },
    { target: 'trial', title: 'Tighten project', why: 'Recent work.', evidence: ['task 1'], edits: [{ find: 'Specific rule.', replace: 'Clear specific rule.' }] },
    { target: 'trial', title: 'Ambiguous', why: 'Bad.', evidence: [], edits: [{ find: 'Repeat.', replace: '' }] },
    { target: 'trial', title: 'Marker', why: 'Bad.', evidence: [], edits: [{ find: '<!-- foreman:start -->', replace: '<!-- foreman:changed -->' }] },
  ], notes: 'Review notes.' };
  const fake = join(f.root, 'review.mjs');
  await writeFile(fake, `let p=''; for await (const c of process.stdin) p+=c; if (!p.includes('General rule.') || !p.includes('Specific rule.') || !p.includes('Fallback rule.') || !p.includes('READ ONLY') || !p.includes('Second owner rule.') || !p.includes('Repeated layout feedback.') || !p.includes('Layout choices.') || !p.includes('failed_checks') || p.includes('Private note body is not supplied.') || p.includes('Dirty checkout text.') || p.includes('\\"project\\":\\"off\\"')) process.exit(2); console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(JSON.stringify(answer))}}})); console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:12,output_tokens:8}}));`);
  const settings = await f.store.readSettings(); await f.store.writeSettings({ ...settings, model_rules: { plan: { agent: 'codex', model: '' } }, worker: { executables: { codex: { command: process.execPath, args: ['--import', new URL('./fixtures/provider-status.mjs', import.meta.url).href, fake] } } } });
  const server = createServer(f.store, { models: { claude: '/usr/bin/false', codex: '/usr/bin/false' } }), transport = memoryAgent(server), fetch = httpFetch(transport);
  t.after(() => { transport.destroy(); server.closeAllConnections(); server.close(); });
  const response = await fetch('http://127.0.0.1:4319/api/context/rules-review', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project: 'trial' }) });
  assert.equal(response.status, 200); const result = await response.json() as any;
  assert.equal(result.dropped, 2); assert.equal(result.proposals.length, 2);
  assert.deepEqual(result.proposals.map((p: any) => p.kind), ['shared-rules-file', 'rules-file']);
  assert.equal(await readFile(join(f.repo, 'AGENTS.md'), 'utf8'), 'Dirty checkout text.');
  assert.equal((await f.store.readUsage({ project: 'trial' })).filter(u => u.task === 'rules-review:trial').length, 1);
  const context = await projectContext(f.store, 'trial'); assert.equal(context.rules_review.notes, 'Review notes.'); assert.ok(context.rules_review.date);
});
