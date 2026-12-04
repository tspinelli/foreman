import { Buffer } from 'node:buffer';
import type { Project, Task } from '../core/types.ts';
import { BudgetStop } from './task-budget.ts';

// Budget for the smallest reviewer context window, with space left for tool reads and the answer.
export const PROMPT_LIMIT_CHARS = 240_000;
export const RESERVE_CHARS = 20_000;

export class PromptTooLarge extends BudgetStop {}

export function planCheckFallback(error: unknown) {
  return error instanceof PromptTooLarge ? ' The plan check was too long to run. Using the original plan.'
    : ' Using the original plan. ' + (error instanceof Error ? error.message : 'The plan check failed.');
}

export function tooLargeReason(files: number, rounds: number) {
  return `This task has grown too large for one agent: ${files} files, ${rounds} fix rounds. Suggested action: Split this task into smaller tasks, then cancel this one.`;
}

export function fixRounds(task: Task) {
  return (task.gates ?? []).reduce((total, gate) => total + gate.rounds, 0);
}

function unquote(path: string) {
  // Git quotes unusual path bytes as octal escapes, including UTF-8 bytes.
  const escapes: Record<string, string> = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
  return path.replace(/(?:\\[0-7]{3})+|\\([abfnrtv"\\])/g, (encoded, code?: string) =>
    code ? escapes[code] ?? code : Buffer.from(encoded.slice(1).split('\\').map(byte => parseInt(byte, 8))).toString('utf8'));
}

function diffSections(diff: string) {
  return diff.split(/(?=^diff --git )/m).filter(Boolean).map(text => {
    const [header] = text.split('\n', 1);
    const quoted = header.match(/^diff --git "a\/(.+)" "b\/\1"$/);
    const plain = header.match(/^diff --git a\/(.+) b\/\1$/);
    const rename = !quoted && !plain ? text.match(/^(?:rename|copy) to (.+)$/m)?.[1] : undefined;
    const file = quoted ? unquote(quoted[1]) : plain?.[1] ?? (rename?.startsWith('"') ? unquote(rename.slice(1, -1)) : rename) ?? header;
    const hunk = text.search(/^@@ /m);
    const body = hunk === -1 ? '' : text.slice(hunk);
    return { text, file, added: [...body.matchAll(/^\+/gm)].length, removed: [...body.matchAll(/^-/gm)].length };
  });
}

function fitSections(diff: string, sections: ReturnType<typeof diffSections>, max: number, keep: ReadonlySet<string>) {
  if (diff.length <= max) return { text: diff, shortened: [] as string[] };
  const bySize = [...sections].sort((a, b) => a.text.length - b.text.length);
  let files = sections.length;
  let added = sections.reduce((sum, section) => sum + section.added, 0);
  let removed = sections.reduce((sum, section) => sum + section.removed, 0);
  const fold = () => `${files} more files changed, +${added} -${removed}, left out`;
  const maxDetail = max - fold().length - 1;
  let text = '';
  const included = new Set<(typeof sections)[number]>();
  const full = new Set<(typeof sections)[number]>();
  const append = (section: (typeof sections)[number], detail: string) => {
    text += detail;
    included.add(section);
    files--;
    added -= section.added;
    removed -= section.removed;
  };
  const cut = '(cut here; open the file in the task copy)\n';
  for (const section of [...bySize.filter(s => keep.has(s.file)), ...bySize.filter(s => !keep.has(s.file))]) {
    const room = maxDetail - text.length;
    if (section.text.length <= room) {
      append(section, section.text);
      full.add(section);
    } else if (keep.has(section.file) && room > cut.length) {
      const end = section.text.lastIndexOf('\n', room - cut.length - 1);
      if (end !== -1) append(section, section.text.slice(0, end + 1) + cut);
    }
  }
  for (const section of bySize) if (!included.has(section)) {
    const stat = `${section.file.replace(/[\r\n]/g, ' ')} +${section.added} -${section.removed}, full change left out\n`;
    if (text.length + stat.length <= maxDetail) append(section, stat);
  }
  if (files) {
    const names = sections.filter(section => !included.has(section)).slice(0, 3)
      .map(section => section.file.replace(/[\r\n]/g, ' '));
    const others = files - names.length;
    const plain = fold();
    const named = `${plain}: ${names.join(', ')}${others ? ` and ${others} others` : ''}\n`;
    if (text.length + named.length <= max) text += named;
    else if (text.length + plain.length + 1 <= max) text += plain + '\n';
  }
  return { text, shortened: sections.filter(section => !full.has(section)).map(section => section.file) };
}

export function fitDiff(diff: string, maxChars: number, keepFiles: Iterable<string>) {
  const sections = diffSections(diff);
  const { text, shortened } = fitSections(diff, sections, maxChars, new Set(keepFiles));
  return { text, summarised: shortened.length, total: sections.length };
}

export function fitPromptDiff(diff: string, fixedChars: number, keep: Iterable<string>) {
  return fitDiff(diff, Math.max(4_000, PROMPT_LIMIT_CHARS - RESERVE_CHARS - fixedChars), keep);
}

export function fitReviewPrompt({ fixed, whole, round, keep, rounds }: { fixed: number; whole: string; round: string; keep: Iterable<string>; rounds: number }) {
  const room = PROMPT_LIMIT_CHARS - RESERVE_CHARS - fixed;
  const wholeSections = diffSections(whole), roundSections = diffSections(round);
  const total = new Set([...wholeSections, ...roundSections].map(section => section.file)).size;
  if (room < 4_000) throw new PromptTooLarge(tooLargeReason(wholeSections.length, rounds));
  const keepFiles = new Set(keep);
  const wholeLimit = room - Math.min(round.length, Math.floor(room / 3));
  let fittedWhole = fitSections(whole, wholeSections, wholeLimit, keepFiles);
  const fittedRound = fitSections(round, roundSections, room - fittedWhole.text.length, keepFiles);
  if (room - fittedRound.text.length > wholeLimit && fittedWhole.shortened.length)
    fittedWhole = fitSections(whole, wholeSections, room - fittedRound.text.length, keepFiles);
  const summarised = new Set([...fittedWhole.shortened, ...fittedRound.shortened]).size;
  return { whole: fittedWhole.text, round: fittedRound.text, summarised, total };
}

export async function agentError(outcome: { parser: { error: string } }, task: Task, project: Project, signal: AbortSignal) {
  const message = outcome.parser.error;
  if (!/prompt is too long|prompt_too_long|context_length_exceeded|exceeds the context window/i.test(message))
    return new Error(message || 'The agent exited before finishing.');
  const { changedFilesFrom } = await import('./git.ts');
  const files = task.worktree && task.base ? await changedFilesFrom(task, task.base, project.subdir, signal).catch(() => []) : [];
  signal.throwIfAborted();
  return new PromptTooLarge(tooLargeReason(files.length, fixRounds(task)));
}
