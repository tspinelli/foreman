import { join } from 'node:path';
import type { Task } from '../core/types.ts';
import { git } from './git.ts';
import { assertions, blocks, declaration, type Finding } from './test-weakening.ts';

export const revertExcuse = 'Removed with the reverted change ';
type Run = (args: string[]) => Promise<string>;

async function revertBase(task: Task, run: Run, subdir: string, fork: string, head: string) {
  const planned = new Set((task.files ?? []).map(file => join(subdir, file)));
  const messages = await run(['log', '-z', '--format=%B', fork + '..' + head]);
  const reverted = new Set<string>();
  for (const [, sha] of messages.matchAll(/^This reverts commit ([0-9a-f]{7,64})\.?$/gm)) {
    const commit = await run(['rev-parse', '--verify', sha + '^{commit}']).catch(() => '');
    if (commit && await run(['merge-base', commit, fork]).catch(() => '') === commit) reverted.add(commit);
  }
  const candidates = reverted.size
    ? [...reverted].map(sha => ({ base: sha + '^', sha }))
    : (await run(['rev-list', '--first-parent', '-n20', fork + '^']).catch(() => ''))
      .split('\n').filter(Boolean).map(base => ({ base, sha: fork }));
  // The scan includes tracked working-tree changes as well as commits.
  const pending = (await run(['diff', '--no-renames', '--name-only', '-z', head, '--'])).split('\0').filter(Boolean);
  if (pending.some(file => !planned.has(file))) return;
  for (const candidate of candidates) {
    const paths = await run(['diff', '--no-renames', '--name-only', '-z', candidate.base, head, '--']).catch(() => undefined);
    if (paths !== undefined && paths.split('\0').filter(Boolean).every(file => planned.has(file))) return candidate;
  }
}

export async function attributeToRevert(task: Task, subdir: string, fork: string, findings: Finding[], readable: (file: string) => boolean, signal: AbortSignal) {
  if (!/\brevert\b/i.test(task.request + '\n' + task.plan)) return;
  const eligible = findings.filter(f => blocks(f) && ['Test removed', 'Fewer assertions', 'Weaker assertion'].includes(f.kind) && readable(f.file));
  if (!eligible.length) return;
  const run: Run = args => git(task.worktree!, args, signal);
  const head = await run(['rev-parse', 'HEAD']);
  const reverted = await revertBase(task, run, subdir, fork, head);
  if (!reverted) return;
  const { base, sha } = reverted;
  for (const file of new Set(eligible.map(f => f.file))) {
    const path = ':(literal)' + file;
    const exists = await run(['ls-tree', '-z', base, '--', path]);
    const source = exists ? await run(['show', '-z', base + ':' + file]) : '';
    const patch = await run(['diff', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '-U0', base, fork, '--', path]);
    const before = '\n' + source.split('\n').map(line => line.trim()).join('\n') + '\n';
    const added = patch.split(/^@@.*\n/m).slice(1).flatMap(hunk =>
      hunk.match(/(?:^\+[^\n]*(?:\n|$))+/gm)?.map(group =>
        '\n' + group.trimEnd().split('\n').map(line => line.slice(1).trim()).join('\n') + '\n') ?? []);
    for (const finding of eligible.filter(f => f.file === file)) {
      const removed = finding.removed ?? [];
      const lines = finding.kind === 'Weaker assertion' ? removed
        : [finding.line, ...removed.filter(line => declaration(line) || line.match(assertions))];
      if (lines.length && lines.every(line => !before.includes('\n' + line + '\n') && added.some(group => group.includes('\n' + line + '\n')))) {
        finding.excused = revertExcuse + sha.slice(0, 12) + '.';
      }
    }
  }
}
