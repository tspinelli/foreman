import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, symlink, readdir, realpath, rm, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fixture } from './context-fixture.ts';
import { promptFor } from '../src/worker/prompts.ts';
import { propose, decideProposal, approveProposals, listProposals, applyProposalFile } from '../src/core/proposals.ts';
import { storyProject } from '../src/core/types.ts';
import { repositoryRules, rulesReviewPath } from '../src/core/rules.ts';
import { projectContext } from '../src/core/context.ts';
import { rulesBase } from '../src/core/context-files.ts';
import { changeRetiredNote } from '../src/core/note-usage.ts';
import { createServer } from '../src/server/app.ts';
import { memoryAgent, httpFetch } from './http-fixture.ts';
import { reviewRules } from '../src/server/rules-review.ts';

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
      assert.equal(prompt.includes('may run ONE focused test file that covers your change in your own task copy (`node --test <file>`); never run the whole suite, because Foreman runs the related tests and the full suite.'), step === 'code');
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
  assert.deepEqual(context.receives.map((r: any) => r.label), ['Shared rules', 'Project rules', 'Notes index', 'Skills index']);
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
  const task = await f.store.createTask('trial', { title: 'Special workflow', request: 'Use the special workflow.' });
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

const ruleEdit = (target: string, find: string, replace = '', title = 'Retire old guidance') =>
  ({ target, title, why: 'This guidance has been superseded.', evidence: [], edits: [{ find, replace }] });

async function rulesReply(f: Awaited<ReturnType<typeof fixture>>, proposals: unknown[] | null, expectedPaths?: string[]) {
  const fake = join(f.root, 'trim.mjs');
  const answer = proposals === null ? 'Invalid JSON' : JSON.stringify({ proposals, notes: '' });
  await writeFile(fake, `
    let prompt = ''; for await (const chunk of process.stdin) prompt += chunk;
    if (${JSON.stringify(expectedPaths ?? [])}.some(path => !prompt.includes(path))) process.exit(2);
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(answer)}}}));
    console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:12,output_tokens:8}}));
  `);
  const settings = await f.store.readSettings();
  await f.store.writeSettings({ ...settings, model_rules: { plan: { agent: 'codex', model: '' } }, worker: {
    executables: { codex: { command: process.execPath, args: ['--import', new URL('./fixtures/provider-status.mjs', import.meta.url).href, fake] } },
  } });
}

test('automatic trims share one attempt per file and respect unfinished work, rejection and review dates', async t => {
  const f = await fixture(t), path = join(f.root, 'AGENTS.md'), oldRule = 'Use the old layout.\n';
  const project = { ...await f.store.getProject('trial'), rule_budget_kb: { shared: 1, project: 1 } };
  await f.store.writeProject(project);
  await f.store.writeProject({ ...project, id: 'second', name: 'Second' });
  await rulesReply(f, [ruleEdit('shared', oldRule)]);
  const auto = (id = 'trial') => reviewRules(f.store, id, { automatic: true });
  const runs = async () => (await f.store.readUsage()).filter(u => u.task.startsWith('rules-review:')).length;
  const expire = () => writeFile(attempt, JSON.stringify({ started: new Date(Date.now() - 31 * 86400000).toISOString() }));
  await writeFile(path, oldRule);
  const attempt = await rulesReviewPath(f.store, await realpath(path), true);
  assert.equal((await auto()).proposed, 0);
  const agents = join(f.repo, 'AGENTS.md');
  let source = oldRule + 'x'.repeat(1600) + '\n';
  await writeFile(agents, source);
  f.git('add', 'AGENTS.md'); f.git('commit', '-qm', 'Oversized project rules');
  const task = await f.store.createTask('second', { title: 'Editing rules', request: '' });
  await f.store.updateTask(task.id, t => ({ ...t, files: ['AGENTS.md'] }));
  assert.equal((await auto()).proposed, 0);
  assert.equal(await runs(), 0);
  await f.store.transition(task.id, 'cancel');
  await writeFile(agents, oldRule);
  f.git('add', 'AGENTS.md'); f.git('commit', '-qm', 'Smaller project rules');
  await writeFile(path, source);
  const overlapping = await Promise.all([auto(), auto('second')]);
  const [first] = overlapping.flatMap(r => r.proposals);
  assert.equal(overlapping.reduce((total, r) => total + r.proposed, 0), 1);
  assert.equal(await runs(), 1);
  assert.equal((await auto()).proposed, 0);
  await expire();
  assert.equal((await auto()).proposed, 0);
  assert.equal(await runs(), 1);
  const manualWhileWaiting = await reviewRules(f.store, 'trial');
  assert.equal(manualWhileWaiting.proposed, 0);
  assert.match(manualWhileWaiting.skipped.join(' '), /Shared rules file already has a change waiting/);

  await decideProposal(f.store, first.id, false);
  const afterManual = await runs();
  assert.equal((await auto()).proposed, 0);
  source += 'x'.repeat(2047);
  await writeFile(path, source);
  assert.equal((await auto()).proposed, 0);
  assert.equal(await runs(), afterManual);
  source += 'x';
  await writeFile(path, source);
  const [second] = (await auto()).proposals;
  assert.ok(second);
  await decideProposal(f.store, second.id, false);

  source += 'y'.repeat(2048);
  await writeFile(path, source);
  await expire();
  await rulesReply(f, null);
  await assert.rejects(auto(), /did not return valid rules review JSON/);
  assert.equal((await projectContext(f.store, 'trial')).rules_review_warning, true);
  const afterFailure = await runs();
  assert.equal((await auto()).proposed, 0);
  assert.equal(await runs(), afterFailure);
  await rulesReply(f, [ruleEdit('shared', oldRule)]);
  const [manual] = (await reviewRules(f.store, 'trial')).proposals;
  assert.ok(manual);
  assert.equal((await projectContext(f.store, 'trial')).rules_review_warning, false);
  await decideProposal(f.store, manual.id, false);
  await writeFile(path, source + 'z'.repeat(2048));
  await expire();
  assert.equal((await auto()).proposed, 0);
  assert.equal(await runs(), afterFailure + 1);
});

test('a combined trim preserves protected rules and saves each moved section before applying it', async t => {
  const f = await fixture(t), project = await f.store.getProject('trial');
  await f.store.writeProject({ ...project, rules: 'Owner guidance.\n' + 'x'.repeat(1100), rule_budget_kb: { shared: 8, project: 1 } });
  const first = '## Layout\nOpen the preview for layout.\n\n', second = '## Formatting\nOpen the formatter when editing prose.\n\n';
  const protectedLine = 'Keep test data in a temporary directory.\n';
  const kept = 'Use the current format.\n';
  const duplicate = 'Check the preview on a phone in the app before sending the final changes.\n';
  const preview = 'Check the preview on a phone.', longer = 'Check the preview on a phone before sending.';
  const original = 'Check the screen on a phone before sending.', shorter = 'Check the screen on a phone.';
  const source = first + second + protectedLine + kept + duplicate + preview + '\n' + original + '\n';
  const trimmed = protectedLine + kept + longer + '\n' + shorter + '\n';
  const path = join(f.repo, 'AGENTS.md');
  await writeFile(path, source);
  f.git('add', '.'); f.git('commit', '-qm', 'Rules');
  await rulesReply(f, [
    { ...ruleEdit('trial', first, '', 'Layout preview'), move_to_note: true },
    { ...ruleEdit('trial', second, '', 'Prose formatting'), move_to_note: true },
    { ...ruleEdit('trial', kept), edits: [{ find: kept, replace: '' }, { find: protectedLine, replace: '' }] },
    { ...ruleEdit('trial', duplicate), why: 'Combine the preview instructions.',
      edits: [{ find: preview, replace: longer }, { find: duplicate, replace: '' }] },
    ruleEdit('trial', original, shorter), ruleEdit('trial', original),
  ]);
  const { proposals: [proposal], proposed, dropped } = await reviewRules(f.store, 'trial', { automatic: true });
  assert.equal(proposed, 1);
  assert.equal(dropped, 2);
  assert.equal(proposal.after, trimmed);
  assert.match(proposal.title, /KB to .*KB.*1 removed.*1 shortened.*1 reworded.*2 moved to notes/);
  assert.match(proposal.why, /reaches .* bytes.*protected.*rules outside this file/);
  const evidence = proposal.evidence!.join('\n');
  assert.match(evidence, /Moved to an on-demand note, Layout preview/);
  assert.match(evidence, /Moved to an on-demand note, Prose formatting/);
  assert.match(evidence, /Removed: Check the preview/);
  assert.match(evidence, /Reworded: Check the preview/);
  assert.match(evidence, /Shortened: Check the screen/);
  assert.doesNotMatch(evidence, /Use the current format/);
  assert.equal((await f.store.listNotes('trial')).length, 0);
  assert.equal(await readFile(path, 'utf8'), source);
  const applying = await decideProposal(f.store, proposal.id, true);
  assert.equal(applying.status, 'applying');
  assert.match((await f.store.readNote('trial', `rules-${proposal.id}-1.md`)).content, /Layout[\s\S]*Open the preview/);
  assert.match((await f.store.readNote('trial', `rules-${proposal.id}-2.md`)).content, /Formatting[\s\S]*Open the formatter/);
  assert.equal(await readFile(path, 'utf8'), source);
  await applyProposalFile(f.store, applying, f.repo);
  assert.equal(await readFile(path, 'utf8'), trimmed);
});

test('rules reviews report missing references from the reviewed commit and accept untracked files', async t => {
  const f = await fixture(t), stale = 'Use the old example.\n';
  await f.store.writeProject({ ...await f.store.getProject('trial'), rules: 'x'.repeat(1200), rule_budget_kb: { shared: 8, project: 1 } });
  const source = stale + [
    '[Guide](docs/missing.md#start)', '[Base](base.txt)', '[Draft](docs/draft.md)',
    '[Local only](checkout-only.md)', '[Site](https://example.com/absent.md)', '[Pattern](docs/*.md)', '[Outside](../outside.md)',
  ].join('\n') + '\n';
  await writeFile(join(f.repo, 'AGENTS.md'), source);
  f.git('add', '.'); f.git('commit', '-qm', 'Rules');
  f.git('remote', 'add', 'origin', join(f.root, 'unused-remote'));
  f.git('update-ref', 'refs/remotes/origin/main', f.git('rev-parse', 'HEAD'));
  await writeFile(join(f.repo, 'checkout-only.md'), 'Only tracked on the local branch.\n');
  f.git('add', 'checkout-only.md'); f.git('commit', '-qm', 'Local file');
  await mkdir(join(f.repo, 'docs')); await writeFile(join(f.repo, 'docs/draft.md'), 'Untracked.\n');
  const expected = ['docs/missing.md#start', 'checkout-only.md'];
  await rulesReply(f, [], expected);
  const noChange = await reviewRules(f.store, 'trial');
  assert.equal(noChange.proposed, 0);
  const notes = (await projectContext(f.store, 'trial')).rules_review.notes;
  assert.match(notes, /reaches .* bytes.*1,200 bytes belong to rules outside this file/);
  assert.deepEqual(new Set(notes.match(/was not found: \S+/g)?.map((entry: string) => entry.slice(15))), new Set(expected));

  await rulesReply(f, [ruleEdit('trial', stale)], expected);
  const [proposal] = (await reviewRules(f.store, 'trial')).proposals;
  assert.deepEqual(new Set(proposal.cautions?.map(entry => entry.split('was not found: ')[1])), new Set(expected));
});
