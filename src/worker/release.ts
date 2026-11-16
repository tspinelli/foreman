import { spawn } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readFile, writeFile, stat, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ForemanError } from '../core/index.ts';
import type { ForemanStore, Task } from '../core/index.ts';
import { shareFiles } from '../core/shared.ts';
import { git, workdir, buildNumber, nextBuild } from './git.ts';
import { subscriptionEnvironment } from './runner.ts';
import type { Jira } from '../integrations/jira.ts';

export interface ReleaseState { running: boolean; since: string; build: string; tasks: string[]; output: string; ok?: boolean; result?: string; commit?: string; name?: string; file?: string }
const signal = () => AbortSignal.timeout(120000);
const exec = promisify(execFile);
export interface MadeFile { name: string; file: string; build: string; at: string }
/** Disk space a folder takes, in bytes (as macOS counts it; files shared with your checkout by cloning are counted in full). */
async function folderBytes(path: string): Promise<number | undefined> {
  try { return Number((await exec('/usr/bin/du', ['-sk', path], { timeout: 60000 })).stdout.split('\t')[0]) * 1024; } catch { return undefined; }
}

/** Cuts one release at a time: runs the project's release command in Foreman's own copy of the base branch. */
export class ReleaseManager {
  #state = new Map<string, ReleaseState>();
  #made = new Map<string, ReleaseState>(); // the latest "thing to make" per project
  #sizes = new Map<string, { at: number; bytes?: number }>();
  #filesPath(id: string) { return this.#file(id).replace('release.json', 'made-files.json'); }
  async #files(id: string): Promise<MadeFile[]> { try { return JSON.parse(await readFile(this.#filesPath(id), 'utf8')); } catch { return []; } }
  async #copy(id: string) { const settings = await this.store.readSettings(); return join(resolve(settings.worker?.worktree_root ?? join(homedir(), 'Development/foreman-worktrees')), id, '_release'); }
  /** What Foreman is keeping on disk for this project's releases, so nothing is forgotten. */
  async storage(id: string) {
    await this.store.getProject(id);
    const files = await Promise.all((await this.#files(id)).map(async item => { try { return { ...item, exists: true, bytes: (await stat(item.file)).size }; } catch { return { ...item, exists: false, bytes: 0 }; } }));
    const copy = await this.#copy(id); let present = true; try { await stat(copy); } catch { present = false; }
    let size = this.#sizes.get(id);
    if (present && (!size || Date.now() - size.at > 60000)) { size = { at: Date.now(), bytes: await folderBytes(copy) }; this.#sizes.set(id, size); }
    return { files, copy: present ? { path: copy, bytes: size?.bytes } : null };
  }
  async deleteFile(id: string, file: string) {
    const files = await this.#files(id), item = files.find(entry => entry.file === file);
    if (!item) throw new ForemanError('Foreman did not make that file.', 404);
    await rm(item.file, { force: true });
    await writeFile(this.#filesPath(id), JSON.stringify(files.filter(entry => entry.file !== file), null, 2));
    this.#sizes.delete(id);
    return this.storage(id);
  }
  /** Remove Foreman's release copy (and every file made inside it). It is rebuilt the next time it is needed. */
  async removeCopy(id: string) {
    if (this.alive) throw new ForemanError('Wait for the release or the file being made to finish first.', 409);
    const project = await this.store.getProject(id), copy = await this.#copy(id);
    try { await stat(copy); } catch { return this.storage(id); }
    if (project.base) {
      let ahead = '0'; try { ahead = await git(copy, ['rev-list', '--count', `refs/remotes/origin/${project.base}..HEAD`], signal()); } catch {}
      if (ahead !== '0') throw new ForemanError("The release copy holds a version commit that was never pushed (a release stopped part-way). Finish or retry that release first, so the commit isn't lost.", 409);
    }
    try { await git(project.repo, ['worktree', 'remove', '--force', copy], signal()); }
    catch { await rm(copy, { recursive: true, force: true }); await git(project.repo, ['worktree', 'prune'], signal()).catch(() => {}); } // a copy git no longer knows about is still Foreman's to remove
    await writeFile(this.#filesPath(id), '[]'); this.#sizes.delete(id);
    return this.storage(id);
  }
  #pid?: number;
  #stopped = false;
  readonly store: ForemanStore; readonly jira: Jira;
  constructor(store: ForemanStore, jira: Jira) { this.store = store; this.jira = jira; }
  #file(id: string) { return join(this.store.root, 'projects', id, 'release.json'); }
  get alive() { return [...this.#state.values(), ...this.#made.values()].some(state => state.running); }
  async #waiting(id: string): Promise<Task[]> { return (await this.store.listTasks(id)).filter(task => task.state === 'done' && !task.build); }
  async #last(id: string): Promise<ReleaseState | undefined> {
    if (this.#state.has(id)) return this.#state.get(id);
    try { const state = JSON.parse(await readFile(this.#file(id), 'utf8')) as ReleaseState; return state.running ? { ...state, running: false, ok: false, result: 'Foreman restarted while this release was running.' } : state; } catch { return undefined; }
  }
  async view(id: string) {
    const project = await this.store.getProject(id);
    let made = this.#made.get(id); if (!made) try { made = JSON.parse(await readFile(this.#file(id).replace('release.json', 'export.json'), 'utf8')); if (made!.running) made = { ...made!, running: false, ok: false, result: 'Foreman restarted while this was being made.' }; } catch {}
    return { exports: (project.exports ?? []).map(item => item.name), made, base: project.base, command: Boolean(project.release?.trim()), next_build: await nextBuild(project.repo, project.base), waiting: await this.#waiting(id), state: await this.#last(id) };
  }
  async start(id: string, notes = ''): Promise<ReleaseState> {
    if (this.alive) throw new ForemanError('A release is already being cut.', 409);
    const project = await this.store.getProject(id);
    if (!project.release?.trim()) throw new ForemanError('Set a release command in Project settings first.', 409);
    if (!project.base) throw new ForemanError('Set the base branch in Project settings first.', 409);
    const state: ReleaseState = { running: true, since: new Date().toISOString(), build: '', tasks: [], output: 'Getting a clean copy of ' + project.base + '…' };
    this.#state.set(id, state); this.#stopped = false;
    await writeFile(this.#file(id), JSON.stringify(state, null, 2)).catch(() => {}); // so a restart mid-release is reported, not forgotten
    void this.#run(id, state, notes).catch(error => { state.running = false; state.ok = false; state.result = (error as Error).message; }).finally(() => writeFile(this.#file(id), JSON.stringify(state, null, 2)).catch(() => {}));
    return state;
  }
  async #run(id: string, state: ReleaseState, notes: string) {
    const project = await this.store.getProject(id), base = project.base!;
    const settings = await this.store.readSettings();
    const copy = join(resolve(settings.worker?.worktree_root ?? join(homedir(), 'Development/foreman-worktrees')), id, '_release');
    try { await stat(copy); } catch { await git(project.repo, ['worktree', 'add', '-B', `foreman/release-${id}`, copy, `refs/remotes/origin/${base}`], signal()); }
    await git(copy, ['fetch', 'origin', base], signal());
    // A release that failed after its version commit is left as it is, so the command can pick up where it stopped.
    const resuming = (await git(copy, ['rev-list', '--count', 'FETCH_HEAD..HEAD'], signal())) !== '0';
    if (!resuming) await git(copy, ['reset', '--hard', 'FETCH_HEAD'], signal());
    const before = await buildNumber(copy, 'FETCH_HEAD', signal());
    state.build = before === undefined ? '' : String(before + 1);
    state.tasks = (await this.#waiting(id)).map(task => task.id);
    const notesFile = join(this.store.root, 'projects', id, 'release-notes.md');
    await writeFile(notesFile, notes.trim() + '\n');
    await shareFiles(project, copy);
    state.output = '';
    const child = spawn('/bin/sh', ['-c', project.release!], { cwd: await workdir(copy, project.subdir), env: { ...subscriptionEnvironment(), GIT_TERMINAL_PROMPT: '0', FOREMAN_NOTES: notesFile, FOREMAN_BUILD: state.build, FOREMAN_RESUME: resuming ? '1' : '' }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.#pid = child.pid;
    let buffer = '';
    const output = (chunk: string) => { buffer = (buffer + chunk).slice(-262144); state.output = stripVTControlCharacters(buffer).replace(/\r\n?/g, '\n').split('\n').slice(-300).join('\n'); };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8'); child.stdout.on('data', output); child.stderr.on('data', output); child.on('error', error => output(error.message));
    const code = await new Promise<number | null>(done => child.once('close', done));
    this.#pid = undefined;
    if (code !== 0) { state.running = false; state.ok = false; state.result = this.#stopped ? 'You stopped this release.' : state.output.split('\n').filter(Boolean).at(-1) ?? 'The release command failed.'; return; }
    const built = await buildNumber(copy, 'HEAD', signal());
    state.commit = await git(copy, ['rev-parse', 'HEAD'], signal());
    if (built !== undefined) state.build = String(built);
    const problems: string[] = [];
    if ((await git(copy, ['rev-list', '--count', 'FETCH_HEAD..HEAD'], signal())) !== '0') {
      try { await git(copy, ['push', 'origin', `HEAD:refs/heads/${base}`], signal()); } catch { problems.push(`The release's version commit could not be pushed to ${base}; it is kept in Foreman's release copy.`); }
    }
    let tickets = 0;
    for (const taskId of state.tasks) {
      await this.store.updateTask(taskId, task => ({ ...task, build: state.build || undefined }));
      const task = await this.store.getTask(taskId);
      if (!task.jira_key) continue;
      try { await this.jira.syncDone(taskId, state.build); tickets++; } catch { problems.push(`${task.jira_key} could not be updated in Jira.`); }
    }
    state.running = false; state.ok = true;
    state.result = [`Build ${state.build || '(number unknown)'} went out with ${state.tasks.length} task${state.tasks.length === 1 ? '' : 's'}; ${tickets} Jira ticket${tickets === 1 ? '' : 's'} updated.`, ...problems].join(' ');
  }
  /** Make one of the project's shareable files from the base branch as it is now. */
  async make(id: string, name: string): Promise<ReleaseState> {
    if (this.alive) throw new ForemanError('Wait for the release or the file being made to finish first.', 409);
    const project = await this.store.getProject(id), item = project.exports?.find(entry => entry.name === name);
    if (!item) throw new ForemanError('That is not set up in Project settings.', 404);
    if (!project.base) throw new ForemanError('Set the base branch in Project settings first.', 409);
    const state: ReleaseState = { running: true, since: new Date().toISOString(), build: '', tasks: [], output: 'Getting the code ready…', name };
    this.#made.set(id, state); this.#stopped = false;
    const record = () => writeFile(this.#file(id).replace('release.json', 'export.json'), JSON.stringify(state, null, 2)).catch(() => {});
    await record();
    void (async () => {
      const settings = await this.store.readSettings();
      const copy = join(resolve(settings.worker?.worktree_root ?? join(homedir(), 'Development/foreman-worktrees')), id, '_release');
      try { await stat(copy); } catch { await git(project.repo, ['worktree', 'add', '-B', `foreman/release-${id}`, copy, `refs/remotes/origin/${project.base}`], signal()); }
      // Built from the base branch as it is now; a release that stopped after its version commit is left alone.
      await git(copy, ['fetch', 'origin', project.base!], signal());
      if ((await git(copy, ['rev-list', '--count', 'FETCH_HEAD..HEAD'], signal())) === '0') await git(copy, ['reset', '--hard', 'FETCH_HEAD'], signal());
      const build = await buildNumber(copy, 'HEAD', signal()); state.build = build === undefined ? '' : String(build);
      await shareFiles(project, copy);
      state.output = '';
      const cwd = await workdir(copy, project.subdir);
      const child = spawn('/bin/sh', ['-c', item.command], { cwd, env: { ...subscriptionEnvironment(), GIT_TERMINAL_PROMPT: '0', FOREMAN_BUILD: state.build }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      this.#pid = child.pid;
      let buffer = '';
      const output = (chunk: string) => { buffer = (buffer + chunk).slice(-262144); state.output = stripVTControlCharacters(buffer).replace(/\r\n?/g, '\n').split('\n').slice(-300).join('\n'); };
      child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8'); child.stdout.on('data', output); child.stderr.on('data', output); child.on('error', error => output(error.message));
      const code = await new Promise<number | null>(done => child.once('close', done));
      this.#pid = undefined; state.running = false;
      if (code !== 0) { state.ok = false; state.result = this.#stopped ? 'You stopped this.' : state.output.split('\n').filter(Boolean).at(-1) ?? 'The command failed.'; return; }
      // The file may carry the build number in its name: accept the configured path or the last line the command printed.
      const printed = state.output.split('\n').map(line => line.trim()).filter(Boolean).at(-1) ?? '';
      for (const candidate of [resolve(cwd, item.file), resolve(cwd, printed)]) {
        try { const info = await stat(candidate); if (info.isFile() && candidate.startsWith(copy)) { state.file = candidate; state.ok = true; await writeFile(this.#filesPath(id), JSON.stringify([...(await this.#files(id)).filter(entry => entry.file !== candidate), { name, file: candidate, build: state.build, at: new Date().toISOString() }], null, 2)).catch(() => {}); this.#sizes.delete(id); state.result = `Made ${candidate.split('/').at(-1)} (${Math.max(1, Math.round(info.size / 1048576))} MB) from build ${state.build || 'unknown'}.`; return; } } catch {}
      }
      state.ok = false; state.result = `The command finished but ${item.file} was not there.`;
    })().catch(error => { state.running = false; state.ok = false; state.result = (error as Error).message; }).finally(record);
    return state;
  }
  /** Show the made file in Finder on this Mac. */
  async reveal(id: string, wanted?: string) {
    const file = wanted ? (await this.#files(id)).find(entry => entry.file === wanted)?.file : (await this.view(id)).made?.file;
    if (!file) throw new ForemanError('There is no file to show yet.', 404);
    try { await stat(file); } catch { throw new ForemanError('That file is no longer on disk. Make it again.', 404); }
    spawn('/usr/bin/open', ['-R', file], { detached: true, stdio: 'ignore' }).unref();
    return { file };
  }
  async stop() { this.#stopped = true; if (this.#pid) try { process.kill(-this.#pid, 'SIGTERM'); } catch {} }
  async close() { await this.stop(); }
}
