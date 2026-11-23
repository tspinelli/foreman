import './process-fixture.ts';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { ForemanStore } from '../src/core/index.ts';

export const skill = '---\nname: check-build\ndescription: Checks builds when changing code. Keywords build, verify.\n---\n## Goal\nCheck the build.\n## Steps\nUse the default project check.\n## Gotchas\nChoose the correct target.\n## Verify\nThe check passes.\n';
export async function fixture(t: any) {
  const root = await mkdtemp(join(tmpdir(), 'foreman-context-')), repo = join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@example.invalid');
  await writeFile(join(repo, 'base.txt'), 'base\n'); git('add', '.'); git('commit', '-qm', 'Base');
  const store = await ForemanStore.open(join(root, 'data'), { watch: false });
  await store.writeProject({ id: 'trial', name: 'Trial', fast_lane: { off: true }, repo, subdir: '', base: 'main', setup: '', checks: [], agent: 'codex', rules: 'Fallback rule.' });
  await store.writeSettings({ ...await store.readSettings(), projects: ['trial'] });
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  return { root, repo, git, store };
}

