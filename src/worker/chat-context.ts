import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { runInNewContext } from 'node:vm';
import type { ForemanStore, Project, Task } from '../core/index.ts';
import { buildDetails } from '../server/builds.ts';
import { repairNames } from './build-errors.ts';

export async function taskButtons(store: ForemanStore, task: Task, project: Project) {
  const ui = await readFile(new URL('../ui/app.js', import.meta.url), 'utf8');
  const start = ui.indexOf('function actionsFor(');
  const end = ui.indexOf('// Try it:', start);
  if (start < 0 || end < 0) throw new Error('Could not read the current task actions.');
  const actions: { key: string; label: string }[] = runInNewContext(ui.slice(start, end) + '\nactionsFor(task)', { task, buildBox: () => ({}) });
  const buttons = actions.map(({ key, label }) => ({ label, ownerOnly: ['accept', 'accept-anyway', 'approve', 'approve-later', 'use-resolution'].includes(key) || key === 'retry' && label === 'Push again' }));
  if (!['stuck', 'ready'].includes(task.state)) return buttons;
  if (task.worktree && !task.trying?.running) {
    const details = await buildDetails(store, task.id).catch(() => undefined);
    if (details && !details.legacy && !['none', 'check'].includes(details.source)) {
      for (const fix of new Set(details.diagnoses?.flatMap(d => d.fixes))) {
        if (fix !== 'accept-lock' || /Podfile\.lock does not match its dependencies/.test(task.preparation?.error ?? '')) buttons.push({ label: repairNames[fix], ownerOnly: false });
      }
    }
  }
  if (!task.kind) {
    const targets = project.try ?? [];
    const labels = task.trying?.running ? ['Stop', ...(task.trying.mode === 'fast' ? ['Do a full build instead'] : [])] :
      targets.flatMap(target => ['Try on ' + target.name, targets.length > 1 ? 'Full build on ' + target.name : 'Full build']);
    buttons.push(...labels.map(label => ({ label, ownerOnly: false })));
  }
  return buttons;
}

export async function chatSources(store: ForemanStore, project: Project, task?: Task) {
  const projectDir = join(store.root, 'projects', project.id);
  const paths = ['project.md', 'map.json', 'notes/'].map(file => join(projectDir, file));
  if (task) {
    const dir = dirname(await store.taskFile(task.id));
    paths.push(...['task.md', 'events.jsonl', 'chat.jsonl', 'preparation.log', 'try.log', 'landing.log', 'runs/'].map(file => join(dir, file)));
  }
  return 'Sources (read relevant files that exist):\n' + paths.join('\n');
}
