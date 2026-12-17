import { isSelfRepo, postNotice } from '../core/task-notices.ts';
import { readFile, realpath, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { atomicWrite, json, safePath, textFile, withLock } from '../core/files.ts';
import type { ForemanStore } from '../core/store.ts';
import type { Project, Task } from '../core/types.ts';
import { baseHead, git } from './git.ts';
import { byteCeilings } from './size-headroom.ts';

const ceilingFile = 'test/file-size.test.ts';
const taskIntro = 'File size when this tidy was filed: ';
const codeFolder = fileURLToPath(new URL('../../', import.meta.url));
const isOpen = (task: Pick<Task, 'state'>) => task.state !== 'done' && task.state !== 'cancelled';
const recordPath = (store: ForemanStore, project: string) => store.path('projects', project, 'size-tidy.json');

type TidyRecord = {
  starting_size: number;
  open?: { task: string; bytes_at_filing: number };
  last_tidied?: string;
  bytes_removed?: number;
};
const readRecords = async (path: string) => json<Record<string, TidyRecord>>(await textFile(path, '{}'), 'file tidy');

export async function proposeSizeTidies(store: ForemanStore, project: Project) {
  const path = await recordPath(store, project.id);
  await withLock(path, async () => {
    const signal = AbortSignal.timeout(20_000);
    const base = await baseHead(project.repo, signal, project.base);
    const run = (args: string[]) => git(project.repo, args, signal);
    const blobSize = async (commit: string, file: string) => Number(await run(['cat-file', '-s', `${commit}:${file}`]));
    const ceilings = byteCeilings(await run(['show', `${base}:${ceilingFile}`]));
    const sizes = await Promise.all(ceilings.map(async ({ file }) => ({ file, size: await blobSize(base, file) })));
    const records = await readRecords(path);
    const before = JSON.stringify(records);
    const tasks = await store.listTaskSummaries(project.id, ({ id, title, request, state, files, landed_commit, updated }) =>
      ({ id, title, request, state, files, landed_commit, updated }));
    const openTasks = tasks.filter(isOpen);
    const busy = new Set(openTasks.flatMap(task => task.files ?? []));

    for (const { file, size } of sizes) {
      const record = records[file] ??= { starting_size: size };
      const open = record.open;
      if (open) {
        const task = tasks.find(task => task.id === open.task);
        if (task && isOpen(task)) continue;
        if (task?.state === 'done' && task.landed_commit) {
          const landedSize = await blobSize(task.landed_commit, file);
          const landed = (await store.readEvents(task.id)).findLast(event => event.data.action === 'landed');
          record.starting_size = landedSize;
          record.last_tidied = landed?.t ?? task.updated;
          record.bytes_removed = Math.max(0, open.bytes_at_filing - landedSize);
        } else {
          record.starting_size = size;
        }
        delete record.open;
        continue;
      }

      const title = `Tidy ${file}`;
      // Recover the task if it was saved before the tidy record could be written.
      const existing = openTasks.find(task => task.title === title && task.request.startsWith(taskIntro));
      if (existing) {
        const filedSize = Number.parseInt(existing.request.slice(taskIntro.length), 10);
        record.open = { task: existing.id, bytes_at_filing: Number.isFinite(filedSize) ? filedSize : size };
        continue;
      }
      if (busy.has(file) || size <= record.starting_size || size * 100 < record.starting_size * 105) continue;
      const request = [
        `${taskIntro}${size} bytes. Keep this maintenance task small and preserve behaviour and appearance.`,
        `In ${file}, remove rules or code only when a search of src, test and scripts shows nothing uses them. Merge duplicates.`,
        `Set the ceiling in ${ceilingFile} to the new file size plus 1,000 bytes. Say how many bytes the tidy removed in the result.`,
        ...(file === 'src/ui/styles.css' ? ['The page layout gate checks that the stylesheet changes preserve the layout.'] : []),
      ].join('\n\n');
      if (await isSelfRepo(project.repo)) {
        await postNotice(store, project.id, { title, request, backlog: true }, title + record.starting_size);
        continue;
      }
      const task = await store.createTask(project.id, { title, request, backlog: true });
      record.open = { task: task.id, bytes_at_filing: size };
    }

    if (JSON.stringify(records) !== before) await atomicWrite(path, JSON.stringify(records, null, 2));
  });
}

export async function sizeReport(store: ForemanStore, folder = codeFolder) {
  const root = await realpath(folder).catch(() => folder);
  const source = await safePath(root, ceilingFile).then(path => readFile(path, 'utf8')).catch(() => '');
  const ceilings = byteCeilings(source);
  if (!ceilings.length) return [];
  const projects = await store.listProjects();
  const roots = await Promise.all(projects.map(project => realpath(project.repo).catch(() => undefined)));
  const project = projects[roots.indexOf(root)];
  const records: Record<string, TidyRecord> = project ? await recordPath(store, project.id).then(readRecords).catch(() => ({})) : {};
  const rows = await Promise.all(ceilings.map(async ({ file, ceiling }) => {
    const info = await safePath(root, file).then(path => stat(path)).catch(() => undefined);
    if (!info?.isFile()) return undefined;
    const record = records[file];
    const taskId = record?.open?.task;
    const open = taskId && await store.getTaskSummary(taskId, isOpen).catch(() => false);
    return { file, size: info.size, ceiling, last_tidied: record?.last_tidied, bytes_removed: record?.bytes_removed,
      tidy_task: open ? taskId : undefined };
  }));
  return rows.filter(row => row !== undefined);
}
