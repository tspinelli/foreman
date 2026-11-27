import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { tryPort } from '../core/repositories.ts';
import type { ForemanStore } from '../core/store.ts';
import type { Project, Task } from '../core/types.ts';
import { temporaryCopy, removeCopy } from './cleanup.ts';
import { trackJob } from './job-needs.ts';
import { heldCommand, stopCommand } from './command.ts';
import { testPath } from './config.ts';
import { git, workdir } from './git.ts';
import { prepareCopy } from './preparation.ts';
import { runProcess, subscriptionEnvironment } from './runner.ts';

export function screenshotPage(files: string[], requested?: string) {
  const ui = files.filter(file => !testPath(file));
  if (!ui.length || !ui.every(file => /(?:^|\/)ui\/|\.(?:css|html|jsx|tsx|vue|svelte)$/i.test(file))) return;
  if (requested?.startsWith('/') && !/^\/\/|[\\\x00-\x1f]/.test(requested)) return requested;
  return '/' + (ui.map(file => file.match(/(?:^|\/)src\/ui\/page-([\w-]+)\.js$/)?.[1]).find(Boolean) ?? '');
}

type CaptureDeps = {
  makeBaseCopy(): Promise<string>;
  removeCopy(copy: string): Promise<unknown>;
  startServer(tree: string, page: string): Promise<{ url: string; stop(): Promise<void> }>;
  capture(url: string): Promise<Buffer>;
  writeAttachment(name: string, image: Buffer): Promise<unknown>;
};

export async function captureBeforeAfter(deps: CaptureDeps, tree: string, page: string) {
  const take = async (copy: string) => {
    const server = await deps.startServer(copy, page);
    try {
      const image = await deps.capture(server.url);
      if (!image.length) throw new Error('The browser returned an empty screenshot.');
      return image;
    } finally { await server.stop(); }
  };
  try {
    const base = await deps.makeBaseCopy();
    try {
      const before = await take(base);
      const after = await take(tree);
      await deps.writeAttachment('before.png', before);
      await deps.writeAttachment('after.png', after);
    } finally { await deps.removeCopy(base); }
  } catch (error) { return error instanceof Error && error.message.trim() ? error.message : 'Screenshot capture failed.'; }
}

export async function captureTaskPage(store: ForemanStore, project: Project, task: Task, command: string, page: string, signal: AbortSignal) {
  if (task.attachments.some(a => ['before.png', 'after.png'].includes(a.name)) &&
      !(await store.readEvents(task.id)).some(e => e.type === 'screenshots-attached')) {
    return 'An existing attachment already uses a screenshot filename. Review the attached images or replace them.';
  }
  const temp = await mkdtemp(join(tmpdir(), 'foreman-screenshots-'));
  const discard = (copy: string) => removeCopy(store, project, { worktree: copy, force: true });
  async function preparedCopy(ref: string) {
    const copy = await temporaryCopy(store, project, 'screenshot');
    try {
      await git(project.repo, ['worktree', 'add', '--detach', copy, ref], signal);
      await prepareCopy(store, project, copy, { base: ref, signal });
      return copy;
    } catch (error) { await discard(copy); throw error; }
  }
  let after: string | undefined;
  try {
    // A demo command can write files. Run both revisions away from the branch that passed its gates.
    after = await preparedCopy(await git(task.worktree!, ['rev-parse', 'HEAD'], signal));
    return await captureBeforeAfter({
      makeBaseCopy: () => preparedCopy(task.base!),
      removeCopy: discard,
      async startServer(tree, path) {
        const port = await tryPort();
        if (port === 4317) throw new Error('The demo needs a spare port.');
        const origin = 'http://127.0.0.1:' + port;
        const url = new URL(path, origin);
        if (url.origin !== origin) throw new Error('Choose a page on the local demo site.');
        const cwd = await workdir(tree, project.subdir);
        const data = await mkdtemp(join(temp, 'data-'));
        const env = { ...subscriptionEnvironment(), FOREMAN_PORT: String(port), FOREMAN_WORKER: 'off', FOREMAN_DATA: data };
        const child = heldCommand(command.replaceAll('{port}', String(port)), cwd, env);
        trackJob(child, { store, project: project.id, kind: 'background' });
        let exited = false;
        child.once('error', () => { exited = true; });
        child.once('exit', () => { exited = true; });
        child.stdout.resume(); child.stderr.resume();
        child.stdin.end('start\n');
        const stop = async () => { if (child.pid) await stopCommand(child.pid, 1000); };
        const ready = AbortSignal.any([signal, AbortSignal.timeout(60000)]);
        try {
          while (!ready.aborted && !exited) {
            const response = await fetch(url, { signal: AbortSignal.any([ready, AbortSignal.timeout(1000)]), redirect: 'manual' }).catch(() => undefined);
            await response?.body?.cancel();
            if (response?.status === 200 && !exited) return { url: url.href, stop };
            await delay(150, undefined, { signal: ready });
          }
          throw new Error();
        } catch { await stop(); throw new Error('The demo did not serve the requested page within a minute.'); }
      },
      async capture(url) {
        const browsers = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium', '/opt/homebrew/bin/chromium', '/usr/bin/chromium', '/usr/bin/google-chrome'];
        const browser = (await Promise.all(browsers.map(async path => await access(path, constants.X_OK).then(() => path, () => undefined)))).find(Boolean);
        if (!browser) throw new Error('Google Chrome or Chromium is needed to take screenshots.');
        const profile = await mkdtemp(join(temp, 'browser-')), file = join(profile, 'capture.png');
        const result = await runProcess(browser, ['--headless', '--disable-gpu', '--no-first-run', '--disable-background-networking',
          '--user-data-dir=' + profile, '--window-size=1280,900', '--virtual-time-budget=5000', '--screenshot=' + file, url],
          { cwd: temp, job: { store, project: project.id, kind: 'background' }, signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) });
        if (result.exit) throw new Error('The browser could not capture the demo page.');
        return readFile(file).catch(() => { throw new Error('The browser did not produce an image.'); });
      },
      writeAttachment: (name, image) => store.writeAttachment(task.id, { name, base64: image.toString('base64') }),
    }, after, page);
  } finally {
    try { if (after) await discard(after); }
    finally { await rm(temp, { recursive: true, force: true }); }
  }
}
