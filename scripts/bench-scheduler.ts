import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import type { ForemanStore, RunReceipt, Task } from '../src/core/index.ts';

const script = fileURLToPath(import.meta.url);
const defaultCode = resolve(dirname(script), '..');
const sizes = [1000, 5000, 10000];
const project = 'bench-a';

type Cost = { ms: number; cpu_ms: number };
const mark = () => ({ time: performance.now(), cpu: process.cpuUsage() });
function elapsed(start: ReturnType<typeof mark>): Cost {
  const cpu = process.cpuUsage(start.cpu);
  return { ms: performance.now() - start.time, cpu_ms: (cpu.user + cpu.system) / 1000 };
}

async function median(read: () => Promise<unknown>, count = 5): Promise<Cost> {
  const samples = [];
  for (let i = 0; i < count; i++) {
    const start = mark();
    await read();
    samples.push(elapsed(start));
  }
  return {
    ms: samples.map(sample => sample.ms).sort((a, b) => a - b)[count >> 1],
    cpu_ms: samples.map(sample => sample.cpu_ms).sort((a, b) => a - b)[count >> 1],
  };
}

async function measure(code: string, root: string, count: number) {
  const load = (path: string) => import(pathToFileURL(join(code, 'src', path)).href);
  const [{ ForemanStore, defaultSettings }, { markdown, taskBody }, { Worker }, { NightlySuite },
    { FeatureUpdates }, { landingLimitHolds }, { liveScheduler }, { improvementReason, passState }] = await Promise.all([
    load('core/store.ts'), load('core/files.ts'), load('worker/index.ts'), load('worker/suite-check.ts'),
    load('worker/feature-updates.ts'), load('worker/landing-limit.ts'), load('worker/scheduler-admission.ts'), load('core/context.ts'),
  ]);
  const data = join(root, 'data');
  const repo = join(root, 'repo');
  const projects = ['bench-a', 'bench-b'];
  const date = '2026-12-22T12:00:00.000Z';
  const settings = {
    ...defaultSettings, projects, related_tests_migrated: true,
    providers: { claude: { off: true } },
    worker: { executables: { codex: { command: '/usr/bin/false' } }, poll_ms: 3600000, worktree_root: join(root, 'worktrees'), derived_data_root: join(root, 'derived-data') },
  };
  execFileSync('git', ['init', '-q', '-b', 'main', repo], {
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  });
  await mkdir(join(data, 'features'), { recursive: true });
  await writeFile(join(data, 'foreman.json'), JSON.stringify(settings));
  for (const id of projects) {
    const path = join(data, 'projects', id);
    await mkdir(join(path, 'tasks'), { recursive: true });
    await writeFile(join(path, 'project.md'), markdown({ id, name: id, repo, subdir: '', setup: '', checks: [], agent: 'codex' }, ''));
    // Keep the actual scheduler pass free of improvement agents. Their recurring reads are measured below.
    await writeFile(join(path, 'improvement.json'), JSON.stringify({ retry_after: Date.now() + 3600000 }));
  }
  const makeTask = (id: string, project: string, state: Task['state']): Task => ({
    id, project, title: 'Keep task search results and pagination consistent ' + id, state,
    needs_you: false, needs_you_reason: '', source: 'direct', size: 'medium', steps: ['plan', 'code', 'check'],
    agent: 'codex', model: '', budget: settings.budget, created: date, updated: date, attachments: [],
    request: ('Show the latest task state in the search results and preserve pagination. ' + id + '\n').repeat(30),
    plan: ('Use the current search filters and refresh rows when a task changes. ' + id + '\n').repeat(100),
    result: ('Checked task updates and navigation with generated project records. ' + id + '\n').repeat(100),
    owner_notes: '',
  });
  const usage: string[] = [];
  async function seed(task: Task) {
    const path = join(data, 'projects', task.project, 'tasks', task.id);
    const { request, plan, result, owner_notes, attachments, ...header } = task;
    await mkdir(path);
    await writeFile(join(path, 'task.md'), markdown(header, taskBody({ request, plan, result, owner_notes })));
    await writeFile(join(path, 'events.jsonl'), JSON.stringify({ t: date, type: 'created', text: 'Created task.', data: {} }) + '\n');
    const receipt: RunReceipt = { run: 1, agent: 'codex', model: '', step: 'code', started: date, ended: date,
      exit: 0, tokens: { input: 100, cached: 0, output: 25 }, commits: [], session_id: '' };
    const run = join(path, 'runs', '1');
    await mkdir(run, { recursive: true });
    await writeFile(join(run, 'receipt.json'), JSON.stringify(receipt));
    usage.push(JSON.stringify({ ...receipt, task: task.id, project: task.project }));
  }
  for (let i = 0; i < count; i += 32) {
    await Promise.all(Array.from({ length: Math.min(32, count - i) }, (_, offset) => {
      const n = i + offset, group = projects[n % 2];
      return seed(makeTask((n % 2 ? 'beta-' : 'alpha-') + String(1 + (n >> 1)).padStart(4, '0'), group, 'done'));
    }));
  }
  const candidate = { ...makeTask('alpha-9001', project, 'inbox'), lane: 'fast' as const, after: ['beta-9002'],
    overlap: { task: 'beta-0001', files: ['search.ts'] } };
  await seed(candidate);
  await seed(makeTask('beta-9002', 'bench-b', 'ready'));
  await seed(makeTask('alpha-9003', project, 'ready'));

  await writeFile(join(data, 'usage.jsonl'), usage.join('\n') + '\n');
  usage.length = 0;

  const store: ForemanStore = new ForemanStore(data);
  const warnings: string[] = [];
  store.changes.on('warning', (warning: string) => warnings.push(warning));
  store.startWatching();
  liveScheduler(store, async () => ({ cores: 4, memory: 16 }));
  const worker = new Worker(store);
  let complete: (() => void) | undefined;
  // The nightly hook is the last synchronous step of a successful, unpaused pass.
  NightlySuite.prototype.pump = () => { complete?.(); };
  const first = mark();
  let firstLoad: Cost | undefined, passStart: ReturnType<typeof mark> | undefined;
  const indexed = typeof store.schedulerStartup === 'function';
  if (indexed) {
    const inventory = store.schedulerStartup.bind(store);
    store.schedulerStartup = async () => {
      const start = mark();
      const rows = await inventory();
      firstLoad = elapsed(start);
      return rows;
    };
  }
  let scans = 0;
  const listTasks = store.listTasks.bind(store);
  store.listTasks = async (...args: Parameters<ForemanStore['listTasks']>) => {
    const start = mark();
    if (++scans === (indexed ? 1 : 3)) passStart = start;
    const tasks = await listTasks(...args);
    firstLoad ??= elapsed(start);
    return tasks;
  };
  try {
    await worker.start();
    if (!firstLoad || !passStart) throw new Error('The worker did not read the startup inventory and begin a pass.');
    const firstPass = elapsed(passStart);
    const startup = elapsed(first);
    store.listTasks = listTasks;
    if (warnings.some(warning => warning.startsWith('The worker will retry:'))) throw new Error(warnings.join('\n'));
    if (warnings.some(warning => warning.includes('file watcher is unavailable'))) throw new Error(warnings.join('\n'));
    // Wait for the startup cleanup to finish before measuring steady-state passes.
    const cleanup = join(data, 'cleanup.json');
    const deadline = performance.now() + 180000;
    while (!await stat(cleanup).then(() => true, () => false)) {
      if (performance.now() >= deadline) throw new Error('Startup cleanup did not finish. ' + warnings.join('\n'));
      await delay(25);
    }
    const restartWork = elapsed(first);
    const pass = await median(() => new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Pass did not finish. ' + warnings.join('\n'))), 30000);
      complete = () => { clearTimeout(timeout); complete = undefined; resolve(); };
      worker.resume();
    }), 11);
    await worker.stop();
    global.gc?.();
    const { rss, heapUsed } = process.memoryUsage();

    const all = await store.listTasks();
    const freshSettings = await store.readSettings();
    const schedulerTasks = indexed ? await store.listTasks(undefined, { scheduler: true }) : all;
    const summaries = () => store.listTaskSummaries(project, task => task);
    const allSummaries = () => store.listTaskSummaries(undefined, task => task);
    const calls = {
      scheduler_pass: pass,
      pending_chat: await median(async () => {
        const ids = indexed ? await store.pendingTaskIds() : all.map(task => task.id);
        for (const id of ids) await store.pendingChat('task', id);
      }),
      feature_poll: await median(() => Promise.resolve(new FeatureUpdates().poll(store, schedulerTasks, freshSettings))),
      landing_limit: await median(() => landingLimitHolds(store, [candidate])),
      worker_startup: startup,
      board_overview: await median(allSummaries),
      stage_estimates: await median(summaries),
      improvement_check: await median(async () => {
        if (typeof improvementReason === 'function') return improvementReason(store, project, await passState(store, project));
        const tasks = await store.listTasks(project);
        await Promise.all(tasks.filter(task => !task.proposal_id).map(task => store.readEvents(task.id)));
      }),
      provider_notices: await median(() => store.listTasks()),
      stuck_operator: await median(async () => (await store.listTasks()).filter(task => task.state === 'stuck')),
      idle_cpu_sample: await median(async () => !(await store.listTaskSummaries(undefined, task => task.state))
        .some(state => ['planning', 'running', 'checking', 'landing'].includes(state))),
      machine_page: await median(allSummaries),
      project_page: await median(summaries),
      task_feature_move: await median(() => store.listTasks(project)),
      task_hot_files: await median(() => store.listTaskSummaries(project, ({ id, project, state, files, change_report }) => ({ id, project, state, files, change_report }))),
      task_follow_ups: await median(() => store.listTaskSummaries(project, child => child.links?.includes(candidate.id) && child.state !== 'cancelled'
        ? { id: child.id, title: child.title, request: child.request } : null)),
      task_base_behind: await median(() => store.listTaskSummaries(project, row => row.state === 'done' && Boolean(row.landed_commit) &&
        row.landed_commit !== candidate.base && !row.feature && row.feature_work?.action !== 'sync' && row.updated > date)),
      task_stage_rows: await median(allSummaries),
      task_rework: await median(async () => {
        const recent = (await store.listTaskSummaries(project, ({ id, updated }) => ({ id, updated })))
          .filter(task => task.id !== candidate.id).sort((a, b) => b.updated.localeCompare(a.updated)).slice(0, 20);
        await Promise.allSettled(recent.map(task => store.readEvents(task.id)));
      }),
      try_recovery: await median(() => store.listTasks()),
      telegram_startup: await median(async () => (await store.listTasks()).filter(task => task.needs_you)),
      live_stream_startup: await median(() => store.listTaskSummaries(undefined, ({ id, state, backlog }) => ({ id, state, backlog }))),
      automatic_source_tidy: await median(() => store.listTasks()),
    };
    if (warnings.some(warning => warning.includes('file watcher is unavailable'))) throw new Error(warnings.join('\n'));
    return { finished_tasks: count, first_load: firstLoad, first_pass_after_restart: firstPass, restart_work: restartWork, rss_mb: rss / 1e6, heap_mb: heapUsed / 1e6, calls };
  } finally {
    await worker.stop();
    store.close();
  }
}

export async function withBenchmarkFolder(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'foreman-bench-scheduler-'));
  const previous = process.env;
  let failure: unknown;
  try {
    process.env = {
      ...previous, FOREMAN_WORKER: 'off', FOREMAN_PORT: '0',
      FOREMAN_DATA: join(root, 'data'), FOREMAN_CACHE: join(root, 'data', 'cache'),
      FOREMAN_BUILD_LOCK_DIR: join(root, 'build-lock'), FOREMAN_DERIVED_DATA: join(root, 'derived-data'),
    };
    await run(root);
  }
  catch (error) { failure = error; throw error; }
  finally {
    process.env = previous;
    try { await rm(root, { recursive: true, force: true }); }
    catch (error) {
      if (failure) throw new AggregateError([failure, error], 'Benchmark and temporary folder cleanup both failed.');
      throw error;
    }
  }
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { code: { type: 'string' }, child: { type: 'string' } } });
  const code = resolve(values.code ?? defaultCode);
  if (values.child) {
    const size = Number(values.child);
    if (!sizes.includes(size)) throw new Error('Use 1000, 5000 or 10000 finished tasks.');
    await withBenchmarkFolder(async root => { console.log(JSON.stringify(await measure(code, root, size))); });
  } else for (const size of sizes) {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ['--expose-gc', script, '--code', code, '--child', String(size)], { stdio: 'inherit' });
      child.once('error', reject);
      child.once('exit', (status, signal) => status === 0 ? resolve() : reject(new Error('Benchmark child stopped with ' + (signal ?? status))));
    });
  }
}
