import { seriousFixFinding } from './review-finish-line.ts';
import type { Task, TaskEvent } from './types.ts';

export interface ReviewFinding {
  id: string; priority: 'P1' | 'P2' | 'P3'; text: string; file?: string; previous?: number; preexisting?: boolean;
  introduced_by_fix?: string;
  order_reason?: string; alternative?: boolean; feature_name?: string; suggestion_note?: string;
}
function finding(value: unknown): ReviewFinding {
  const item: Partial<ReviewFinding> = typeof value === 'string' ? { text: value } : value as Partial<ReviewFinding>;
  if (!item || typeof item.text !== 'string' || !item.text.trim()) throw new Error('A review finding needs a description.');
  const file = typeof item.file === 'string' ? item.file.trim().replace(/^\.\//, '') : undefined;
  const text = item.text.trim();
  const id = ((file ?? '') + ' ' + text).trim().toLowerCase().replace(/\s+/g, ' ');
  return { id, text, file, priority: item.priority === 'P1' || item.priority === 'P3' ? item.priority : 'P2',
    ...(typeof item.introduced_by_fix === 'string' && item.introduced_by_fix.trim() ? { introduced_by_fix: item.introduced_by_fix.trim() } : {}),
    ...(Number.isInteger(item.previous) ? { previous: item.previous } : {}), ...(item.preexisting === true ? { preexisting: true } : {}) };
}
export function normalizeReview(raw: { blocking?: unknown; notes?: unknown }) {
  if (!Array.isArray(raw?.blocking) || !Array.isArray(raw.notes)) throw new Error('The reviewer did not return the required review JSON.');
  const notes = raw.notes.map(value => {
    const note = finding(value);
    const metadata = value as Partial<ReviewFinding>;
    for (const key of ['order_reason', 'suggestion_note', 'feature_name'] as const) {
      const text = metadata[key];
      if (typeof text === 'string' && text.trim() && text.length <= (key === 'feature_name' ? 100 : 250)) note[key] = text;
    }
    if (metadata.alternative === true) note.alternative = true;
    return note;
  });
  return { blocking: raw.blocking.map(finding), notes };
}
export function parseFindings(detail: string) {
  const match = detail.match(/failed: (\d+) blocking findings?: ([\s\S]*)/);
  if (!match) return [];
  const parts = +match[1] === 1 ? [match[2]] : match[2].split(match[2].startsWith('[P') ? /; (?=\[P[123]\])/ : /; (?=[A-Z`])/);
  return parts.map(part => {
    const ref = part.match(/^\[(P[123])\] (.+?): (.+)$/s);
    return ref ? finding({ priority: ref[1], file: ref[2], text: ref[3] }) : finding(part);
  });
}
export function changedLines(diff: string) {
  const files = new Map<string, [number, number][]>();
  let ranges: [number, number][] | undefined;
  let deletedFile = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      ranges = undefined;
      deletedFile = false;
      const paths = line.match(/^diff --git a\/(.+) b\/(.+)$/);
      if (paths) {
        ranges = [];
        files.set(paths[1], ranges);
        files.set(paths[2], ranges);
      }
    }
    if (!ranges && line.startsWith('+++ b/')) { ranges = []; files.set(line.slice(6).replace(/\t$/, ''), ranges); }
    if (line === '+++ /dev/null') deletedFile = true;
    const hunk = line.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
    if (hunk && ranges) {
      // A deleted file has only old line numbers for findings to reference.
      const start = Number(deletedFile ? hunk[1] : hunk[3]);
      const count = Number((deletedFile ? hunk[2] : hunk[4]) ?? 1);
      ranges.push([start, start + Math.max(1, count) - 1]);
    }
  }
  return files;
}
export function classify(items: ReviewFinding[], previous: ReviewFinding[], changed: ReturnType<typeof changedLines>, firstRound: boolean, waived: string[] = [], blockOnly?: string, worktreeRoots: string[] = [], fixReview = false) {
  const blocking: ReviewFinding[] = [], notes: ReviewFinding[] = [];
  for (const raw of items) {
    const item = { ...raw };
    if (!previous[(item.previous ?? 0) - 1]) delete item.previous;
    const prior = previous[(item.previous ?? 0) - 1] ?? previous.find(p => p.id === item.id || p.file === item.file && p.text === item.text);
    if (prior) item.id = prior.id;
    const location = item.file ?? '';
    const root = worktreeRoots.find(path => location.startsWith(path + '/'));
    const reference = root ? location.slice(root.length + 1) : location.replace(/^(?:\.\/)+/, '');
    const ref = reference.match(/^([^\s:,]+)(?::(\d+)(?:[-–](\d+))?)?$/);
    const file = ref?.[1] ?? '';
    const exact = changed.get(file);
    const prefixed = !root && /^[ab]\//.test(file) ? changed.get(file.slice(2)) : undefined;
    // A missing or ambiguous match cannot establish that the line is outside the changes.
    const ranges = exact && prefixed ? undefined : exact ?? prefixed;
    const changedLine = !!ref?.[2] && !!ranges?.some(([start, end]) => start <= Number(ref[3] ?? ref[2]) && end >= Number(ref[2]));
    (item.priority !== 'P3' && !item.preexisting && !waived.includes(item.id) && (!blockOnly || item.priority === blockOnly) &&
      (firstRound || prior || (fixReview ? seriousFixFinding(item, changedLine) : !ref?.[2] || !ranges || changedLine || item.priority === 'P1')) ? blocking : notes).push(item);
  }
  return { blocking, notes };
}
export const missingTestVerdict = (text: string) => /^The reviewer must agree with [US]\d+:/.test(text);
export function reviewRounds(events: TaskEvent[], gate: string) {
  let previous: ReviewFinding[] = [];
  return events.filter(e => e.type === 'gate-finished' && e.data.gate === gate && !e.data.reused).map((event, index) => {
    const findings = (Array.isArray(event.data.findings) ? event.data.findings as ReviewFinding[] : parseFindings(event.text))
      .filter(f => !missingTestVerdict(f.text));
    const notes = Array.isArray(event.data.notes) ? event.data.notes as ReviewFinding[] : [];
    const fixedFindings = previous.filter(p => !findings.some(f => p.id === f.id));
    const repeatedIds = findings.filter(f => previous.some(p => p.id === f.id)).map(f => f.id);
    previous = findings;
    return { round: index + 1, at: event.t, model: String(event.data.model || 'Model unrecorded'), findings, notes, fixedFindings, repeatedIds, fixed: fixedFindings.length, repeated: repeatedIds.length, new: findings.length - repeatedIds.length };
  });
}
export type Round = ReturnType<typeof reviewRounds>[number];
export function stalled(rounds: Round[]) {
  const previous = rounds.at(-2), latest = rounds.at(-1);
  return !!previous?.findings.length && latest!.repeated === previous.findings.length;
}
export function repeatedThrice(rounds: Round[]) {
  if (rounds.length < 3) return false;
  const before = rounds.at(-4), previous = rounds.at(-2)!, latest = rounds.at(-1)!;
  return latest.repeatedIds.some(id => previous.repeatedIds.includes(id) && !before?.findings.some(f => f.id === id));
}
export function suggestSplit(round?: Round) {
  return !!round && round.findings.length >= 5 && new Set(round.findings.map(f => f.file?.split(':')[0]).filter(Boolean)).size >= 3;
}
export function formatFindings(items: ReviewFinding[]) {
  return items.map(f => '[' + f.priority + '] ' + (f.file ? f.file + ' — ' : '') + f.text + (f.introduced_by_fix ? ' Why it appeared after the fix: ' + f.introduced_by_fix : '')).join('\n');
}
const reviewChoices: NonNullable<Task['decision']>['choices'] = [
  { label: 'Fix only the P1s', effect: 'Keep P1 review defects blocking. Test-scan findings still need to be fixed or waived.', block_only: 'P1' },
  { label: 'Accept and put the rest in a follow-up task', effect: 'Save the remaining findings in the backlog and land this work.' },
  { label: 'Split this task', effect: 'Keep the ticked findings here and move the others to a dependent backlog task.' },
  { label: 'Try again with a different approach', effect: 'Send the remaining findings back to the coder.' },
];
export function reviewDecisionChoices(round: Pick<Round, 'findings'>): NonNullable<Task['decision']>['choices'] {
  const waivers = round.findings.flatMap(finding => {
    const scan = /^W-[0-9a-f]{6} [^:]+/.exec(finding.text);
    if (!scan) return [];
    const sharedKey = round.findings.some(other => other.id !== finding.id && other.text.startsWith(scan[0] + ':'));
    return [{
      label: 'Waive this finding: ' + scan[0],
      effect: 'The test change stays as it is and no longer blocks this task. No follow-up task is filed.' +
        (scan[0].endsWith(' Fewer assertions') ? ' ' + finding.text : sharedKey ? ' Applies to ' + finding.text.slice(scan[0].length + 2) : ''),
      waive: [finding.id],
    }];
  });
  const canNarrow = round.findings.some(f => f.priority !== 'P1' && !/^W-[0-9a-f]{6} /.test(f.text));
  const standard = reviewChoices.filter(choice => !choice.block_only || canNarrow);
  if (waivers.length + standard.length > 6) return [{
    label: 'Waive these ' + waivers.length + ' test-scan findings',
    effect: 'Allow these test changes: ' + waivers.map(choice => choice.label.endsWith(' Fewer assertions')
      ? round.findings.find(f => f.id === choice.waive[0])!.text : choice.label.match(/W-[0-9a-f]{6}/)![0]).join(', ') + '.',
    waive: waivers.flatMap(choice => choice.waive),
  }, ...standard];
  return [...waivers, ...standard];
}
