import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fixture } from './context-fixture.ts';
import { HealthCheck } from '../src/server/health.ts';
import { looksSecret } from '../src/core/secrets.ts';
import { runAgent } from '../src/worker/runner.ts';
import { researchFiles } from '../src/worker/research-files.ts';

test('private configuration and tracked history are protected while source stays readable', async t => {
  const { repo, git, store } = await fixture(t);
  await writeFile(join(repo, 'secrets.local.yaml'), 'invented marker');
  git('add', 'secrets.local.yaml');
  git('commit', '-qm', 'scratch');
  git('rm', '-q', 'secrets.local.yaml');
  await writeFile(join(repo, 'secrets.test.ts'), 'public source');
  assert.equal(looksSecret('src/core/secrets.ts'), false);
  assert.equal(await researchFiles([repo], 'read_file', { path: 'secrets.test.ts' }), 'public source');
  await assert.rejects(researchFiles([repo], 'read_file', { path: '.git/HEAD' }));
  const project = { ...await store.getProject('trial'), share: ['.env'] };
  await writeFile(join(repo, '.gitignore'), '.env\n');
  await writeFile(join(repo, '.env'), 'invented marker');
  await store.writeProject(project);
  const health = new HealthCheck(store, { enabled: false, idle: async () => true });
  const check = async () => (await health.check('secrets')).items.find(row => row.project === project.id)!;
  assert.equal((await check()).status, 'pass');
  await store.writeProject({ ...project, share_agents: { '.env': true } });
  const exposed = await check();
  assert.equal(exposed.status, 'fail');
  assert.match(exposed.message, /\.env/);
  const stub = join(repo, 'cli.cjs');
  await writeFile(stub, `console.log(JSON.stringify({ type: process.argv.includes('-p') ? 'result' : 'item.completed',
    result: JSON.stringify(process.argv.slice(2)), item: { type: 'agent_message', text: JSON.stringify(process.argv.slice(2)) } }));`);
  for (const agent of ['claude', 'codex'] as const) {
    const result = await runAgent({ project, agent, model: '', readonly: false, cwd: repo, prompt: '',
      transcript: join(repo, 'transcript'), executable: { command: process.execPath, args: [stub] },
      signal: AbortSignal.timeout(5000), onEvent() {} });
    assert.equal(result.exit, 0);
    const args = JSON.parse(result.parser.final);
    if (agent === 'claude') {
      assert.ok(JSON.parse(args[args.indexOf('--settings') + 1]).sandbox.filesystem.denyRead.includes('/**/.git/objects/**'));
    } else {
      assert.ok(args.includes('default_permissions="foreman"'));
      const policy = args.find((arg: string) => arg.startsWith('permissions.foreman.filesystem='));
      assert.ok(policy.includes('"/**/.env*"="deny"'));
      assert.ok(policy.includes('"/**/.git/objects/**"="deny"'));
    }
  }
});
