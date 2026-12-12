import { join } from 'node:path';
import { atomicWrite, safePath, textFile, withLock } from './files.ts';
import type { ForemanStore } from './store.ts';
import { ForemanError, type Action, type Note, type Task, type TaskEvent } from './types.ts';

export type DecisionDraft = {
  date: string; task?: string; title?: string; decided: string; why?: string; rejected?: string; replaces?: string;
};
type Entry = Omit<DecisionDraft, 'title'> & { id: string; title: string; heading: string };
const filename = 'decisions.md';
const copiedFilename = 'decisions/log.md';
const logPath = (store: ForemanStore, project: string) => store.path('projects', project, filename);
const logLock = (store: ForemanStore, project: string) => join(store.root, 'projects', project, filename);
const actions = new Set(['choose', 'change-plan', 'request-changes', 'approve', 'approve-later']);

export function decisionLine(text: string): string {
  return text.replace(/\s+/g, ' ')
    .replace(/(?<![\p{L}\p{N}._%+!'’\x60-])[\p{L}\p{N}._%+!'’\x60-]+@[\p{L}\p{N}.-]+\.[\p{L}\p{N}]+/gu, '[blanked]')
    .replace(/(?<![\p{L}\p{N}-])(?:\+|\(\s*)?\d(?:[\s()./–-]*\d){6,}(?:\s*(?:ext\.?|x|#)\s*\d+)?(?![\p{L}\p{N}])/giu, '[blanked]')
    .trim().slice(0, 300);
}

const gateLabels = new Set([
  'fix only the p1s', 'accept and put the rest in a follow-up task', 'split this task', 'try again with a different approach',
  'fix the open findings once more', 'land it with the open findings as follow-ups', 'use attached screenshots', 'approve without screenshots',
]);
export function routineChoiceLabel(label: string): boolean {
  const lower = label.trim().toLowerCase();
  return gateLabels.has(lower) || /^waive this finding: w-|^waive these \d+ test-scan findings$/.test(lower);
}

export function reviewOnlyNote(note: string): boolean {
  return /^For the (?:adversarial|security) review only:/.test(note.trimStart());
}

export function parseDecisions(source: string): Entry[] {
  return source.split(/(?=^## D\d+ )/m).flatMap(block => {
    const [heading, ...lines] = block.trimEnd().split(/\r?\n/);
    const match = /^## (D\d+) (\d{4}-\d\d-\d\d)(?: ([a-z0-9-]+-\d+))?: (.+)$/.exec(heading);
    if (!match) return [];
    const field = (name: string) => lines.find(line => line.startsWith(name + ': '))?.slice(name.length + 2);
    const decided = field('Decided');
    if (!decided) return [];
    const [, id, date, task, title] = match;
    const replaces = field('Replaces')?.match(/^(?:\[)?(D\d+)\b/)?.[1];
    return [{ id, date, task, title, heading: heading.slice(3), decided, why: field('Why'), rejected: field('Rejected'), replaces }];
  });
}

function headingLink(heading: string) {
  return '#' + heading.toLowerCase().replace(/[^\p{L}\p{M}\p{N} _-]/gu, '').replaceAll(' ', '-');
}

export function formatDecision(draft: DecisionDraft, id: string, replaced?: Entry) {
  const decided = decisionLine(draft.decided);
  const title = decisionLine(draft.title || decided) || 'Decision';
  const date = new Date(draft.date).toISOString().slice(0, 10);
  return [
    `## ${id} ${date}${draft.task ? ' ' + draft.task : ''}: ${title}`,
    'Decided: ' + decided,
    'Why: ' + (decisionLine(draft.why ?? '') || '(not recorded)'),
    'Rejected: ' + (decisionLine(draft.rejected ?? '') || '(not recorded)'),
    ...(replaced ? [`Replaces: [${replaced.id}](${headingLink(replaced.heading)})`] : []),
  ].join('\n');
}

function readLog(store: ForemanStore, project: string) {
  return withLock(logLock(store, project), async () => {
    const path = await logPath(store, project);
    return { path, content: await textFile(path, '') };
  });
}

export async function listDecisions(store: ForemanStore, project: string) {
  return parseDecisions((await readLog(store, project)).content);
}

/** Prepend a batch in date order without touching the bytes of any saved entry. */
export function appendDecisions(store: ForemanStore, project: string, drafts: DecisionDraft[], onlyEmpty = false) {
  return withLock(logLock(store, project), async () => {
    const path = await logPath(store, project), previous = await textFile(path, '');
    const entries = parseDecisions(previous);
    if (!drafts.length || onlyEmpty && entries.length) return entries;
    let next = entries.reduce((max, entry) => Math.max(max, Number(entry.id.slice(1))), 0);
    const added = [...drafts].sort((a, b) => Date.parse(a.date) - Date.parse(b.date)).map(draft => {
      if (!decisionLine(draft.decided)) throw new ForemanError('Enter what was decided.');
      const replaced = entries.find(entry => entry.id === draft.replaces);
      if (draft.replaces && !replaced) throw new ForemanError('Choose a decision from this project to replace.');
      if (replaced && entries.some(entry => entry.replaces === replaced.id)) {
        throw new ForemanError('That decision has already been replaced. Choose the newer decision.', 409);
      }
      return formatDecision(draft, 'D' + ++next, replaced);
    }).reverse().join('\n\n');
    const content = added + '\n' + (previous ? '\n' + previous : '');
    await atomicWrite(path, content);
    return parseDecisions(content);
  });
}

export function ownerChange(action: unknown, note: string) {
  if (!note) return;
  if (action === 'change-plan') return { decided: 'Changed the plan', why: note, rejected: 'The plan as proposed' };
  if (action === 'request-changes') return { decided: 'Sent the work back', why: note, rejected: 'The work as delivered' };
}

type Before = Pick<Task, 'state' | 'decision' | 'screenshots_missing' | 'plan'>;
function liveDecision(event: TaskEvent, before?: Before) {
  const { action, note, from, to, auto } = event.data;
  if (!from || !to || auto) return;
  const answer = typeof note === 'string' ? note.trim() : '';
  if (action === 'choose' && answer && before) {
    const { gate, choices = [], headline, report } = before.decision ?? {};
    const choice = choices.find(c => answer === c.label || answer === c.label + ' — ' + c.effect);
    if (gate || before.screenshots_missing || routineChoiceLabel(choice?.label ?? answer.split(' — ')[0]) || reviewOnlyNote(answer)) return;
    return { decided: choice ? `Chose "${choice.label}".` : answer, why: (choice ? '' : answer) || headline || report,
      rejected: choices.filter(c => c !== choice).map(c => `"${c.label}"`).join('; ') };
  }
  if ((action === 'approve' || action === 'approve-later') && before) {
    const section = before.plan.split(/^##[ \t]+Rejected[ \t]*\r?$/m)[1]?.split(/^#{1,2}[ \t]+/m)[0];
    const rejected = [...(section ?? '').matchAll(/^[ \t]*[-*+][ \t]+(.+?)\s*$/gm)].map(match => match[1]).join('; ');
    if (rejected) return { decided: 'Approved the plan', why: answer, rejected };
  }
  return ownerChange(action, answer);
}

export function captureDecisions(store: ForemanStore) {
  const snapshots = new Map<string, Before>();
  const warn = (id: string, error: unknown) => store.changes.emit('warning', `Could not save the decision log for ${id}: ${String(error)}`);
  store.changes.on('before-transition', async (id: string, action: Action) => {
    if (!actions.has(action)) return;
    try {
      const { state, decision, screenshots_missing, plan } = await store.getTask(id);
      snapshots.set(id, { state, decision, screenshots_missing, plan });
    } catch (error) { warn(id, error); }
  });
  store.changes.on('transition', (task: Task, event: TaskEvent) => {
    const snapshot = snapshots.get(task.id);
    const before = snapshot?.state === event.data.from ? snapshot : undefined;
    if (before) snapshots.delete(task.id);
    void (async () => {
      const entry = liveDecision(event, before);
      if (entry) await appendDecisions(store, task.project, [{ ...entry, date: event.t, task: task.id, title: task.title }]);
    })().catch(error => warn(task.id, error));
  });
}

export async function decisionLogNote(store: ForemanStore, project: string, namedNotes?: Note[]) {
  if (namedNotes) return;
  const { content } = await readLog(store, project);
  if (content.trim()) return { file: copiedFilename, content, updated: '' };
}

export async function decisionsIndex(store: ForemanStore, project: string, worktree?: string) {
  // The worker builds the prompt before preparing the task's context copy.
  const { path: durable, content } = await readLog(store, project);
  const path = worktree ? await safePath(worktree, '.foreman', 'context', 'notes', copiedFilename) : durable;
  const entries = parseDecisions(content), replaced = new Set(entries.map(entry => entry.replaces));
  const lines: string[] = [];
  let length = 0;
  for (const { id, heading } of entries) {
    if (replaced.has(id)) continue;
    const line = '- ' + heading;
    if (lines.length === 20 || length + line.length > 1500) break;
    lines.push(line);
    length += line.length + 1;
  }
  return lines.length ? `\n\nDecisions index (owner decisions, newest first; read the full entry in ${path} when relevant):\n${lines.join('\n')}` : '';
}
