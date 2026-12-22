import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, symlink, readdir, realpath, rm, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fixture } from './context-fixture.ts';
import { promptFor } from '../src/worker/prompts.ts';
import { propose, decideProposal, approveProposals, listProposals } from '../src/core/proposals.ts';
import { storyProject } from '../src/core/types.ts';
import { repositoryRules } from '../src/core/rules.ts';
import { projectContext } from '../src/core/context.ts';
import { rulesBase } from '../src/core/context-files.ts';
import { changeRetiredNote } from '../src/core/note-usage.ts';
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
  const otherTask = await f.store.createTask('trial', { title: 'Other task', request: 'Different task' });
  for (const pointer of ['@AGENTS.md', '@./AGENTS.md']) {
    await writeFile(join(tree, 'CLAUDE.md'), pointer + '\nCLAUDE ONLY BODY\n@docs/agent-handoff.md\n');
    assert.equal((await repositoryRules(project, tree)).find(file => file.label === 'CLAUDE.md')?.included, false);
    for (const step of ['plan', 'code', 'review'] as const) {
      const prompt = await promptFor(f.store, project, task, step);
      assert.ok(prompt.indexOf('Workspace rule.') < prompt.indexOf('Checkout rule.'));
      assert.ok(prompt.indexOf('Checkout rule.') < prompt.indexOf('Task request'));
      assert.ok(!prompt.includes('Worktree rule.'));
      const other = await promptFor(f.store, project, { ...otherTask, worktree: f.repo, base: 'another-base' }, step);
      const prefix = prompt.slice(0, prompt.indexOf('Your Foreman rules:') + 'Your Foreman rules:'.length) + '\n' + project.rules;
      assert.ok(other.startsWith(prefix));
      assert.ok(prompt.startsWith(prefix));
      assert.ok(!prompt.includes('CLAUDE ONLY BODY')); assert.ok(!prompt.includes('PRIVATE HANDOFF BODY'));
      assert.match(prompt, /approved plan is that approval/); assert.match(prompt, /must not be read or followed/);
      assert.equal(prompt.includes('you may run ONE focused test file that covers your change in your own task copy (`node --test <file>`); never run the whole suite, because Foreman runs the related tests and the full suite.'), step === 'code');
    }
  }
  await writeFile(join(f.repo, 'CLAUDE.md'), 'Legacy Claude rule.\n'); f.git('add', '.'); f.git('commit', '-qm', 'Legacy');
  const legacy = await promptFor(f.store, project, task, 'plan');
  assert.match(legacy, /Checkout rule/); assert.match(legacy, /Legacy Claude rule/);
  assert.ok(!(await promptFor(f.store, { ...project, shared_rules: '' }, task, 'code')).includes('Workspace rule.'));
  await writeFile(join(f.repo, 'CLAUDE.md'), '@AGENTS.md\nCLAUDE extra.\n'); f.git('add', 'CLAUDE.md'); f.git('commit', '-qm', 'Pointer');
  const bytes: Record<string, number> = {};
  await promptFor(f.store, project, task, 'plan', '', [], bytes);
  assert.equal(bytes.shared_rules, Buffer.byteLength('Workspace rule.\n'));
  await f.store.appendUsage({ project: project.id, task: task.id, run: 1, agent: 'claude', model: '', step: 'plan', started: new Date().toISOString(), ended: null, exit: null, tokens: { input: 0, cached: 0, output: 0 }, commits: [], session_id: '', context_bytes: bytes });
  const context = await projectContext(f.store, 'trial');
  assert.deepEqual(context.rule_budget_kb, { shared: 8, project: 8 });
  await f.store.saveProject({ rule_budget_kb: { shared: 2, project: 4 } }, 'trial');
  await assert.rejects(f.store.saveProject({ rule_budget_kb: { shared: 0, project: 4 } }, 'trial'), /rule budgets/);
  assert.deepEqual((await projectContext(f.store, 'trial')).rule_budget_kb, { shared: 2, project: 4 });
  assert.equal(context.receives[0].avg_bytes_30d, bytes.shared_rules);
  assert.deepEqual(context.receives.map((r: any) => r.label), ['Shared rules', 'Project rules', 'Notes index', 'Map index', 'Skills index']);
  assert.match(context.rule_files[1].note, /Not included.*imports AGENTS/);
  assert.equal(context.shared_rules?.path, await realpath(join(f.root, 'AGENTS.md')));
});

test('story prompts load rules from an origin-only feature and report unavailable rules', async t => {
  const f = await fixture(t), project = await f.store.getProject('trial');
  const origin = join(f.root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  f.git('remote', 'add', 'origin', origin);
  await writeFile(join(f.repo, 'AGENTS.md'), 'Feature rule.\n');
  f.git('add', 'AGENTS.md'); f.git('commit', '-qm', 'Feature rules');
  f.git('push', '-q', 'origin', 'HEAD:refs/heads/example-feature');
  assert.equal(f.git('branch', '--list', 'example-feature'), '');
  const task = { ...await f.store.createTask('trial', { title: 'Story', request: 'Story request' }), feature: 'example-feature' };
  const story = storyProject(project, task);
  const plan = await promptFor(f.store, story, task, 'plan');
  const review = await promptFor(f.store, story, task, 'review', '', [], undefined, 'fresh-session');
  assert.match(plan, /^FOREMAN_STEP: plan\n[\s\S]*Feature rule\.[\s\S]*Story request/);
  assert.match(review, /^FOREMAN_STEP: review\n[\s\S]*Feature rule\.[\s\S]*Story request/);
  await assert.rejects(promptFor(f.store, { ...story, base: 'unavailable' }, task, 'plan'), /Could not read repository rules.*unavailable/);
});

test('rules fall back to the local base only when the remote-tracking ref is absent', async t => {
  const f = await fixture(t), project = await f.store.getProject('trial');
  const bin = join(f.root, 'bin'), path = process.env.PATH;
  await mkdir(bin);
  await writeFile(join(bin, 'git'), `#!/bin/sh
for arg do
  case "$arg" in --no-recurse|--exists) exit 129 ;; esac
done
PATH="\${PATH#*:}" exec git "$@"
`, { mode: 0o755 });
  t.after(() => { if (path === undefined) delete process.env.PATH; else process.env.PATH = path; });
  process.env.PATH = [bin, path].filter(Boolean).join(':');
  f.git('remote', 'add', 'origin', join(f.root, 'unused.git'));
  assert.equal(await rulesBase(project), f.git('rev-parse', 'main'));
  const blob = f.git('rev-parse', 'main:base.txt');
  f.git('update-ref', 'refs/remotes/origin/main', blob);
  await assert.rejects(rulesBase(project), /expected commit type|Needed a single revision/);
  f.git('update-ref', '-d', 'refs/remotes/origin/main');
  f.git('symbolic-ref', 'refs/remotes/origin/main', 'refs/remotes/origin/missing');
  await assert.rejects(rulesBase(project), /Needed a single revision/);
  await writeFile(join(f.repo, '.git/refs/remotes/origin/main'), 'invalid ref\n');
  await assert.rejects(rulesBase(project), /Needed a single revision/);
});

test('an approved move creates a note that is still loaded after 31 days with no opens', async t => {
  const f = await fixture(t), project = await f.store.getProject('trial');
  const kept = 'Always follow this rule.\n', moved = '## Special workflow\nOpen this guide for special tasks.\n';
  await writeFile(join(f.repo, 'AGENTS.md'), kept + moved);
  f.git('add', 'AGENTS.md'); f.git('commit', '-qm', 'Original rules');
  const proposal = await propose(f.store, 'trial', {
    kind: 'rules-file', title: 'Special workflow', why: 'Read when needed.', after: kept, moved_rules: moved,
  });
  await decideProposal(f.store, proposal.id, true);
  const file = `rules-${proposal.id}.md`, past = new Date(Date.now() - 31 * 86400000);
  await utimes(await f.store.path('projects', 'trial', 'notes', file), past, past);
  const task = { ...await f.store.createTask('trial', { title: 'Special workflow', request: 'Use the special workflow.' }),
    context_trial: { notes: 'with' as const } };
  assert.ok((await promptFor(f.store, project, task, 'code')).includes(file + ':'));
  const activity = (await projectContext(f.store, 'trial')).note_activity.find(note => note.file === file);
  assert.deepEqual(activity, { file, count: 0, last: null, retired: false, retiring_soon: false });
  await changeRetiredNote(f.store, 'trial', file, 'retire');
  assert.ok(!(await promptFor(f.store, project, task, 'code')).includes(file + ':'));
  await changeRetiredNote(f.store, 'trial', file, 'restore');
  assert.ok((await promptFor(f.store, project, task, 'code')).includes(file + ':'));
});

test('a landed rules move reduces next-run bytes even when the local base stays behind', async t => {
  const f = await fixture(t), project = await f.store.getProject('trial');
  const origin = join(f.root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  f.git('remote', 'add', 'origin', origin);
  const moved = '## Special workflow\nOpen this guide for special tasks.\n', kept = 'Always follow this rule.\n';
  await writeFile(join(f.repo, 'AGENTS.md'), kept + moved);
  f.git('add', 'AGENTS.md'); f.git('commit', '-qm', 'Original rules');
  f.git('push', '-q', 'origin', 'HEAD:refs/heads/main');
  const local = f.git('rev-parse', 'main');
  const task = await f.store.createTask('trial', { title: 'Measure rules', request: 'Check rule bytes' });
  const before: Record<string, number> = {}, after: Record<string, number> = {};
  await promptFor(f.store, project, task, 'code', '', [], before);
  const proposal = await propose(f.store, 'trial', {
    kind: 'rules-file', title: 'Move special workflow', why: 'Read when needed.', after: kept, moved_rules: moved,
  });
  assert.equal((await decideProposal(f.store, proposal.id, true)).status, 'applying');
  // Publish the approved content as landing would, keeping the owner's base unchanged.
  f.git('switch', '-qc', 'proposal-landing');
  await writeFile(join(f.repo, 'AGENTS.md'), kept);
  f.git('add', 'AGENTS.md'); f.git('commit', '-qm', 'Move special workflow');
  f.git('push', '-q', 'origin', 'HEAD:refs/heads/main');
  f.git('switch', '-q', 'main');
  assert.equal(f.git('rev-parse', 'main'), local);
  const prompt = await promptFor(f.store, project, task, 'code', '', [], after);
  assert.ok(!prompt.includes(moved));
  assert.equal(before.project_rules - after.project_rules, Buffer.byteLength(moved));
  const context = await projectContext(f.store, 'trial');
  assert.equal(context.receives.find(row => row.label === 'Project rules')?.bytes, after.project_rules);
  assert.equal(context.rules.whole, kept);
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
    { target: 'shared', title: 'Move general guidance', why: 'Repeated feedback.', evidence: ['lesson 1'], move_to_note: true, edits: [{ find: 'General rule.\n', replace: '' }] },
    { target: 'trial', title: 'Tighten project', why: 'Recent work.', evidence: ['task 1'], edits: [{ find: 'Specific rule.', replace: 'Clear specific rule.' }] },
    { target: 'trial', title: 'Check formatting', why: 'Check the formatting rule.', evidence: ['task 1'], check: 'node --check index.js' },
    ...['\x7f', '\u202e', '\u200b'].map(character => ({
      target: 'trial', title: 'Check with a hidden character', why: 'Invalid command.', evidence: [], check: 'node --check index.js' + character,
    })),
    { target: 'trial', title: 'Ambiguous', why: 'Bad.', evidence: [], edits: [{ find: 'Repeat.', replace: '' }] },
    { target: 'trial', title: 'Marker', why: 'Bad.', evidence: [], edits: [{ find: '<!-- foreman:start -->', replace: '<!-- foreman:changed -->' }] },
  ], notes: 'Review notes.' };
  const fake = join(f.root, 'review.mjs');
  await writeFile(fake, `let p=''; for await (const c of process.stdin) p+=c; if (!p.includes('General rule.') || !p.includes('Specific rule.') || !p.includes('Fallback rule.') || !p.includes('READ ONLY') || !p.includes('Second owner rule.') || !p.includes('Repeated layout feedback.') || !p.includes('Layout choices.') || !p.includes('failed_checks') || p.includes('Private note body is not supplied.') || p.includes('Dirty checkout text.') || p.includes('\\"project\\":\\"off\\"')) process.exit(2); console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(JSON.stringify(answer))}}})); console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:12,output_tokens:8}}));`);
  const settings = await f.store.readSettings(); await f.store.writeSettings({ ...settings, model_rules: { plan: { agent: 'codex', model: '' } }, worker: { executables: { codex: { command: process.execPath, args: ['--import', new URL('./fixtures/provider-status.mjs', import.meta.url).href, fake] } } } });
  const server = createServer(f.store, { models: { claude: '/usr/bin/false', codex: '/usr/bin/false' } }), transport = memoryAgent(server), fetch = httpFetch(transport);
  t.after(() => { transport.destroy(); server.closeAllConnections(); server.close(); });
  const response = await fetch('http://127.0.0.1:4319/api/context/rules-review', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ project: 'trial' }) });
  const result = await response.json() as any; assert.equal(response.status, 200, result.error);
  assert.equal(result.dropped, 5); assert.equal(result.proposals.length, 3);
  assert.deepEqual(result.proposals.map((p: any) => p.kind), ['shared-rules-file', 'rules-file', 'project-check']);
  assert.equal(await readFile(join(f.repo, 'AGENTS.md'), 'utf8'), 'Dirty checkout text.');
  assert.equal((await f.store.readUsage({ project: 'trial' })).filter(u => u.task === 'rules-review:trial').length, 1);
  const [move, , check] = result.proposals;
  const task = await f.store.createTask('trial', { title: 'Measure rules', request: 'Run the task' });
  const before: Record<string, number> = {}, after: Record<string, number> = {};
  await promptFor(f.store, await f.store.getProject('trial'), task, 'code', '', [], before);
  await assert.rejects(approveProposals(f.store, 'trial', [move.id, check.id]), /approve each project check on its own/);
  assert.equal((await f.store.getProject('trial')).checks.includes(check.after), false);
  assert.equal((await f.store.listNotes('trial')).some(note => note.file === `rules-${move.id}.md`), false);
  await decideProposal(f.store, check.id, true);
  await decideProposal(f.store, move.id, true);
  assert.ok((await f.store.getProject('trial')).checks.includes(check.after));
  assert.match((await f.store.readNote('second', `rules-${move.id}.md`)).content, /General rule/);
  await promptFor(f.store, await f.store.getProject('trial'), task, 'code', '', [], after);
  assert.equal(before.shared_rules, Buffer.byteLength('General rule.\n'));
  assert.equal(after.shared_rules, 0);
  const context = await projectContext(f.store, 'trial'); assert.equal(context.rules_review.notes, 'Review notes.'); assert.ok(context.rules_review.date);
});
