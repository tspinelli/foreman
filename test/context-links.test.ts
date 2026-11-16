import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture, skill } from './context-fixture.ts';
import { createServer } from '../src/server/app.ts';
import { memoryAgent, httpFetch } from './http-fixture.ts';

test('GitHub discovers skills and agents, reports size/count skips and rejects other hosts', async t => {
  const { fetchCandidates } = await import('../src/server/skill-link.ts');
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  const files: Record<string, string> = { 'skills/check-build/SKILL.md': skill, 'agents/helper.md': '---\nname: helper\ndescription: Reviews builds.\n---\nRun scripts/check.sh\n' };
  const tree = Object.keys(files).map(path => ({ path, type: 'blob', mode: '100644', size: files[path].length }));
  tree.push({ path: 'agents/huge.md', type: 'blob', mode: '100644', size: 200 * 1024 + 1 });
  for (let i = 0; i < 65; i++) { const path = `skills/skill-${i}/SKILL.md`; files[path] = skill.replaceAll('check-build', `skill-${i}`); tree.push({ path, type: 'blob', mode: '100644', size: files[path].length }); }
  globalThis.fetch = async (input: any) => {
    const url = String(input);
    if (url === 'https://api.github.com/repos/test/repo') return Response.json({ default_branch: 'main' });
    if (url.includes('/git/trees/')) return Response.json({ tree });
    const path = url.split('/main/')[1];
    return new Response(files[path] ?? '', { status: files[path] ? 200 : 404 });
  };
  const result = await fetchCandidates({ url: 'https://github.com/test/repo' });
  assert.equal(result.candidates.length, 60);
  assert.ok(result.candidates.some(c => c.kind === 'agent' && c.name === 'helper'));
  assert.ok(result.candidates.some(c => c.kind === 'skill' && c.name === 'check-build'));
  assert.ok(result.skipped.some(s => /huge.*200 KB/.test(s)));
  assert.ok(result.skipped.some(s => /60 candidates/.test(s)));
  const folder = await fetchCandidates({ url: 'https://github.com/test/repo/tree/main/skills/check-build' });
  assert.deepEqual(folder.candidates.map(c => c.name), ['check-build']);
  const agent = await fetchCandidates({ url: 'https://github.com/test/repo/blob/main/agents/helper.md' });
  assert.equal(agent.candidates[0].kind, 'agent');
  await assert.rejects(fetchCandidates({ url: 'https://example.com/test/repo' }), /github.com/);
  let requests = 0;
  globalThis.fetch = async () => { requests++; return requests === 1 ? Response.json({ tree: Array.from({ length: 70 }, (_, i) => ({ path: `agents/invalid-${i}.md`, type: 'blob', size: 20 })) }) : new Response('No front matter.'); };
  const invalid = await fetchCandidates({ url: 'https://github.com/test/repo/tree/main/agents' });
  assert.ok(requests <= 61); assert.ok(invalid.skipped.some(s => /60 candidates/.test(s)));
});

test('evaluation validates verdicts, adds independent cautions, records one run and caches proposals', async t => {
  const { proposeEvaluated, readEvaluation } = await import('../src/server/context-evaluation.ts');
  const f = await fixture(t), original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  const content = skill + '\nRun scripts/check.sh before starting.\n';
  await mkdir(join(f.store.root, 'skills/check-build'), { recursive: true });
  await writeFile(join(f.store.root, 'skills/check-build/SKILL.md'), skill);
  globalThis.fetch = async (input: any) => String(input).includes('/git/trees/') ? Response.json({ tree: [{ path: 'skills/check-build/SKILL.md', type: 'blob', mode: '100644', size: content.length }] }) : new Response(content);
  const fake = join(f.root, 'evaluate.mjs');
  const answer = { verdicts: [{ name: 'invented', kind: 'skill', verdict: 'useful', why: 'No.' }, { name: 'check-build', kind: 'skill', verdict: 'useful', why: 'Helps verify builds.', evidence: ['build-task'], overlaps: [], cautions: [] }], notes: 'One match.' };
  await writeFile(fake, `let prompt=''; for await (const c of process.stdin) prompt+=c; if (!prompt.includes('untrusted data') || !prompt.includes('Recent build request')) process.exit(2); console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(JSON.stringify(answer))}}})); console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:11,output_tokens:7}}));`);
  const settings = await f.store.readSettings();
  await f.store.writeSettings({ ...settings, model_rules: { ...settings.model_rules, plan: { agent: 'codex', model: '' } }, worker: { ...settings.worker, executables: { codex: { command: process.execPath, args: [fake] } } } });
  await f.store.createTask('trial', { title: 'Build', request: 'Recent build request' });
  const server = createServer(f.store, { models: { claude: '/usr/bin/false', codex: '/usr/bin/false' } }), transport = memoryAgent(server), fetch = httpFetch(transport);
  t.after(() => { transport.destroy(); server.closeAllConnections(); server.close(); });
  const json = async (path: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:4319/api/projects/trial/context/${path}`, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    assert.equal(response.status, 200); return await response.json() as any;
  };
  const result = await json('evaluate', { url: 'https://github.com/test/repo/tree/main/skills' });
  assert.equal(result.verdicts.length, 1); assert.equal(result.verdicts[0].name, 'check-build');
  assert.ok(result.verdicts[0].cautions.some(c => /script|shell/i.test(c)));
  assert.equal((await f.store.readUsage({ project: 'trial' })).filter(u => u.task === 'evaluate:trial').length, 1);
  assert.equal((await readEvaluation(f.store, 'trial'))?.url, result.url);
  assert.equal((await json('evaluate')).evaluation.date, result.date);
  const cached = await readFile(join(f.store.root, 'projects/trial/context-evaluation.json'), 'utf8');
  assert.ok(cached.includes('check-build'));
  const selected = await json('propose', { ids: [result.verdicts[0].id] });
  assert.equal(selected.proposals.length, 1); assert.equal(selected.proposals[0].kind, 'skill-new');
  await assert.rejects(proposeEvaluated(f.store, 'trial', { ids: ['invented'] }), /evaluation/);
});
