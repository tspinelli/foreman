import { spawn } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import { homedir } from 'node:os';
import { join, resolve, relative } from 'node:path';
import { readFile, stat, rm, realpath } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ForemanError } from '../core/index.ts';
import type { ForemanStore, Task } from '../core/index.ts';
import { atomicWrite, safePath } from '../core/files.ts';
import { shareFiles } from '../core/shared.ts';
import { git, workdir, buildNumber, nextBuild, ensureWorktree } from './git.ts';
import { subscriptionEnvironment, processGroupAlive } from './runner.ts';
import { heldCommand, ownsCommand, stopCommand } from './command.ts';
import type { Jira } from '../integrations/jira.ts';

export interface ReleaseState { running: boolean; since: string; build: string; tasks: string[]; output: string; ok?: boolean; result?: string; commit?: string; name?: string; file?: string; pid?: number; identity?: string; commits?: Record<string, string> }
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
  #starting = false;
  #startup?: Promise<void>;
  #recovering?: Promise<void>;
  #jobs = new Set<Promise<void>>();
  #recovered = new Set<ReleaseState>();
  #controller = new AbortController();
  #signal() { return AbortSignal.any([signal(), this.#controller.signal]); }
  #checkStopped() { if (this.#stopped) throw new Error('You stopped this.'); }
  #record(id: string, state: ReleaseState, made = false) { return this.#file(id, made ? 'export.json' : 'release.json').then(file => atomicWrite(file, JSON.stringify(state, null, 2))); }
  #track(job: Promise<void>) { this.#jobs.add(job); void job.finally(() => this.#jobs.delete(job)); }
  #filesPath(id: string) { return this.#file(id, 'made-files.json'); }
  async #files(id: string): Promise<MadeFile[]> { try { return JSON.parse(await readFile(await this.#filesPath(id), 'utf8')); } catch { return []; } }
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
    const project = await this.store.getProject(id), copy = await this.#copy(id);
    await ensureWorktree(project, { worktree: copy, branch: `foreman/release-${id}` } as Task, signal());
    const root = await realpath(copy);
    await rm(await safePath(root, relative(root, item.file)), { force: true });
    await atomicWrite(await this.#filesPath(id), JSON.stringify(files.filter(entry => entry.file !== file), null, 2));
    this.#sizes.delete(id);
    return this.storage(id);
  }
  /** Remove Foreman's release copy (and every file made inside it). It is rebuilt the next time it is needed. */
  async removeCopy(id: string) {
    if (this.alive) throw new ForemanError('Wait for the release or the file being made to finish first.', 409);
    this.#starting = true;
    try {
    await this.#recover();
    if ([...this.#state.values(), ...this.#made.values()].some(state => state.running)) throw new ForemanError('Wait for the release or the file being made to finish first.', 409);
    const project = await this.store.getProject(id), copy = await this.#copy(id);
    try { await stat(copy); } catch { return this.storage(id); }
    await ensureWorktree(project, { worktree: copy, branch: `foreman/release-${id}` } as Task, signal());
    if (project.base) {
      const ahead = await git(copy, ['rev-list', '--count', `refs/remotes/origin/${project.base}..HEAD`], signal());
      if (ahead !== '0') throw new ForemanError("The release copy holds a version commit that was never pushed (a release stopped part-way). Finish or retry that release first, so the commit isn't lost.", 409);
    }
    try { await git(project.repo, ['worktree', 'remove', '--force', copy], signal()); }
    catch { await rm(copy, { recursive: true, force: true }); await git(project.repo, ['worktree', 'prune'], signal()).catch(() => {}); } // a copy git no longer knows about is still Foreman's to remove
    await atomicWrite(await this.#filesPath(id), '[]'); this.#sizes.delete(id);
    return this.storage(id);
    } finally { this.#starting = false; }
  }
  #pid?: number;
  #stopped = false;
  readonly store: ForemanStore; readonly jira: Jira;
  constructor(store: ForemanStore, jira: Jira) { this.store = store; this.jira = jira; }
  #file(id: string, name = 'release.json') { return this.store.path('projects', id, name); }
  get alive() { return this.#starting || [...this.#state.values(), ...this.#made.values()].some(state => state.running); }
  async #waiting(id: string): Promise<Task[]> { return (await this.store.listTasks(id)).filter(task => task.kind !== 'research' && task.state === 'done' && !task.build); }
  #recover(): Promise<void> {
    return this.#recovering ??= this.#load().finally(() => { this.#recovering = undefined; });
  }
  async #load() {
    for (const project of await this.store.listProjects()) for (const [map, made] of [[this.#state, false], [this.#made, true]] as const) {
      let state = map.get(project.id);
      if (!state) {
        try { state = JSON.parse(await readFile(await this.#file(project.id, made ? 'export.json' : 'release.json'), 'utf8')); } catch { continue; }
        map.set(project.id, state!);
        if (state!.running) this.#recovered.add(state!);
      }
      if (!state!.running || !this.#recovered.has(state!)) continue;
      const owned = await ownsCommand(state!.pid, state!.identity);
      if (owned) state!.result = 'Still running from before Foreman restarted';
      else if (owned === undefined) {
        // If the OS will not identify it, keep the slot reserved rather than risk a second upload.
        state!.result = 'Still running from before Foreman restarted. Foreman could not check the command identity.';
      } else {
        state!.running = false; state!.ok = false; state!.result = 'Foreman restarted while this was running. The command has stopped; check the result before retrying.';
      }
      await this.#record(project.id, state!, made);
    }
  }
  async view(id: string) {
    const project = await this.store.getProject(id);
    await this.#recover();
    const tasks = await this.store.listTasks(id);
    return { exports: (project.exports ?? []).map(item => item.name), made: this.#made.get(id), base: project.base, command: Boolean(project.release?.trim()), next_build: await nextBuild(project.repo, project.base), waiting: tasks.filter(task => task.kind !== 'research' && task.state === 'done' && !task.build), jira_pending: tasks.filter(task => task.jira_pending), state: this.#state.get(id) };
  }
  async start(id: string, notes = ''): Promise<ReleaseState> {
    if (this.alive) throw new ForemanError('A release is already being cut.', 409);
    this.#starting = true; this.#stopped = false; this.#controller = new AbortController();
    let started!: () => void; this.#startup = new Promise(done => { started = done; });
    try {
    await this.#recover();
    if ([...this.#state.values(), ...this.#made.values()].some(state => state.running)) throw new ForemanError('A release is already being cut.', 409);
    const project = await this.store.getProject(id);
    if (!project.release?.trim()) throw new ForemanError('Set a release command in Project settings first.', 409);
    if (!project.base) throw new ForemanError('Set the base branch in Project settings first.', 409);
    const previous = this.#state.get(id);
    const tasks = previous && !previous.ok && previous.commits ? previous.tasks : (await this.#waiting(id)).map(task => task.id);
    const commits: Record<string, string> = previous && !previous.ok && previous.commits ? { ...previous.commits } : {};
    for (const taskId of tasks) if (!(previous && !previous.ok && previous.commits)) {
      const task = await this.store.getTask(taskId);
      if (task.landed_commit) commits[taskId] = task.landed_commit;
      else if (task.branch) try { commits[taskId] = await git(project.repo, ['rev-parse', '--verify', `refs/heads/${task.branch}^{commit}`], signal()); } catch {}
    }
    const state: ReleaseState = { running: true, since: new Date().toISOString(), build: '', tasks, commits, output: 'Getting a clean copy of ' + project.base + '…' };
    this.#checkStopped();
    await atomicWrite(await this.#file(id), JSON.stringify(state, null, 2)); // reserve durably before running the command
    this.#state.set(id, state);
    this.#track(this.#run(id, state, notes).catch(error => { state.running = false; state.ok = false; state.result = (error as Error).message; }).finally(async () => { this.#pid = undefined; try { await atomicWrite(await this.#file(id), JSON.stringify(state, null, 2)); } catch {} }));
    return state;
    } finally { this.#starting = false; started(); this.#startup = undefined; }
  }
  async #run(id: string, state: ReleaseState, notes: string) {
    const project = await this.store.getProject(id), base = project.base!;
    const settings = await this.store.readSettings();
    const copy = join(resolve(settings.worker?.worktree_root ?? join(homedir(), 'Development/foreman-worktrees')), id, '_release');
    await ensureWorktree(project, { worktree: copy, branch: `foreman/release-${id}`, base: `refs/remotes/origin/${base}` } as Task, this.#signal());
    await git(copy, ['fetch', 'origin', base], this.#signal());
    // A release that failed after its version commit is left as it is, so the command can pick up where it stopped.
    const resuming = (await git(copy, ['rev-list', '--count', 'FETCH_HEAD..HEAD'], this.#signal())) !== '0';
    if (!resuming) await git(copy, ['reset', '--hard', 'FETCH_HEAD'], this.#signal());
    const before = await buildNumber(copy, 'FETCH_HEAD', this.#signal());
    state.build = before === undefined ? '' : String(before + 1);
    const notesFile = await this.#file(id, 'release-notes.md');
    await atomicWrite(notesFile, notes.trim() + '\n');
    await shareFiles(project, copy);
    state.output = '';
    this.#checkStopped();
    const cwd = await workdir(copy, project.subdir); this.#checkStopped();
    const child = heldCommand(project.release!, cwd, { ...subscriptionEnvironment(), GIT_TERMINAL_PROMPT: '0', FOREMAN_NOTES: notesFile, FOREMAN_BUILD: state.build, FOREMAN_RESUME: resuming ? '1' : '' });
    this.#pid = child.pid;
    let buffer = '';
    const output = (chunk: string) => { buffer = (buffer + chunk).slice(-262144); state.output = stripVTControlCharacters(buffer).replace(/\r\n?/g, '\n').split('\n').slice(-300).join('\n'); };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8'); child.stdout.on('data', output); child.stderr.on('data', output); child.on('error', error => output(error.message));
    const closed = new Promise<number | null>(done => child.once('close', done));
    state.pid = child.pid; state.identity = child.identity;
    try { await this.#record(id, state); this.#checkStopped(); child.stdin.end('start\n'); }
    catch (error) { child.stdin.destroy(); if (child.pid) await stopCommand(child.pid); await closed; throw error; }
    const code = await closed;
    this.#pid = undefined;
    if (code !== 0 || this.#stopped) { state.running = false; state.ok = false; state.result = this.#stopped ? 'You stopped this release.' : state.output.split('\n').filter(Boolean).at(-1) ?? 'The release command failed.'; return; }
    const built = await buildNumber(copy, 'HEAD', signal());
    state.commit = await git(copy, ['rev-parse', 'HEAD'], signal());
    if (built !== undefined) state.build = String(built);
    const problems: string[] = [];
    if ((await git(copy, ['rev-list', '--count', 'FETCH_HEAD..HEAD'], signal())) !== '0') {
      try { await git(copy, ['push', 'origin', `HEAD:refs/heads/${base}`], signal()); } catch { problems.push(`The release's version commit could not be pushed to ${base}; it is kept in Foreman's release copy.`); }
    }
    let tickets = 0, shipped = 0;
    for (const taskId of state.tasks) {
      const commit = state.commits?.[taskId];
      if (!commit) continue;
      try { await git(copy, ['merge-base', '--is-ancestor', commit, state.commit!], signal()); } catch { continue; }
      shipped++;
      await this.store.updateTask(taskId, task => ({ ...task, build: state.build || undefined }));
      const task = await this.store.getTask(taskId);
      if (!task.jira_key) continue;
      try { await this.jira.syncDone(taskId, state.build); tickets++; } catch (error) {
        const reason = (error as Error).message;
        await this.store.updateTask(taskId, task => ({ ...task, jira_pending: { build: state.build, reason } }));
        problems.push(`${task.jira_key}: Jira update pending. ${reason}`);
      }
    }
    state.running = false; state.ok = true;
    state.result = [`Build ${state.build || '(number unknown)'} went out with ${shipped} task${shipped === 1 ? '' : 's'}; ${tickets} Jira ticket${tickets === 1 ? '' : 's'} updated.`, ...problems].join(' ');
  }
  /** Make one of the project's shareable files from the base branch as it is now. */
  async make(id: string, name: string): Promise<ReleaseState> {
    if (this.alive) throw new ForemanError('Wait for the release or the file being made to finish first.', 409);
    this.#starting = true; this.#stopped = false; this.#controller = new AbortController();
    let started!: () => void; this.#startup = new Promise(done => { started = done; });
    try {
    await this.#recover();
    if ([...this.#state.values(), ...this.#made.values()].some(state => state.running)) throw new ForemanError('Wait for the release or the file being made to finish first.', 409);
    const project = await this.store.getProject(id), item = project.exports?.find(entry => entry.name === name);
    if (!item) throw new ForemanError('That is not set up in Project settings.', 404);
    if (!project.base) throw new ForemanError('Set the base branch in Project settings first.', 409);
    const state: ReleaseState = { running: true, since: new Date().toISOString(), build: '', tasks: [], output: 'Getting the code ready…', name };
    const record = async () => atomicWrite(await this.#file(id, 'export.json'), JSON.stringify(state, null, 2));
    this.#checkStopped();
    await record();
    this.#made.set(id, state);
    this.#track((async () => {
      const settings = await this.store.readSettings();
      const copy = join(resolve(settings.worker?.worktree_root ?? join(homedir(), 'Development/foreman-worktrees')), id, '_release');
      await ensureWorktree(project, { worktree: copy, branch: `foreman/release-${id}`, base: `refs/remotes/origin/${project.base}` } as Task, this.#signal());
      // Built from the base branch as it is now; a release that stopped after its version commit is left alone.
      await git(copy, ['fetch', 'origin', project.base!], this.#signal());
      if ((await git(copy, ['rev-list', '--count', 'FETCH_HEAD..HEAD'], this.#signal())) === '0') await git(copy, ['reset', '--hard', 'FETCH_HEAD'], this.#signal());
      const build = await buildNumber(copy, 'HEAD', this.#signal()); state.build = build === undefined ? '' : String(build);
      await shareFiles(project, copy);
      state.output = '';
      const cwd = await workdir(copy, project.subdir);
      this.#checkStopped();
      const child = heldCommand(item.command, cwd, { ...subscriptionEnvironment(), GIT_TERMINAL_PROMPT: '0', FOREMAN_BUILD: state.build });
      this.#pid = child.pid;
      let buffer = '';
      const output = (chunk: string) => { buffer = (buffer + chunk).slice(-262144); state.output = stripVTControlCharacters(buffer).replace(/\r\n?/g, '\n').split('\n').slice(-300).join('\n'); };
      child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8'); child.stdout.on('data', output); child.stderr.on('data', output); child.on('error', error => output(error.message));
      const closed = new Promise<number | null>(done => child.once('close', done));
      state.pid = child.pid; state.identity = child.identity;
      try { await record(); this.#checkStopped(); child.stdin.end('start\n'); }
      catch (error) { child.stdin.destroy(); if (child.pid) await stopCommand(child.pid); await closed; throw error; }
      const code = await closed;
      this.#pid = undefined; state.running = false;
      if (code !== 0 || this.#stopped) { state.ok = false; state.result = this.#stopped ? 'You stopped this.' : state.output.split('\n').filter(Boolean).at(-1) ?? 'The command failed.'; return; }
      // The file may carry the build number in its name: accept the configured path or the last line the command printed.
      const printed = state.output.split('\n').map(line => line.trim()).filter(Boolean).at(-1) ?? '';
      const root = await realpath(copy);
      for (const candidate of [resolve(cwd, item.file), resolve(cwd, printed)]) {
        try { await safePath(root, relative(root, candidate)); const info = await stat(candidate); if (info.isFile()) { state.file = candidate; state.ok = true; await atomicWrite(await this.#filesPath(id), JSON.stringify([...(await this.#files(id)).filter(entry => entry.file !== candidate), { name, file: candidate, build: state.build, at: new Date().toISOString() }], null, 2)).catch(() => {}); this.#sizes.delete(id); state.result = `Made ${candidate.split('/').at(-1)} (${Math.max(1, Math.round(info.size / 1048576))} MB) from build ${state.build || 'unknown'}.`; return; } } catch {}
      }
      state.ok = false; state.result = `The command finished but ${item.file} was not there.`;
    })().catch(error => { state.running = false; state.ok = false; state.result = (error as Error).message; }).finally(() => { this.#pid = undefined; return record().catch(() => {}); }));
    return state;
    } finally { this.#starting = false; started(); this.#startup = undefined; }
  }
  /** Show the made file in Finder on this Mac. */
  async reveal(id: string, wanted?: string) {
    const file = wanted ? (await this.#files(id)).find(entry => entry.file === wanted)?.file : (await this.view(id)).made?.file;
    if (!file) throw new ForemanError('There is no file to show yet.', 404);
    try { await stat(file); } catch { throw new ForemanError('That file is no longer on disk. Make it again.', 404); }
    spawn('/usr/bin/open', ['-R', file], { detached: true, stdio: 'ignore' }).unref();
    return { file };
  }
  async stop() {
    this.#stopped = true; this.#controller.abort(new Error('You stopped this.'));
    await this.#startup;
    await this.#recover();
    for (const [map, made] of [[this.#state, false], [this.#made, true]] as const) for (const [id, state] of map) if (state.running && this.#recovered.has(state)) {
      if (await ownsCommand(state.pid, state.identity)) await stopCommand(state.pid!);
      else if (state.pid && processGroupAlive(state.pid)) throw new ForemanError('Foreman could not verify this command. It is still running.', 409);
      state.running = false; state.ok = false; state.result = 'You stopped this.'; await this.#record(id, state, made);
    }
    if (this.#pid) await stopCommand(this.#pid);
    await Promise.all(this.#jobs);
  }
  async close() { await this.stop(); }
}
