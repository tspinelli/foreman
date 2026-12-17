import { preflight } from './environment.ts';
import { randomUUID } from 'node:crypto';
import { isAbsolute, relative } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { ForemanStore } from '../core/store.ts';
import type { TestRun } from './related-tests.ts';
import { jobScope } from './job-needs.ts';
export { checkJob } from './job-needs.ts';
import { runProcess } from './runner.ts';

export async function stageCommand(
  store: ForemanStore, task: string | undefined, script: string, options: NonNullable<Parameters<typeof runProcess>[2]>,
  origin: string, tests?: TestRun,
) {
  if (!task) return runProcess('/bin/sh', ['-c', script], options);
  const command = randomUUID(), total = tests && !tests.runnerSelected ? tests.files.length || undefined : undefined;
  const paths = new Set(tests?.files.map(file => relative(tests.folder ?? '.', file)));
  const seen = new Set<string>();
  let started = false;
  let nextProgressAt = -Infinity;
  let writes = Promise.resolve();
  const record = (type: string, text: string, data = {}) => {
    const event = { t: new Date().toISOString(), type, text, data: { command, origin, ...data } };
    writes = writes.then(() => store.appendEvent(task, event)).catch(error => { store.changes.emit('warning', String(error)); });
    return writes;
  };
  const observe = (output?: (chunk: string) => void) => {
    let pending = '';
    return (chunk: string) => {
      output?.(chunk);
      if (!started || !total) return;
      const lines = (pending + chunk).split('\n');
      pending = lines.pop()!.slice(-4096);
      const before = seen.size;
      for (const raw of lines) {
        const line = stripVTControlCharacters(raw).trim();
        const file = /^(?:(?:not )?ok \d+ - |(?:PASS|FAIL|[✓✔❯×])\s+)(.+)$/.exec(line)?.[1]?.replace(/ \(.*\)$/, '');
        const path = file && (isAbsolute(file) ? relative(options.cwd, file) : file.replace(/^\.\//, ''));
        if (path && paths.has(path)) seen.add(path);
      }
      const now = performance.now();
      if (seen.size !== before && now >= nextProgressAt) {
        nextProgressAt = now + 20_000;
        void record('stage-test-progress', 'Test files finished.', { completed: seen.size });
      }
    };
  };
  try {
    return await runProcess('/bin/sh', ['-c', script], {
      ...options, stdout: observe(options.stdout), stderr: observe(options.stderr), onSpawn: async pid => {
        started = true;
        await record('stage-command-start', 'Started a task command.', { total });
        await options.onSpawn?.(pid);
      },
    });
  } finally {
    if (started) await record('stage-command-end', 'Finished a task command.', total ? { completed: seen.size } : {});
  }
}

export async function landingCommand<T>(store: ForemanStore, task: string, operation: 'merge' | 'push' | 'fetch', run: () => Promise<T>, scope?: { project: string; branch: string }) {
  await preflight((await store.getTask(task)).worktree ?? store.root);
  const command = randomUUID(), start = new Date().toISOString();
  const record = (t: string, type: string, text: string, status?: 'passed' | 'failed') =>
    store.appendEvent(task, { t, type, text, data: { command, operation, status } })
      .catch(error => { store.changes.emit('warning', String(error)); });
  await record(start, 'stage-command-start', 'Started a landing command.');
  let status: 'passed' | 'failed' = 'failed';
  try {
    const result = operation === 'fetch' || !scope ? await run()
      : await jobScope.run({ store, project: scope.project, kind: operation, resource: scope.branch }, run);
    status = 'passed';
    return result;
  } finally {
    await record(new Date().toISOString(), 'stage-command-end', 'Finished a landing command.', status);
  }
}
