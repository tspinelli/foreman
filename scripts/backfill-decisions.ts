import { spawnSync } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { appendDecisions, decisionLine, formatDecision, listDecisions, ownerChange, reviewOnlyNote, routineChoiceLabel, type DecisionDraft } from '../src/core/decision-log.ts';
import { ForemanStore } from '../src/core/store.ts';
import { normalise } from '../src/core/stuck-reasons.ts';
import { ForemanError, type Project, type Task, type TaskEvent } from '../src/core/types.ts';

type TaskTitle = Pick<Task, 'id' | 'title'>;
type Withhold = (text: string) => boolean;
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';

function recordedChoices(ask: TaskEvent['data']['ask']): { label: string; effect: string }[] {
  if (ask?.kind !== 'decide' || typeof ask.key !== 'string') return [];
  try {
    const key: unknown = JSON.parse(ask.key);
    if (!Array.isArray(key) || key.length !== 3 || typeof key[0] !== 'string' || typeof key[1] !== 'string') return [];
    const choices: unknown = key[2];
    if (!Array.isArray(choices) || !choices.every(choice => typeof choice === 'string' && /^[^\n]+\n[^\n]*$/.test(choice))) return [];
    return choices.map(choice => {
      const [label, effect] = choice.split('\n');
      return { label, effect };
    });
  } catch { return []; }
}

function pastChoice(decided: TaskEvent, answered?: TaskEvent, trigger?: TaskEvent) {
  const note = text(decided.data.note);
  const choices = recordedChoices(answered?.data.ask);
  if (decided.data.review_approach || decided.text === 'Screenshots decision saved. The task is ready.' || reviewOnlyNote(note) ||
    decided.data.gate || answered?.data.gate || answered?.data.from === 'checking' || trigger?.data.gate ||
    choices.some(choice => routineChoiceLabel(choice.label))) return { kind: 'routine' } as const;

  // Worker moves to checking before verify.ts can ask. A nearby check or review
  // record still makes a running ask ambiguous, even without a recorded gate.
  if (!note || answered?.type !== 'decision-needed' || answered.data.from !== 'running' || answered.data.to !== 'decision' ||
    !choices.length || !trigger || trigger.data.round !== undefined || trigger.data.review_round !== undefined ||
    /^(?:check|gate|review|security|arbit|waiv|snapshot|screenshot|page-check|launch-check|test-scan|test-weakening)/.test(trigger.type)) {
    return { kind: 'ambiguous', note } as const;
  }
  const answer = normalise(note);
  const exact = choices.some(choice => choice.label === answer);
  const matched = choices.find(choice => answer === choice.label + ' — ' + choice.effect);
  const separator = matched && [...note.matchAll(/\s+—\s+/g)].find(({ index }) => normalise(note.slice(0, index)) === matched.label);
  const label = exact ? note : separator ? note.slice(0, separator.index) : undefined;
  return { kind: 'written', label, why: label ? text(decided.data.owner_note) : note } as const;
}

export function withheldWords(project: Pick<Project, 'id' | 'repo'>, tasks: TaskTitle[]): Withhold {
  if (project.id === 'foreman') return () => false;
  const words = /[\p{L}\p{M}\p{N}_]+/gu;
  const titles = new Set(tasks.flatMap(task => task.title.match(words) ?? []));
  const known = new Map<string, boolean>();
  return value => (value.match(words) ?? []).filter(word => /^\p{Lu}[\p{Lu}\p{Ll}]/u.test(word)).some(word => {
    if (titles.has(word)) return false;
    if (!known.has(word)) {
      const result = spawnSync('git', ['-C', project.repo, 'grep', '-q', '-w', '-F', '-e', word, 'HEAD'], { stdio: 'ignore', timeout: 5000 });
      known.set(word, result.status === 0);
    }
    return !known.get(word);
  });
}

export function backfillTask(task: TaskTitle, events: TaskEvent[], withhold: Withhold) {
  const entries: DecisionDraft[] = [], ambiguous: string[] = [];
  let answeredAt = -1, routine = 0, writtenChoice = false;
  const safeReason = (note: string) => withhold(note) ? '(withheld at backfill, see task)' : note;
  for (const [index, event] of events.entries()) {
    const { action, from, to, auto } = event.data;
    const previous = answeredAt;
    if (typeof to === 'string') answeredAt = index;
    if (auto) continue;
    const base = { date: event.t, task: task.id, title: task.title, rejected: '(not recorded)' };
    if (event.type === 'decided' && (action === 'choose' || action === undefined)) {
      const choice = pastChoice(event, events[previous], events[previous - 1]);
      if (choice.kind === 'routine') { routine++; continue; }
      if (choice.kind === 'ambiguous') {
        ambiguous.push(`Ambiguous, not written: ${task.id} ${new Date(event.t).toISOString().slice(0, 10)} ${decisionLine(safeReason(choice.note)) || '(not recorded)'}`);
        continue;
      }
      writtenChoice = true;
      const decided = !choice.label ? 'Answered in their own words.' : withhold(choice.label)
        ? 'Chose an option (withheld at backfill, see task).' : `Chose "${choice.label}".`;
      entries.push({ ...base, decided, why: safeReason(choice.why) });
      continue;
    }
    if (!to) continue;
    const legacy = event.type === 'plan-started' && from === 'plan-ready' ? 'change-plan'
      : event.type === 'queued' && from === 'ready' ? 'request-changes' : undefined;
    const change = ownerChange(action ?? legacy, text(event.data.note));
    if (change) entries.push({ ...base, decided: change.decided, why: safeReason(change.why) });
  }
  return { entries: /^ibird-00\d\d$/.test(task.id) && !writtenChoice ? [] : entries, ambiguous, routine };
}

async function main() {
  const { values, positionals } = parseArgs({
    options: { data: { type: 'string' }, write: { type: 'boolean' } }, allowPositionals: true,
  });
  if (!values.data) throw new Error('Use node scripts/backfill-decisions.ts --data <folder> [project ...] [--write]. Stop Foreman before running this command.');
  // Opening the store would initialize and migrate data even in dry-run mode.
  const store = new ForemanStore(await realpath(values.data));
  let ambiguous = 0, routine = 0;
  for (const id of new Set(positionals.length ? positionals : ['foreman', 'ibird-react', 'db-manager'])) {
    const project = await store.getProject(id).catch(error => {
      if (!(error instanceof ForemanError) || error.code !== 'NOT_FOUND') throw error;
      console.log(`${id}: project not found, skipped.`);
    });
    if (!project) continue;
    if ((await listDecisions(store, id)).length) { console.log(`${id}: already has decisions, skipped.`); continue; }
    const tasks = await store.listTaskSummaries(id, ({ id, title }) => ({ id, title }));
    const withhold = withheldWords(project, tasks);
    const entries: DecisionDraft[] = [];
    for (const task of tasks) {
      const result = backfillTask(task, await store.readEvents(task.id), withhold);
      entries.push(...result.entries);
      for (const line of result.ambiguous) console.log(line);
      ambiguous += result.ambiguous.length;
      routine += result.routine;
    }
    if (values.write) await appendDecisions(store, id, entries, true);
    console.log(`${id}: ${entries.length} ${values.write ? 'entries written' : 'entries to write'}.`);
    if (!values.write) {
      entries.sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
      const blocks = entries.map((entry, index) => formatDecision(entry, 'D' + (index + 1)));
      if (blocks.length) console.log(blocks.reverse().join('\n\n'));
    }
  }
  console.log(`${routine} routine choices were skipped.`);
  console.log(`${ambiguous} past choices were skipped because the record does not show whether a check raised them.`);
}

if (import.meta.main) await main().catch(error => { console.error(error.message); process.exitCode = 1; });
