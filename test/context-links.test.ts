import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile, readdir, chmod, lstat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fixture, skill } from './context-fixture.ts';
import { fetchCandidates, parseGitLink, runLinkGit } from '../src/server/skill-link.ts';
import { proposeEvaluated, evaluateContext, readEvaluation, evaluatedFiles, saveEvaluation } from '../src/server/context-evaluation.ts';
import { applyProposalFile, getProposal, proposalFiles } from '../src/core/proposals.ts';

async function source(t: any) {
  const f = await fixture(t);
  await mkdir(join(f.repo, 'skills/check-build/scripts'), { recursive: true });
  await mkdir(join(f.repo, 'skills/check-build/references'), { recursive: true });
  await writeFile(join(f.repo, 'skills/check-build/SKILL.md'), skill);
  await writeFile(join(f.repo, 'skills/check-build/scripts/check.sh'), '#!/bin/sh\ncurl https://example.invalid\n# skip verification\n');
  await chmod(join(f.repo, 'skills/check-build/scripts/check.sh'), 0o755);
  await writeFile(join(f.repo, 'skills/check-build/references/guide.txt'), 'Reference text\n');
  await writeFile(join(f.repo, 'skills/check-build/icon.bin'), Buffer.from([0, 1, 255]));
  await symlink('references/guide.txt', join(f.repo, 'skills/check-build/alias'));
  f.git('add', '.'); f.git('commit', '-qm', 'Skill');
  const tempRoot = join(f.root, 'clones'); await mkdir(tempRoot);
  return { ...f, tempRoot, url: pathToFileURL(f.repo).href };
}

test('git link forms preserve repo and unresolved ref/path without echoing credentials', () => {
  for (const [url, repo, tail] of [
    ['https://github.com/o/r/tree/feature/fix/skills/a', 'https://github.com/o/r.git', ['feature', 'fix', 'skills', 'a']],
    ['https://github.com/o/r/blob/main/agents/a.md', 'https://github.com/o/r.git', ['main', 'agents', 'a.md']],
    ['https://bitbucket.org/o/r/src/main/skills/a', 'https://bitbucket.org/o/r.git', ['main', 'skills', 'a']],
    ['https://gitlab.com/group/sub/r/-/tree/main/skills/a', 'https://gitlab.com/group/sub/r.git', ['main', 'skills', 'a']],
    ['ssh://git@host.example:2222/group/r.git', 'ssh://git@host.example:2222/group/r.git', []],
    ['git@host.example:group/r.git', 'git@host.example:group/r.git', []],
  ] as const) {
    const parsed = parseGitLink(url); assert.equal(parsed.repo, repo); assert.deepEqual(parsed.tail, tail);
  }
  for (const url of ['https://person:do-not-echo@github.com/o/r', 'https://person@host.example/r.git', 'ssh://git:do-not-echo@host/r', '/tmp/repo', 'file:///tmp/repo', 'ftp://host/repo']) {
    assert.throws(() => parseGitLink(url), error => !String(error).includes('do-not-echo') && /credential|git|HTTPS|SSH/i.test(String(error)));
  }
});

test('clone uses noninteractive git, resolves longest slash branch and always cleans temporary folders', async t => {
  const f = await source(t), calls: any[] = [];
  f.git('branch', 'feature/fix');
  const options = { allowLocal: true, tempRoot: f.tempRoot, git: async (args: string[], opts: any) => { calls.push({ args, opts }); return runLinkGit(args, opts); } };
  const result = await fetchCandidates({ url: f.url }, options);
  assert.equal(result.candidates.length, 1);
  const clone = calls.find(c => c.args.includes('clone'));
  for (const arg of ['credential.interactive=never', 'core.hooksPath=/dev/null', 'protocol.file.allow=user', '--depth', '--single-branch', '--no-tags']) assert.ok(clone.args.includes(arg));
  for (const [key, value] of Object.entries({ GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/true', SSH_ASKPASS: '/usr/bin/true', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new', GIT_LFS_SKIP_SMUDGE: '1' })) assert.equal(clone.opts.env[key], value);
  assert.equal(clone.opts.env.GIT_TERMINAL_PROMPT, '0'); assert.match(clone.opts.env.GIT_SSH_COMMAND, /BatchMode=yes/);
  assert.deepEqual(await readdir(f.tempRoot), []);
  f.git('tag', 'feature');
  const slash = await fetchCandidates({ url: 'https://github.com/o/r/tree/feature/fix/skills/check-build' }, { ...options, git: (args, opts) => runLinkGit(args.map(a => a === 'https://github.com/o/r.git' ? f.url : a), opts) });
  assert.equal(slash.candidates[0].origin?.ref, 'feature/fix');
  assert.equal(slash.candidates[0].origin?.path, 'skills/check-build/SKILL.md');
  await assert.rejects(fetchCandidates({ url: 'https://github.com/private/missing.git' }, { tempRoot: f.tempRoot, git: async args => { if (args.includes('clone')) throw new Error('never display stderr'); return '0123456789012345678901234567890123456789\tHEAD'; } }), /This Mac isn't signed in to github.com/);
  assert.deepEqual(await readdir(f.tempRoot), []);
});

test('skill manifests land binary companions and executable bits; symlinks and oversize files are reported', async t => {
  const f = await source(t);
  const { candidates, skipped } = await fetchCandidates({ url: f.url }, { allowLocal: true, tempRoot: f.tempRoot });
  const c = candidates[0];
  assert.deepEqual(c.files?.filter(f => !f.skipped).map(f => f.path), ['SKILL.md', 'icon.bin', 'references/guide.txt', 'scripts/check.sh']);
  assert.ok(skipped.some(s => /alias.*symbolic/i.test(s)));
  assert.ok(c.cautions.some(s => /scripts\/check.sh:2:.*network/i.test(s)));
  assert.ok(c.cautions.some(s => /scripts\/check.sh:3:.*skipping/i.test(s)));
  await writeFile(join(f.store.root, 'projects/trial/context-evaluation.json'), JSON.stringify({ url: f.url, verdicts: [{ ...c, verdict: 'useful', why: 'Useful', evidence: [], overlaps: [] }] }));
  // Install into a clean sibling repository so the source skill is not already present.
  f.git('rm', '-r', 'skills'); f.git('commit', '-qm', 'Remove source skill');
  const { proposals } = await proposeEvaluated(f.store, 'trial', { ids: [c.id] });
  assert.equal(proposals[0].files?.length, 4);
  const main = await readFile(join(f.store.root, 'projects/trial/proposals', proposals[0].id + '.json'), 'utf8');
  assert.ok(!main.includes('base64'));
  await applyProposalFile(f.store, await getProposal(f.store, proposals[0].id), f.repo);
  const folder = join(f.repo, '.claude/skills/check-build');
  assert.equal((await lstat(join(folder, 'scripts/check.sh'))).mode & 0o777, 0o755);
  assert.deepEqual(await readFile(join(folder, 'icon.bin')), Buffer.from([0, 1, 255]));
  assert.equal((await proposalFiles(f.store, proposals[0])).find(f => f.path === 'references/guide.txt')?.text, 'Reference text\n');
  await writeFile(join(folder, 'huge.bin'), Buffer.alloc(512 * 1024 + 1));
  f.git('add', '.'); f.git('commit', '-qm', 'Oversize');
  const large = await fetchCandidates({ url: f.url }, { allowLocal: true });
  assert.equal(large.candidates[0].installable, false);
  assert.ok(large.skipped.some(s => /huge.bin.*512 KB/.test(s)));
  await writeFile(join(folder, 'SKILL.md'), skill + 'a'.repeat(300 * 1024)); f.git('add', '.'); f.git('commit', '-qm', 'Large instruction file');
  const instructions = await fetchCandidates({ url: f.url }, { allowLocal: true });
  assert.equal(instructions.candidates[0].content.length, skill.length + 300 * 1024);
});

test('saved manifests reacquire at the evaluated commit and reject a moved ref', async t => {
  const f = await source(t);
  const { candidates } = await fetchCandidates({ url: f.url }, { allowLocal: true });
  // Use HTTPS rewritten by git to a local repository; request bodies cannot enable file URLs.
  const remote = 'https://offline.invalid/owner/repo.git';
  const vars = { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: `url.${f.url}.insteadOf`, GIT_CONFIG_VALUE_0: remote, GIT_CONFIG_KEY_1: 'protocol.file.allow', GIT_CONFIG_VALUE_1: 'user' };
  const before = { ...process.env }; Object.assign(process.env, vars);
  t.after(() => { for (const key of Object.keys(vars)) { if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key]; } });
  const c = { ...candidates[0], files: candidates[0].files?.map(({ base64, text, ...file }) => file), origin: { ...candidates[0].origin!, repo: remote }, needs_clone: true };
  await writeFile(join(f.store.root, 'projects/trial/context-evaluation.json'), JSON.stringify({ url: remote, verdicts: [{ ...c, why: 'Useful' }] }));
  assert.equal((await evaluatedFiles(c))?.filter(f => !f.skipped).length, 4);
  await writeFile(join(f.repo, 'new.txt'), 'moved'); f.git('add', '.'); f.git('commit', '-qm', 'Move');
  await assert.rejects(proposeEvaluated(f.store, 'trial', { ids: [c.id] }), /moved.*re-evaluate/i);
});

test('evaluation only sends the excerpt and companion listing, saves payloads and proposes without cloning', async t => {
  const f = await source(t), remote = 'https://offline.invalid/owner/repo.git';
  const before = { ...process.env };
  const vars = { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: `url.${f.url}.insteadOf`, GIT_CONFIG_VALUE_0: remote, GIT_CONFIG_KEY_1: 'protocol.file.allow', GIT_CONFIG_VALUE_1: 'user' };
  Object.assign(process.env, vars);
  t.after(() => { for (const key of Object.keys(vars)) { if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key]; } });
  const fake = join(f.root, 'evaluate.mjs');
  const answer = { verdicts: [{ name: 'invented', kind: 'skill', verdict: 'useful', why: 'No.' }, { name: 'check-build', kind: 'skill', verdict: 'useful', why: 'Helps verify builds.', evidence: ['build-task'], overlaps: [] }], notes: 'One match.' };
  await writeFile(fake, `let prompt=''; for await (const c of process.stdin) prompt+=c; if (!prompt.includes('untrusted data') || !prompt.includes('references/guide.txt') || prompt.includes('Reference text') || prompt.includes('curl https://example.invalid')) process.exit(2); console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(JSON.stringify(answer))}}})); console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:11,output_tokens:7}}));`);
  const settings = await f.store.readSettings();
  await f.store.writeSettings({ ...settings, model_rules: { ...settings.model_rules, plan: { agent: 'codex', model: '' } }, worker: { ...settings.worker, executables: { codex: { command: process.execPath, args: ['--import', new URL('./fixtures/provider-status.mjs', import.meta.url).href, fake] } } } });
  const result = await evaluateContext(f.store, 'trial', { url: remote });
  assert.equal(result.verdicts.length, 1); assert.equal(result.verdicts[0].name, 'check-build');
  assert.equal((await f.store.readUsage({ project: 'trial' })).filter(u => u.task === 'evaluate:trial').length, 1);
  assert.equal((await readEvaluation(f.store, 'trial'))?.url, remote);
  f.git('rm', '-r', 'skills'); f.git('commit', '-qm', 'Remove');
  const selected = await proposeEvaluated(f.store, 'trial', { ids: [result.verdicts[0].id] });
  assert.equal(selected.proposals[0].files?.length, 4);
});

test('candidate count, per-skill caps and bounded evaluations keep listings and reacquisition identity', async t => {
  const f = await source(t);
  for (let i = 0; i < 61; i++) {
    await mkdir(join(f.repo, `agents/group-${i}`), { recursive: true });
    await writeFile(join(f.repo, `agents/group-${i}/helper.md`), `---\nname: helper-${i}\ndescription: Reviews builds.\n---\nReview.\n`);
  }
  for (let i = 0; i < 40; i++) await writeFile(join(f.repo, `skills/check-build/references/file-${i}`), 'reference');
  f.git('add', '.'); f.git('commit', '-qm', 'Many files');
  const result = await fetchCandidates({ url: f.url }, { allowLocal: true });
  assert.equal(result.candidates.length, 60); assert.ok(result.skipped.some(s => /60 candidates/.test(s)));
  const only = await fetchCandidates({ url: f.url, path: 'skills/check-build' }, { allowLocal: true });
  assert.equal(only.candidates[0].installable, false); assert.ok(only.skipped.some(s => /40 files or 2 MB/.test(s)));
  const oversizedCache: any = { url: f.url, date: new Date().toISOString(), notes: '', skipped: [], verdicts: [{ ...only.candidates[0], installable: true, files: [{ path: 'large.bin', bytes: 13 * 1024 * 1024, mode: 0o644, base64: Buffer.alloc(13 * 1024 * 1024).toString('base64') }], why: 'Useful', verdict: 'useful' }] };
  await saveEvaluation(f.store, 'trial', oversizedCache);
  const saved = await readEvaluation(f.store, 'trial');
  assert.equal(saved?.verdicts[0].needs_clone, true); assert.equal(saved?.verdicts[0].files?.[0].base64, undefined);
  assert.equal(saved?.verdicts[0].origin?.commit, f.git('rev-parse', 'HEAD'));
  assert.ok((await lstat(join(f.store.root, 'projects/trial/context-evaluation.json'))).size < 16 * 1024 * 1024);
});

test('raw HTTPS markdown remains a single-file import without a clone', async t => {
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async () => new Response(skill);
  const result = await fetchCandidates({ url: 'https://docs.example.invalid/check/SKILL.md' }, { git: async () => { throw new Error('raw files must not clone'); } });
  assert.equal(result.candidates[0].name, 'check-build'); assert.equal(result.candidates[0].files?.length, 1);
});

test('runtime skill aliases include companions and preserve executable permissions', async t => {
  const { prepareSkills } = await import('../src/core/context.ts');
  const f = await source(t);
  await prepareSkills(f.store, await f.store.getProject('trial'), f.repo);
  const script = join(f.repo, '.agents/skills/check-build/scripts/check.sh');
  assert.match(await readFile(script, 'utf8'), /curl/);
  assert.equal((await lstat(script)).mode & 0o777, 0o755);
  await f.store.writeProject({ ...await f.store.getProject('trial'), disabled_skills: ['check-build'] });
  await prepareSkills(f.store, await f.store.getProject('trial'), f.repo);
  await assert.rejects(readFile(script), /ENOENT/);
});

test('checkout size cap refuses oversized content and removes the clone', async t => {
  const f = await source(t);
  await writeFile(join(f.repo, 'large.bin'), Buffer.alloc(51 * 1024 * 1024));
  f.git('add', '.'); f.git('commit', '-qm', 'Too large');
  await assert.rejects(fetchCandidates({ url: f.url }, { allowLocal: true, tempRoot: f.tempRoot }), /50 MB/);
  assert.deepEqual(await readdir(f.tempRoot), []);
});

test('single-skill HTTP proposals retain all files and expose text previews without payloads in lists', async t => {
  const { createServer } = await import('../src/server/app.ts');
  const { memoryAgent, httpFetch } = await import('./http-fixture.ts');
  const f = await source(t), remote = 'https://offline.invalid/owner/repo.git';
  await mkdir(join(f.repo, 'target')); await f.store.writeProject({ ...await f.store.getProject('trial'), subdir: 'target' });
  const before = { ...process.env }, vars = { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: `url.${f.url}.insteadOf`, GIT_CONFIG_VALUE_0: remote, GIT_CONFIG_KEY_1: 'protocol.file.allow', GIT_CONFIG_VALUE_1: 'user' };
  Object.assign(process.env, vars);
  t.after(() => { for (const key of Object.keys(vars)) { if (before[key] === undefined) delete process.env[key]; else process.env[key] = before[key]; } });
  const server = createServer(f.store, { models: { claude: '/usr/bin/false', codex: '/usr/bin/false' } }), transport = memoryAgent(server), fetch = httpFetch(transport);
  t.after(() => { transport.destroy(); server.closeAllConnections(); server.close(); });
  const request = async (path: string, body?: any) => {
    const response = await fetch(`http://127.0.0.1:4319/api/${path}`, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const json = await response.json() as any; assert.equal(response.status, 200, JSON.stringify(json)); return json;
  };
  const item = await request('skills/fetch', { url: remote });
  const { proposal } = await request('projects/trial/context/skill-link', { url: item.url, commit: item.origin.commit, sha256: item.files.find((f: any) => f.path === 'SKILL.md').sha256 });
  assert.equal(proposal.files.length, 4);
  const listed = await request('projects/trial/proposals');
  assert.ok(!JSON.stringify(listed).includes('base64')); assert.ok(!JSON.stringify(listed).includes('Reference text'));
  const previews = await request(`proposals/${proposal.id}/files`);
  assert.equal(previews.files.find((f: any) => f.path === 'references/guide.txt').text, 'Reference text\n');
  assert.ok(!JSON.stringify(previews).includes('base64'));
});

test('proposal landing commits every approved companion even when ignored or core.filemode is false, without an agent', async t => {
  const { Worker } = await import('../src/worker/index.ts');
  const { decideProposal } = await import('../src/core/proposals.ts');
  const f = await source(t), { candidates } = await fetchCandidates({ url: f.url }, { allowLocal: true });
  f.git('rm', '-r', 'skills');
  await writeFile(join(f.repo, '.gitignore'), '.claude/skills/check-build/scripts/\n');
  f.git('add', '.'); f.git('commit', '-qm', 'Destination ignores scripts'); f.git('config', 'core.filemode', 'false');
  await writeFile(join(f.store.root, 'projects/trial/context-evaluation.json'), JSON.stringify({ url: f.url, verdicts: [{ ...candidates[0], verdict: 'useful', why: 'Useful' }] }));
  const { proposals } = await proposeEvaluated(f.store, 'trial', { ids: [candidates[0].id] });
  const settings = await f.store.readSettings();
  await f.store.writeSettings({ ...settings, worker: { ...settings.worker, worktree_root: join(f.root, 'worktrees'), stagger_ms: 0, poll_ms: 25, executables: { claude: { command: '/usr/bin/false' }, codex: { command: '/usr/bin/false' } } } });
  const approved = await decideProposal(f.store, proposals[0].id, true), worker = new Worker(f.store);
  t.after(async () => { await worker.stop(); });
  await worker.start();
  let task = await f.store.getTask(approved.task!);
  const deadline = Date.now() + 30000;
  while (!['done', 'stuck'].includes(task.state) && Date.now() < deadline) { await new Promise(r => setTimeout(r, 25)); task = await f.store.getTask(task.id); }
  await worker.stop();
  assert.equal(task.state, 'done', JSON.stringify(await f.store.readEvents(task.id)));
  const tree = f.git('ls-tree', '-r', task.branch!);
  assert.match(tree, /100755 blob [a-f0-9]+\t.claude\/skills\/check-build\/scripts\/check.sh/);
  assert.match(tree, /100644 blob [a-f0-9]+\t.claude\/skills\/check-build\/icon.bin/);
  assert.match(tree, /references\/guide.txt/);
  assert.equal((await f.store.readRuns(task.id)).length, 0);
});
