import type { Task, Usage } from '../core/types.ts';
import type { ForemanStore } from '../core/store.ts';

const before = (a: Usage, b: Usage) => a.started < b.started || a.started === b.started && a.run < b.run;

export async function contextUsage(store: ForemanStore, tasks: Task[], usage: Usage[], from: number, to: number, project?: string) {
  const first = new Map<string, Usage>();
  for (const run of usage) {
    if (run.step !== 'code' && !(run.step === 'chat' && run.chat_step === 'code' && run.budget_epoch)) continue;
    const prior = first.get(run.task);
    if (!prior || before(run, prior) || run.run === prior.run && run.started === prior.started && run.ended) first.set(run.task, run);
  }

  const projects = (await store.listProjects()).filter(p => !project || p.id === project);
  return projects.map(p => {
    const own = tasks.filter(task => task.project === p.id && task.kind !== 'research');
    const notes = { offered: 0, opened: 0 };
    for (const task of own) {
      const run = first.get(task.id);
      if (!run?.ended || Date.parse(run.started) < from || Date.parse(run.started) > to) continue;
      // Older receipts may have one character count for both indexes.
      const legacyMap = (run as Usage & { map_index?: boolean }).map_index;
      const bytes = run.context_bytes?.notes_index;
      const offered = bytes !== undefined ? bytes > 0 : legacyMap === false && (run.notes_index_chars ?? 0) > 0;
      notes.offered += Number(offered);
      notes.opened += Number(!!run.notes_opened?.some(note => !note.startsWith('map/')));
    }
    return { project: p.id, notes };
  });
}
