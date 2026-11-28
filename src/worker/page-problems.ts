import type { Task } from '../core/types.ts';

export const PROBLEM_KINDS = ['exception', 'console', 'log', 'request', 'heading'] as const;
export type PageProblem = { kind: typeof PROBLEM_KINDS[number]; text: string };
type PageCheck = NonNullable<Task['page_check']>;

export function normalise(text: string) {
  return text.replace(/https?:\/\/(?:127\.0\.0\.1|localhost):\d+\b/g, '')
    .replace(/:\d+:\d+\b/g, '').replace(/\?[^\s)]*/g, '').replace(/\d+/g, '');
}

export function compareProblems(check: PageCheck) {
  const problems = check.problems ?? [];
  const key = (p: PageProblem & { page: string }) => JSON.stringify([p.page, p.kind, normalise(p.text)]);
  const before = new Set(problems.filter(p => p.side === 'before').map(key));
  const seen = new Set<string>();
  for (const p of problems) {
    if (p.side !== 'after') continue;
    const match = key(p);
    if (seen.has(match)) continue;
    seen.add(match);
    const path = check.screenshots.find(s => s.side === 'after' && s.page === p.page)?.path ?? p.page;
    const item = path + ': ' + p.text;
    if (before.has(match)) check.notes.push('Already on the base copy: ' + item + '. Suggested follow-up: fix it in its own task.');
    else if (!check.would_block.includes(item)) check.would_block.push(item);
  }
}
