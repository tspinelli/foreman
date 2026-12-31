import type { BigIntStats } from 'node:fs';
import { lstat, mkdir, realpath, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { missing } from '../core/files.ts';
import { expandHome } from '../core/repositories.ts';
import type { ForemanStore } from '../core/store.ts';
import { ForemanError } from '../core/types.ts';
import { worktreeRoot } from '../worker/cleanup.ts';
import { subscriptionEnvironment } from '../worker/runner.ts';
import { linkEnvironment, runLinkGit } from './skill-link.ts';

type Options = { allowLocal?: boolean; git?: typeof runLinkGit };
type Status = { id: number; state: 'running' | 'done' | 'failed' | 'stopped'; path: string; message: string };
const invalidLink = 'Copy the HTTPS or SSH link from the repository’s Clone button, without a password, query or fragment.';
const diskFull = 'The disk is full. Free up space on this Mac and try again.';
const alreadyExists = 'That folder already exists. Choose a new folder or check the existing one instead.';
const changedFolder = 'The download folder changed. Foreman left it alone. Choose a new location and try again.';

export function projectHost(link: string) {
  const invalid = new ForemanError(invalidLink);
  if (/^https:\/\/[^/?#]*@/i.test(link)) {
    throw new ForemanError('Remove the user name and password from the HTTPS link. Use the git login saved on this Mac.');
  }
  if (/[\s\x00-\x1f\x7f\\?#]/.test(link)) throw invalid;
  const scp = /^git@(\[[\da-f:]+\]|[\w.-]+):(.+)$/i.exec(link);
  let host: string, path: string;
  if (scp) {
    host = scp[1]; path = scp[2];
    if (/^[-:]/.test(path)) throw invalid;
  } else {
    const parts = /^(https|ssh):\/\/([^/]+)\/(.+)$/i.exec(link);
    if (!parts) throw invalid;
    if (!/^(?:(?!-)[\w.+-]+@)?(?:\[[\da-f:]+\]|[\w.-]+)(?::\d+)?$/i.test(parts[2])) throw invalid;
    try { host = new URL(link).hostname; } catch { throw invalid; }
    path = parts[3];
  }
  // Inspect the original segments because URL normalization hides parent segments.
  if (!host || host.startsWith('-') || !path.replaceAll('/', '')) throw invalid;
  for (const part of path.split('/')) {
    let decoded: string;
    try { decoded = decodeURIComponent(part); } catch { throw invalid; }
    if (decoded === '..' || /[\s\x00-\x1f\x7f\\/]/.test(decoded)) throw invalid;
  }
  return host;
}

const exists = (path: string) => lstat(path).then(() => true, error => { if (missing(error)) return false; throw error; });
const same = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;

async function destination(store: ForemanStore, path: string) {
  const folder = resolve(expandHome(path)), parent = dirname(folder);
  const work = worktreeRoot(await store.readSettings());
  const protectedRoots = await Promise.all([store.root, store.cacheRoot, work].map(async root =>
    stat(root, { bigint: true }).catch(error => { if (!missing(error)) throw error; })));
  const reserved = 'Choose a folder outside Foreman’s data, cache and working copies.';
  if (folder === work || parent === work) throw new ForemanError(reserved);
  async function checkParent(dir: string) {
    const actual = await realpath(dir);
    for (let here = actual; ; here = dirname(here)) {
      const info = await stat(here, { bigint: true });
      if (here === work || protectedRoots.some(root => root && same(root, info))) throw new ForemanError(reserved);
      if (await exists(join(here, '.git')) || await exists(join(here, 'HEAD')) && await exists(join(here, 'objects')) && await exists(join(here, 'refs'))) {
        throw new ForemanError('That folder is inside a git repository. Choose a location outside it.');
      }
      if (here === dirname(here)) return actual;
    }
  }
  if (parent === join(homedir(), 'Development') && !await exists(parent)) {
    await checkParent(homedir());
    await mkdir(parent);
  }
  const target = join(await checkParent(parent), basename(folder));
  if (target === work) throw new ForemanError(reserved);
  if (await exists(target)) throw new ForemanError(alreadyExists);
  return target;
}

function failure(raw: string, host: string) {
  // Git quotes the link and folder, whose names could look like a reason.
  const output = raw.replace(/'[^'\n]*'/g, "''");
  const test = 'Test the same link with git in Terminal on this Mac, then try again.';
  if (/no space left|disk full|disk quota/i.test(output)) return diskFull;
  if (/host key verification|host identification has changed|strict checking/i.test(output)) return 'This Mac does not trust the SSH host yet. Verify its host key first. ' + test;
  if (/repository .*not found|does not appear to be a git repository|error: 404\b|project .*could not be found/i.test(output)) {
    return 'The repository was not found or your login cannot see it. Check access and copy the link from the site’s Clone button.';
  }
  if (/authentication|permission denied|access denied|could not read (?:username|password)|prompts disabled|error: 40[13]\b/i.test(output)) return `The git login for ${host} was refused. ${test}`;
  if (/could not resolve|failed to connect|connection (?:refused|timed out)|network is unreachable|no route to host/i.test(output)) return 'This Mac could not reach the repository. Check its network connection and try again.';
  return 'Git could not download this repository. ' + test;
}

export class ProjectDownload {
  #store: ForemanStore;
  #options: Options;
  #status?: Status;
  #next = 0;
  #active?: { link: string; controller: AbortController; finished: Promise<void> };
  constructor(store: ForemanStore, options: Options = {}) { this.#store = store; this.#options = options; }
  get running() { return !!this.#active; }
  get finished() { return this.#active?.finished; }
  view() { return this.#status ?? null; }
  clear() { if (!this.running) this.#status = undefined; }
  stop(id = this.#status?.id) {
    if (id !== this.#status?.id) return;
    this.#active?.controller.abort();
    return this.finished;
  }
  start(input: Record<string, unknown>) {
    const link = typeof input.link === 'string' && !/[\x00-\x1f\x7f]/.test(input.link) ? input.link.trim() : '';
    const path = typeof input.path === 'string' ? input.path.trim() : '';
    const local = this.#options.allowLocal && link.startsWith('file://');
    const host = local ? 'local repository' : projectHost(link);
    if ((!isAbsolute(path) && !path.startsWith('~/')) || /[\x00-\x1f\x7f]/.test(path) || path.split('/').includes('..')) {
      throw new ForemanError('Enter the full path for a new folder, starting with / or ~/.');
    }
    if (this.#active) {
      if (this.#active.link === link && this.#status?.path === path) return this.#status;
      throw new ForemanError('A project is downloading. Wait for it to finish or stop it first.', 409);
    }
    const status: Status = { id: ++this.#next, state: 'running', path, message: 'Downloading…' };
    this.#status = status;
    const controller = new AbortController();
    const finished = this.#clone(link, host, status, controller, !!local).finally(() => { this.#active = undefined; });
    this.#active = { link, controller, finished };
    return status;
  }
  async #clone(link: string, host: string, status: Status, controller: AbortController, local: boolean) {
    const { signal } = controller;
    let folder = '', created: BigIntStats | undefined;
    let output = '', timedOut = false;
    try {
      folder = await destination(this.#store, status.path);
      signal.throwIfAborted();
      await mkdir(folder).catch(error => { throw error.code === 'EEXIST' ? new ForemanError(alreadyExists) : error; });
      created = await lstat(folder, { bigint: true });
      signal.throwIfAborted();
      const env = linkEnvironment(subscriptionEnvironment(), 'yes');
      for (const key of Object.keys(env)) if (/TOKEN|^GIT_LFS_SKIP_SMUDGE$/i.test(key)) delete env[key];
      env.GIT_ALLOW_PROTOCOL = local ? 'file' : 'https:ssh';
      env.LC_ALL = 'C';
      const args = ['-c', 'credential.interactive=never', '-c', 'core.hooksPath=/dev/null',
        'clone', '--progress', '--no-recurse-submodules', '--', link, folder];
      const silenceTimer = () => setTimeout(() => { timedOut = true; controller.abort(); }, 300_000);
      let timer = silenceTimer();
      try {
        await (this.#options.git ?? runLinkGit)(args, { env, signal, onOutput(chunk) {
          clearTimeout(timer);
          timer = silenceTimer();
          output = (output + chunk).slice(-8192);
          const progress = /^(Receiving objects|Resolving deltas|Updating files|Filtering content):\s*(100|\d{1,2})%/gm;
          for (const match of output.matchAll(progress)) status.message = `Downloading… ${match[1]} ${match[2]}%`;
        } });
        signal.throwIfAborted();
      } finally { clearTimeout(timer); }
      status.message = 'Downloaded. Checking folder…';
      status.state = 'done';
    } catch (error: any) {
      let message = timedOut ? 'Git sent no progress for five minutes. Check the connection and try again.'
        : signal.aborted ? 'Download stopped. You can try again.' : error instanceof ForemanError ? error.message
        : created ? failure(output, host) : error.code === 'ENOSPC' ? diskFull
        : 'Choose a new folder inside an existing folder you can write to on this Mac.';
      if (created) {
        try {
          if (same(created, await lstat(folder, { bigint: true }))) await rm(folder, { recursive: true });
          else message = changedFolder;
        } catch (e) { if (!missing(e)) message += ` Delete the incomplete folder at ${folder} before trying again.`; }
      }
      status.message = message;
      status.state = signal.aborted && !timedOut ? 'stopped' : 'failed';
    }
  }
}
