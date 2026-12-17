import { basename } from 'node:path';
import { realpath } from 'node:fs/promises';
import { stripVTControlCharacters } from 'node:util';
import type { ForemanStore } from '../core/store.ts';
import { worktreeRoot } from './cleanup.ts';
import { problemLines, testFailure } from './checks.ts';
import { inFolder, noTerminal, portListeners, processFolder, processRows, stopLeftover } from './process-cleanup.ts';

const passingTitle = /^\s*(?:# Subtest:|ok \d+\b|PASS(?:\s|$)|--- PASS:|(?:\[.*?\]\s*)?[✓✔√]\s|test .* \.\.\. ok\s*$)|\sPASSED\s*$/;
const failingTitle = /^\s*(?:not ok\b|(?:\[.*?\]\s*)?[×✖✕❯●]\s|\d+\) .* › )|:\d+:\d+ › /;
const sourceFrame = /^\s*(?:>\s*)?\d+\s*[|│]/;
// A timeout alone can be a broken server. Only the command runner can verify its configured ports.
export const playwrightTimeout = /\bTimed out waiting \d+ms from config\.webServer\b/i;
const busyLine = /https?:\/\/[^\s/]+:\d{1,5}\S* is already used, make sure that nothing is running on the port\/url|\bport\s+(\d{1,5})\s+is (?:already )?in use\b|\b(?:listen|bind)\s+EADDRINUSE\b|(?:^\s*|\berror:\s*)EADDRINUSE\s*$|\bEADDRINUSE:\s*address already in use\b/i;
const fallbackPort = /^[\s,.;:-]*(?:trying another|using (?:an? )?(?:another|available) port)\b/i;
const webServerLine = /Process from config\.webServer was not able to start|\bconfig\.webServer\b.*(?:timed out|could not start|failed to start)/i;
type StartupFailure = { busy: boolean; port?: number };

export class ServerFailureOutput {
  #failure?: StartupFailure;
  #port?: number;

  feed(line: string) {
    const clean = stripVTControlCharacters(line);
    if (passingTitle.test(clean) || failingTitle.test(clean) || testFailure.test(clean.trim()) || sourceFrame.test(clean)) return;
    const busy = busyLine.exec(clean), webServer = webServerLine.test(clean);
    if (busy?.[1] && fallbackPort.test(clean.slice(busy.index + busy[0].length))) return;
    const port = busy?.[1] ?? /(?:already in use\s+\S*?:|\bport:\s*|https?:\/\/[^\s/:]+:)(\d{1,5})\b/i.exec(clean)?.[1];
    if (port && +port > 0 && +port <= 65535 && (busy || webServer || /^\s*port:/i.test(clean) || /\[WebServer\]/i.test(clean))) this.#port = +port;
    if (busy || webServer) this.#failure = { busy: Boolean(busy) || Boolean(this.#failure?.busy), port: this.#port };
  }

  get failure() {
    return this.#failure && { ...this.#failure, port: this.#port };
  }

  stream() {
    let pending = '';
    return (chunk: string) => {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop()!.slice(-4096);
      for (const line of lines) this.feed(line);
    };
  }
}

export function serverFailure(output: string) {
  const evidence = new ServerFailureOutput();
  for (const line of output.split('\n')) evidence.feed(line);
  return evidence.failure;
}

type Tasks = Pick<ForemanStore, 'listTasks' | 'readSettings' | 'path'>;
export async function checkEnvironment(store: Tasks, failure: StartupFailure, options?: { retry: boolean; task?: string }) {
  const { port, busy } = failure;
  const site = port ? ' on port ' + port : '';
  const prefix = "The check itself couldn't run: ";
  const start = prefix + (busy ? (port ? `port ${port} is already in use` : 'a port is already in use') : 'the web server could not start' + site);
  const pids = port ? await portListeners(port) : [];
  const rows = pids.length ? await processRows(pids) : [];
  if (!pids.length) return { message: start + '. Check the web server and press Try again.', stopped: [] };
  const rootSetting = worktreeRoot(await store.readSettings());
  const root = await realpath(rootSetting).catch(() => rootSetting);
  const taskCopies = async () => Promise.all((await store.listTasks()).filter(task => task.worktree).map(async task => ({
    task, path: await realpath(task.worktree!).catch(() => task.worktree!),
    tryPath: task.trying?.cwd && await realpath(task.trying.cwd).catch(() => task.trying!.cwd),
  })));
  const copies = await taskCopies();
  const descriptions: string[] = [], stopped: string[] = [];
  for (const pid of pids) {
    const holder = rows.find(row => row.pid === pid);
    const cwd = await processFolder(pid);
    const copy = cwd && copies.find(entry => inFolder(root, entry.path) && inFolder(entry.path, cwd));
    const idle = async () => (await taskCopies()).every(({ task, path, tryPath }) => {
      if (task.trying?.running && tryPath && copy && inFolder(copy.path, tryPath)) return false;
      if (path !== (copy && copy.path)) return true;
      if (task.trying?.running || task.worker?.process || task.worker?.verify_processes?.length) return false;
      return task.id === options?.task || !['planning', 'running', 'checking', 'landing'].includes(task.state);
    });
    if (holder && noTerminal(holder) && copy && options?.retry && port && await idle() && (await portListeners(port)).includes(pid)) {
      const legacy = copy.task.trying?.running === false ? copy.task.trying.identity : undefined;
      const lines = await stopLeftover(store, holder, copy.path, idle, legacy);
      if (lines.length) { stopped.push(...lines); continue; }
    }
    const description = holder ? `${basename(holder.command)} (process ${pid})` : `process ${pid}`;
    descriptions.push(description + (copy ? ` in task copy ${copy.task.id}` : '') + (cwd ? `, running from ${cwd}` : ''));
  }
  const detail = busy ? ' by ' : '. The port is held by ';
  const message = descriptions.length
    ? start + detail + descriptions.join(', ') + '. Foreman could not verify that it started the port holder and could safely stop it. Stop it, then press Try again.'
    : start + '. Stop the server using that port, then press Try again.';
  return { message, stopped };
}

export function namedFailures(output: string, roots: string[]) {
  return problemLines(output, roots).filter(line => testFailure.test(line) && line !== 'FAIL errors were not a part of any test');
}

export function environmentReport(message: string, failures: string[], baseline?: { problems: string[]; unusable?: string }) {
  if (!failures.length) return message;
  return message + '\nFailing tests:\n' + failures.map(line => {
    const status = baseline?.problems.includes(line) ? ' (also failed on the original code)' : baseline && !baseline.unusable ? ' (failed only in this check)' : '';
    return line + status;
  }).join('\n') + (baseline?.unusable ? '\nComparison with the original code was unavailable. ' + baseline.unusable : '');
}

export async function retryPortCheck<T extends { exit: number; output: string }>(
  store: Tasks, task: string, result: T, again: (stopped: string[]) => Promise<T>,
) {
  const startup = result.exit && serverFailure(result.output);
  if (!startup) return { result, retried: false };
  const { stopped } = await checkEnvironment(store, startup, { retry: true, task });
  return stopped.length ? { result: await again(stopped), retried: true } : { result, retried: false };
}
