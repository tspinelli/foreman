import { spawn } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { readFile, writeFile, stat } from 'node:fs/promises';
import { ForemanError } from '../core/index.ts';
import type { ForemanStore, Task } from '../core/index.ts';
import { shareFiles } from '../core/shared.ts';
import { git, workdir, buildNumber, nextBuild } from './git.ts';
import { subscriptionEnvironment } from './runner.ts';
import type { Jira } from '../integrations/jira.ts';

export interface ReleaseState { running: boolean; since: string; build: string; tasks: string[]; output: string; ok?: boolean; result?: string }
const signal = () => AbortSignal.timeout(120000);

/** Cuts one release at a time: runs the project's release command in Foreman's own copy of the base branch. */
export class ReleaseManager {
  #state = new Map<string, ReleaseState>();
  #pid?: number;
  #stopped = false;
  readonly store: ForemanStore; readonly jira: Jira;
  constructor(store: ForemanStore, jira: Jira) { this.store = store; this.jira = jira; }
  #file(id: string) { return join(this.store.root, 'projects', id, 'release.json'); }
  get alive() { return [...this.#state.values()].some(state => state.running); }
  async #waiting(id: string): Promise<Task[]> { return (await this.store.listTasks(id)).filter(task => task.state === 'done' && !task.build); }
  async #last(id: string): Promise<ReleaseState | undefined> {
    if (this.#state.has(id)) return this.#state.get(id);
    try { const state = JSON.parse(await readFile(this.#file(id), 'utf8')) as ReleaseState; return state.running ? { ...state, running: false, ok: false, result: 'Foreman restarted while this release was running.' } : state; } catch { return undefined; }
  }
  async view(id: string) {
    const project = await this.store.getProject(id);
    return { command: Boolean(project.release?.trim()), next_build: await nextBuild(project.repo, project.base), waiting: await this.#waiting(id), state: await this.#last(id) };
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
  async stop() { this.#stopped = true; if (this.#pid) try { process.kill(-this.#pid, 'SIGTERM'); } catch {} }
  async close() { await this.stop(); }
}
