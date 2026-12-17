import { nodeExecutable, removedNodeHelper, NodeRuntimeRemoved } from '../core/node-runtime.ts';
import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { cp, lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ForemanStore } from '../core/index.ts';
import { tryPort } from '../core/repositories.ts';
import { subscriptionEnvironment } from '../worker/runner.ts';
import { smokeTimeoutUnderLoad } from './smoke-gate.ts';

type Options = { code: string; data: string; project?: string; task?: string; signal?: AbortSignal };
export class CandidateCrash extends Error {}
class SmokeTimeout extends Error {}
export class SmokeNotRun extends SmokeTimeout {}

function hitDeadline(error: unknown, deadline: AbortSignal) {
  return deadline.aborted && (error === deadline.reason || error instanceof Error && error.cause === deadline.reason);
}

export async function installSmokeDependencies(code: string, env: NodeJS.ProcessEnv) {
  for (const retry of [false, true]) {
    try {
      // Wait for the timed-out process to close before installing into the same copy again.
      await promisify(execFile)('npm', ['ci', '--ignore-scripts'], { cwd: code, env, timeout: 45000, killSignal: 'SIGKILL' });
      return;
    } catch (error: any) {
      if (!error.killed || error.signal !== 'SIGKILL') throw error;
      if (retry) throw new SmokeNotRun('Preparing dependencies for the Foreman smoke check exceeded 45 seconds.');
    }
  }
}

export async function smokeTest(options: Options) {
  try { await smokeAttempt(options); }
  catch (error) {
    if (!(error instanceof SmokeTimeout)) throw error;
    options.signal?.throwIfAborted();
    if (!(error instanceof SmokeNotRun) && !await smokeTimeoutUnderLoad()) throw error;
    try { await smokeAttempt(options); }
    catch (retryError) {
      options.signal?.throwIfAborted();
      if (retryError instanceof SmokeTimeout && !(retryError instanceof SmokeNotRun) && await smokeTimeoutUnderLoad()) throw new SmokeNotRun(retryError.message);
      throw retryError;
    }
  }
}
async function smokeAttempt({ code, data, project, task, signal }: Options) {
  const cancellation = signal ? [signal] : [];
  const preparationDeadline = AbortSignal.timeout(180000);
  let deadline = preparationDeadline;
  const preparing = AbortSignal.any([preparationDeadline, ...cancellation]);
  const copy = await mkdtemp(join(tmpdir(), 'foreman-smoke-data-'));
  const excluded = new Set(['secrets.json', 'logs', '.git', 'telegram-state.json', 'cache', 'self-update-npm-cache', 'transcript.jsonl']);
  let child: ReturnType<typeof spawn> | undefined, closed: Promise<void> | undefined;
  let failed = false;
  let stderr = '';
  try {
    await cp(data, copy, { recursive: true, mode: constants.COPYFILE_FICLONE, filter: async path => {
      preparing.throwIfAborted();
      const name = basename(path);
      if (excluded.has(name) || /\.(log|tmp|lock)$/.test(name)) return false;
      const stat = await lstat(path);
      if (stat.isSymbolicLink()) return false;
      const parts = relative(data, path).split(sep);
      const runFolder = parts.at(-3);
      if (name === 'prompt.md' && (runFolder === 'runs' || runFolder === 'chat-runs')) return false;
      const taskFolder = parts.length === 5 && parts[2] === 'tasks';
      if (stat.isDirectory() && parts[0] === 'projects' &&
          ((taskFolder && (name === 'attachments' || name === 'chat-attachments')) ||
           (parts.length === 3 && name === 'chat-attachments'))) return false;
      return true;
    } });
    preparing.throwIfAborted();
    const store = await ForemanStore.open(copy, { watch: false });
    try {
      const tasks = await store.listTasks();
      // A copied build record must never claim a live process during startup recovery.
      for (const t of tasks) if (t.trying?.running) await store.updateTask(t.id, current => ({ ...current, trying: undefined }));
      project ??= tasks[0]?.project ?? (await store.listProjects())[0]?.id;
      if (!project) throw new Error('The smoke check needs a project.');
      task ??= tasks[0]?.id ?? (await store.createTask(project, { title: 'Smoke check', request: 'Open the task page in this temporary copy.' })).id;
    } finally { store.close(); }
    preparing.throwIfAborted();
    const port = await tryPort();
    if (port === 4317) throw new Error('Could not reserve a spare port.');
    preparing.throwIfAborted();
    // Copying and opening the data must leave the candidate its full startup window.
    deadline = AbortSignal.timeout(45000);
    const env = { ...subscriptionEnvironment(), FOREMAN_SELF_UPDATE: 'off', FOREMAN_PORT: String(port), FOREMAN_WORKER: 'off', FOREMAN_DATA: copy };
    const node = nodeExecutable();
    let removed = false;
    child = spawn(node, ['src/server/index.ts'], { cwd: code, env, detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr!.on('data', chunk => { stderr = (stderr + chunk).slice(-3000); });
    const stopped = new AbortController();
    child.once('error', error => { removed = removedNodeHelper(node, error); stderr += error.message; });
    closed = new Promise(done => child!.once('close', () => { stopped.abort(); done(); }));
    const running = AbortSignal.any([deadline, stopped.signal, ...cancellation]);
    const get = async (path: string, signal = running) => {
      const response = await fetch('http://127.0.0.1:' + port + path, { signal, redirect: 'error' });
      if (response.status !== 200) throw new Error(path + ' returned ' + response.status);
      const body = await response.text();
      if (path.startsWith('/api/')) try { JSON.parse(body); } catch { throw new Error(path + ' returned invalid JSON'); }
      return body;
    };
    const startup = AbortSignal.any([running, AbortSignal.timeout(20000)]);
    for (;;) {
      try { await get('/api/overview', startup); break; }
      catch (error) {
        if (startup.aborted) {
          signal?.throwIfAborted();
          const message = stderr.trim() || 'Foreman did not answer /api/overview in time.';
          if (removed) throw new NodeRuntimeRemoved();
          if (stopped.signal.aborted) {
            if (message.split('\n').some(line => /^\s*at /.test(line) && line.includes(code + '/src/'))) throw new CandidateCrash(message);
            throw new Error(message);
          }
          throw new SmokeTimeout(message);
        }
        if (!(error instanceof TypeError)) throw error;
        await delay(100);
      }
    }
    for (const path of ['/', '/p/' + project, '/t/' + task, '/api/projects', '/api/projects/' + project, '/api/tasks', '/api/tasks/' + task, '/api/settings', '/api/summary', '/styles.css']) await get(path);
    const modules = (await readdir(join(code, 'src/ui'))).filter(name => name.endsWith('.js'));
    if (!modules.includes('app.js')) throw new Error('Missing app.js');
    for (const name of modules) {
      const source = await get('/' + name);
      const executable = nodeExecutable();
      try { await promisify(execFile)(executable, ['--check', join('src/ui', name)], { cwd: code, env, signal: running }); }
      catch (error) { if (removedNodeHelper(executable, error)) throw new NodeRuntimeRemoved(); throw error; }
      for (const match of source.matchAll(/\bfrom\s*["']((?:\.\/|\/)[^"']+\.js)["']/g)) {
        if (!modules.includes(match[1].replace(/^\.?\//, ''))) throw new Error(name + ' imports missing module ' + match[1]);
      }
    }
    running.throwIfAborted();
  } catch (error) {
    failed = true;
    if (hitDeadline(error, preparationDeadline)) throw new SmokeNotRun('Preparing the Foreman smoke check copy exceeded 3 minutes.');
    if (hitDeadline(error, deadline)) throw new SmokeTimeout('The Foreman smoke check exceeded 45 seconds.');
    throw error;
  } finally {
    try {
      try {
        if (child?.pid) try { process.kill(-child.pid, 'SIGKILL'); } catch (error: any) { if (error.code !== 'ESRCH') throw error; }
        await closed;
      } finally { await rm(copy, { recursive: true, force: true }); }
    } catch (error) {
      if (!failed) throw error;
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [code, data] = process.argv.slice(2);
    if (!code || !data) throw new Error('Usage: node src/server/smoke.ts <code-dir> <data-dir>');
    await smokeTest({ code: resolve(code), data: resolve(data) });
    console.log('PASS');
  } catch (error: any) { console.error(error.message); process.exitCode = 1; }
}
