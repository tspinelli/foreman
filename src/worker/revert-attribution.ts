import { join } from 'node:path';
import type { Task } from '../core/types.ts';
import { git } from './git.ts';
import { blocks, type Finding } from './test-weakening.ts';

export const revertExcuse = 'Removed with the reverted change ';
type Run = (args: string[]) => Promise<string>;

function hunks(patch: string) {
  return [...patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@[^\n]*\n((?:^[+\\-][^\n]*\n)*)/gm)]
    .map(([, old, removed = '1', next, added = '1', body]) => ({
      old: Number(old), removed: Number(removed), next: Number(next), added: Number(added), body,
    }));
}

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
    const diff = ['diff', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '-U0'];
    const expected = hunks(await run([...diff, fork, base, '--', path]));
    const inverse = sha === fork ? expected : hunks(await run([...diff, sha, base, '--', path]));
    const parentEdits = hunks(await run([...diff, '--minimal', base, '--', path]));
    const removedText = (hunk: (typeof expected)[number]) => hunk.body.match(/^-[^\n]*/gm) ?? [];
    const inverseRemovals = new Set(inverse.flatMap(removedText));
    const revertedLines = new Set<number>();
    for (const hunk of expected) {
      // Restored lines use parent coordinates, even when added tests shift their positions.
      if (hunk.added && parentEdits.some(edit => edit.removed &&
          edit.old < hunk.next + hunk.added && hunk.next < edit.old + edit.removed)) continue;
      removedText(hunk).forEach((line, offset) => {
        if (inverseRemovals.has(line)) revertedLines.add(hunk.old + offset);
      });
    }
    for (const finding of eligible.filter(f => f.file === file)) {
      const removed = finding.removedLines ?? [];
      if (removed.length && removed.every(line => revertedLines.has(line))) {
        finding.excused = revertExcuse + sha.slice(0, 12) + '.';
      }
    }
  }
}
