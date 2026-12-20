import { preflight, environmentFailure, noteEnvironment } from './environment.ts';
import { appStoreRelease, releasedBuilds, releaseOutputStage, releaseProgress } from './release-stages.ts';
import { checkSuite, reportSuiteFailure } from './suite-check.ts';
import { featuresFor, featureFinish, waitingForBase } from '../core/features.ts';
import { withHeavy } from './machine.ts';
import { setReleasePhase } from './scheduler-admission.ts';
import { markBuildPid, type BuildRelease } from './build-queue.ts';
import { keepLocalBase } from './local-base.ts';
import { folderBytes, registerReleaseCleanup, releaseLeftovers, removeCopy, sweep } from './cleanup.ts';
import { spawn } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import { homedir } from 'node:os';
import { join, resolve, relative } from 'node:path';
import { readFile, statfs, stat, rm, realpath } from 'node:fs/promises';
import { ForemanError } from '../core/index.ts';
import type { ForemanStore, Project, Task } from '../core/index.ts';
import { atomicWrite, safePath } from '../core/files.ts';
import { referenceFailure, startReferenceGuard } from './references.ts';
import { shareFiles } from '../core/shared.ts';
import { git, workdir, buildNumber, nextBuild, ensureWorktree, featureHead } from './git.ts';
import { clearStalePods, staleLocalSpecs } from './pods.ts';
import { inspectPreparation } from './preparation.ts';
import { androidConnection, androidReleaseReadiness, androidSource, playNotesLimit, runAndroidRelease } from './release-android.ts';
import type { AndroidReleaseConnection } from '../core/settings.ts';
import { subscriptionEnvironment, processGroupAlive } from './runner.ts';
import { jobScope, trackJob } from './job-needs.ts';
import { heldCommand, ownsCommand, stopCommand } from './command.ts';
import type { Jira } from '../integrations/jira.ts';
import { noteLines, notesEntry, notesProblems } from '../ui/release-notes-file.js';
import { commitNotesFile, readNotesFile, writeNotesFile } from './release-notes-file.ts';

interface EarlierBuild { build: string; at: string; tasks: string[] }
export interface ReleaseState {
  android?: { version: string; app: string; code?: number; artifact?: { code: number; version: string }; play?: 'uploaded' | 'draft' | 'failed' | 'skipped' };
  output_stage?: number;
  stage_at?: Record<number, string>;
  earlier_builds?: EarlierBuild[];
  branch?: string;
  feature?: string;
  tip?: string;
  tickets?: string[];
  cleanup_error?: string;
  disk_used?: number;
  running: boolean;
  since: string;
  command_started?: string;
  command_finished?: string;
  command_succeeded?: boolean;
  build: string;
  sent_build?: string;
  build_note?: string;
  pods_retry?: string;
  notes?: string;
  notes_file?: string;
  tasks: string[];
  carried?: string[];
  skipped?: { id: string; reason: 'no-commit' | 'not-in-release' }[];
  output: string;
  ok?: boolean;
  unpushed?: string;
  finished?: string;
  history?: { build: string; at: string; branch?: string; tip?: string }[];
  result?: string;
  commit?: string;
  name?: string;
  file?: string;
  pid?: number;
  identity?: string;
  commits?: Record<string, string>;
}
const signal = () => AbortSignal.timeout(120000);
function featureResult(state: ReleaseState, hasVersionCommit = true) {
  const destination = state.unpushed
    ? `, but its version commit is not on ${state.branch} yet. Press Push it now before the next build of this feature.`
    : hasVersionCommit ? `. Version commit pushed to ${state.branch}.` : '. The release command made no version commit.';
  return `Feature build ${state.build || '(number unknown)'} of ${state.feature} (${state.branch} at ${state.tip?.slice(0, 8)}) went out${destination} Jira was not updated.${state.build_note ?? ''}`;
}
export interface MadeFile { name: string; file: string; build: string; at: string }
/** Cuts one release at a time in Foreman's own copy of the chosen branch. */
export class ReleaseManager {
  #state = new Map<string, ReleaseState>();
  #feature = new Map<string, ReleaseState>();
  #android = new Map<string, ReleaseState>();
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
  #record(id: string, state: ReleaseState, made = false) { return this.#file(id, made ? 'export.json' : state.android ? 'android-release.json' : state.feature ? 'feature-release.json' : 'release.json').then(file => atomicWrite(file, JSON.stringify(state, null, 2))); }
  #track(job: Promise<void>) { this.#jobs.add(job); void job.finally(() => this.#jobs.delete(job)); }
  #filesPath(id: string) { return this.#file(id, 'made-files.json'); }
  async #files(id: string): Promise<MadeFile[]> { try { return JSON.parse(await readFile(await this.#filesPath(id), 'utf8')); } catch { return []; } }
  async #copy(id: string, feature?: string, android = false) {
    if (android) return this.store.path('cache', 'android-release-copies', id);
    const settings = await this.store.readSettings();
    return join(resolve(settings.worker?.worktree_root ?? join(homedir(), 'Development/foreman-worktrees')), id, feature ? '_feature-release' : '_release');
  }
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
    await ensureWorktree(project, { worktree: copy, branch: `foreman/release-${id}` } as Task, signal(), this.store);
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
    if (this.#running()) throw new ForemanError('Wait for the release or the file being made to finish first.', 409);
    const project = await this.store.getProject(id), copy = await this.#copy(id);
    try { await stat(copy); } catch { return this.storage(id); }
    await ensureWorktree(project, { worktree: copy, branch: `foreman/release-${id}` } as Task, signal(), this.store);
    if (project.base) {
      const ahead = await git(copy, ['rev-list', '--count', `refs/remotes/origin/${project.base}..HEAD`], signal());
      if (ahead !== '0') throw new ForemanError("The release copy holds a version commit that was never pushed (a release stopped part-way). Finish or retry that release first, so the commit isn't lost.", 409);
    }
    await removeCopy(this.store, project, { worktree: copy, branch: `foreman/release-${id}`, force: true, keepBranchUnlessPushed: true });
    await atomicWrite(await this.#filesPath(id), '[]'); this.#sizes.delete(id);
    return this.storage(id);
    } finally { this.#starting = false; }
  }
  #pid?: number;
  #stopped = false;
  readonly store: ForemanStore; readonly jira: Jira;
  constructor(store: ForemanStore, jira: Jira) { this.store = store; this.jira = jira;
    registerReleaseCleanup(store, (id, options) => this.cleanLeftovers(id, options), () => this.alive);
  }
  async #clean(id: string, state: ReleaseState, options: { cache: boolean; cacheOnly?: boolean }) {
    try {
      const removed = await releaseLeftovers(this.store, await this.store.getProject(id), await this.#copy(id), options);
      delete state.cleanup_error; this.#sizes.delete(id); return removed;
    } catch (error) { state.cleanup_error = (error as Error).message; return []; }
  }
  async #finishCleanup(id: string, state: ReleaseState, cache: boolean) {
    const removed = await this.#clean(id, state, { cache });
    if (process.env.FOREMAN_WORKER !== 'off') {
      const freed = removed.reduce((sum, entry) => sum + entry.bytes, 0);
      this.#track(sweep(this.store, id, undefined, { [id]: freed }).then(() => {}).catch(error => { this.store.changes.emit('warning', (error as Error).message); }));
    }
  }
  async cleanLeftovers(id: string, options: { cache: boolean; cacheOnly?: boolean }) {
    if (this.alive) throw new ForemanError('Wait for the release or file being made to finish.', 409);
    this.#starting = true;
    try {
      await this.#recover();
      const state = this.#state.get(id);
      if (this.#running() || !state?.ok || state.unpushed) throw new ForemanError('Finish the release and push its version commit first.', 409);
      const removed = await this.#clean(id, state, options);
      await this.#record(id, state);
      if (state.cleanup_error) throw new Error(state.cleanup_error);
      return removed;
    } finally { this.#starting = false; }
  }
  #file(id: string, name = 'release.json') { return this.store.path('projects', id, name); }
  #running() { return [this.#state, this.#made, this.#feature, this.#android].some(map => [...map.values()].some(state => state.running)); }
  runningBuild(id: string) {
    for (const [map, anchor] of [[this.#state, 'release-status'], [this.#feature, 'feature-release-status'], [this.#android, 'android-release-status']] as const) {
      const state = map.get(id);
      if (state?.running) return { project: id, build: state.build, at: state.since, anchor };
    }
  }
  get alive() { return this.#starting || this.#running(); }
  async #waiting(id: string): Promise<Task[]> { return waitingForBase(await this.store.listTasks(id)); }
  #recover(): Promise<void> {
    return this.#recovering ??= this.#load().finally(() => { this.#recovering = undefined; });
  }
  async #load() {
    for (const project of await this.store.listProjects()) for (const [map, made] of [[this.#state, false], [this.#made, true], [this.#feature, false], [this.#android, false]] as const) {
      let state = map.get(project.id);
      if (!state) {
        try { state = JSON.parse(await readFile(await this.#file(project.id, made ? 'export.json' : map === this.#android ? 'android-release.json' : map === this.#feature ? 'feature-release.json' : 'release.json'), 'utf8')); } catch { continue; }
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
  // Keep the highest sent number even when a later cut fails or an older record has no sent_build.
  #sentBuild(state?: ReleaseState) {
    const builds = [state?.sent_build, state?.ok ? state.build : undefined].filter(build => build !== undefined && /^\d+$/.test(build)).map(Number);
    return builds.length ? Math.max(...builds) : undefined;
  }
  #buildFloor(id: string) {
    const base = this.#sentBuild(this.#state.get(id)), feature = this.#sentBuild(this.#feature.get(id));
    return base === undefined ? feature : feature === undefined ? base : Math.max(base, feature);
  }
  async nextBuild(id: string) {
    const project = await this.store.getProject(id);
    const fromBase = await nextBuild(project.repo, project.base, project.subdir);
    await this.#recover();
    const recorded = this.#buildFloor(id);
    return recorded === undefined ? fromBase : String(Math.max(Number(fromBase) || 0, recorded + 1));
  }
  async #push(project: Project, copy: string, base: string) {
    const push = () => jobScope.run({ store: this.store, project: project.id, kind: 'push', rank: 0, resource: project.repo + ':' + base },
      () => git(copy, ['push', 'origin', `HEAD:refs/heads/${base}`], this.#signal(), 120000));
    try { await push(); }
    catch (first) {
      try {
        await git(copy, ['fetch', 'origin', base], this.#signal());
        try { await git(copy, ['rebase', 'FETCH_HEAD'], this.#signal()); }
        catch (error) { await git(copy, ['rebase', '--abort'], this.#signal()).catch(() => {}); throw error; }
        await push();
      } catch (error) { throw new Error(`Initial push: ${(first as Error).message}\nRetry: ${(error as Error).message}`); }
    }
    return git(copy, ['rev-parse', 'HEAD'], this.#signal());
  }
  async pushNow(id: string, feature?: string, android = false) {
    if (this.alive) throw new ForemanError('Wait for the release or the file being made to finish first.', 409);
    this.#starting = true; this.#controller = new AbortController();
    try {
      await this.#recover();
      if (this.#running()) throw new ForemanError('Wait for the release or the file being made to finish first.', 409);
      const state = (android ? this.#android : feature ? this.#feature : this.#state).get(id);
      if (!state?.unpushed || (feature && feature !== state.branch)) throw new ForemanError('There is no version commit waiting to be pushed.', 409);
      const project = await this.store.getProject(id), copy = await this.#copy(id, feature, android);
      const branch = android ? state.branch : feature || project.base;
      if (!branch) throw new ForemanError('Set the base branch in Project settings first.', 409);
      try {
        await ensureWorktree(project, { worktree: copy, branch: `foreman/${android ? 'android-' : feature ? 'feature-' : ''}release-${id}` } as Task, this.#signal(), this.store);
        state.commit = await this.#push(project, copy, branch);
        if (!feature) await keepLocalBase(this.store, project, branch, state.commit!, this.#signal()).catch(() => {});
        delete state.unpushed;
        if (feature) state.result = featureResult(state);
        else if (!android && state.ok) await this.#finishCleanup(id, state, project.keep_release_cache === false);
      } catch (error) {
        state.unpushed = (error as Error).message;
        await this.#record(id, state);
        throw new ForemanError(state.unpushed, 409);
      }
      await this.#record(id, state);
      return state;
    } finally { this.#starting = false; }
  }
  async view(id: string) {
    const project = await this.store.getProject(id);
    await this.#recover();
    const tasks = await this.store.listTasks(id);
    const state = this.#state.get(id);
    const appStore = await appStoreRelease(project.release ?? '', resolve(project.repo, project.subdir));
    const tasksById = new Map(tasks.map(task => [task.id, task]));
    const earlier_builds = releasedBuilds(state).map(build => ({ ...build, tasks: build.tasks.map(id => {
      const task = tasksById.get(id);
      return { id, title: task?.title, jira_key: task?.jira_key };
    }) }));
    const feature_state = this.#feature.get(id);
    const comparison = AbortSignal.timeout(5000);
    const features = await Promise.all((await featuresFor(this.store, id))
      .filter(feature => feature.state === 'open' && featureFinish(tasks, feature.branch)?.state !== 'done').map(async feature => {
        if (!project.base) return feature;
        const range = `refs/remotes/origin/${project.base}...refs/remotes/origin/${feature.branch}`;
        const counts = await git(project.repo, ['rev-list', '--left-right', '--count', range], comparison).catch(() => '');
        if (!counts) return feature;
        const [behind, ahead] = counts.split(/\s+/).map(Number);
        return { ...feature, behind, ahead };
      }));
    const android_state = this.#android.get(id);
    return { progress: releaseProgress(appStore, state),
      android_state, android_progress: android_state ? releaseProgress(false, android_state) : undefined,
      feature_progress: feature_state ? releaseProgress(appStore, feature_state) : undefined,
      earlier_builds, exports: (project.exports ?? []).map(item => item.name), made: this.#made.get(id), base: project.base, command: Boolean(project.release?.trim()),
      ...(project.release_notes_file && { notes_file: project.release_notes_file, notes_time_zone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
      next_build: await this.nextBuild(id), feature_state, features, waiting: waitingForBase(tasks), jira_pending: tasks.filter(task => task.jira_pending), state };
  }
  async androidView(id: string, probe = false) {
    await this.#recover();
    const project = await this.store.getProject(id), state = this.#android.get(id);
    const signal = AbortSignal.timeout(45000);
    const ref = await androidSource(project, signal).catch(() => undefined);
    const setup = ref && await androidReleaseReadiness(project, ref, state?.android?.code ?? 0,
      await androidConnection(this.store, id), signal, probe && !this.alive);
    return setup ? { items: setup.items, canCut: setup.canCut, canUpload: setup.canUpload, code: setup.app.code, version: setup.app.version } : null;
  }
  async androidArtifact(id: string) {
    await this.store.getProject(id);
    await this.#recover();
    const artifact = this.#android.get(id)?.android?.artifact;
    if (!artifact) throw new ForemanError('Cut an Android release to make a bundle to download.', 404);
    return { file: await this.#androidFile(id, artifact.code), name: `${id}-android-${artifact.code}.aab` };
  }
  #androidFile(id: string, code: number) { return this.store.path('cache', 'android-releases', id, `${code}.aab`); }
  async start(id: string, notes = '', branch?: string, android = false): Promise<ReleaseState> {
    if (this.alive) throw new ForemanError('A release is already being cut.', 409);
    this.#starting = true; this.#stopped = false; this.#controller = new AbortController();
    let started!: () => void; this.#startup = new Promise(done => { started = done; });
    try {
    await this.#recover();
    if (this.#running()) throw new ForemanError('A release is already being cut.', 409);
    const project = await this.store.getProject(id);
    if (!android && !project.release?.trim()) throw new ForemanError('Set a release command in Project settings first.', 409);
    if (!project.base) throw new ForemanError('Set the base branch in Project settings first.', 409);
    const feature = branch === undefined ? undefined : (await featuresFor(this.store, id)).find(item => item.branch === branch);
    if (branch !== undefined && (feature?.state !== 'open' || branch === project.base ||
        featureFinish(await this.store.listTasks(id), branch)?.state === 'done')) {
      throw new ForemanError('Choose an unfinished feature branch.', 409);
    }
    const notesPath = feature || android ? undefined : project.release_notes_file;
    const problem = notesPath && notesProblems(noteLines(notes))[0];
    if (problem) throw new ForemanError(`This note looks like it names a file or code, which users should not see: “${problem}”. Reword it in the notes box, then Cut again.`, 409);
    const records = android ? this.#android : feature ? this.#feature : this.#state;
    const last = records.get(id);
    if (last?.unpushed && (last.ok || android)) throw new ForemanError(`Build ${last.build}'s version commit is not on ${feature ? last.branch : project.base} yet. Push it first (Push it now on the Release page).`, 409);
    const previous = android ? undefined : feature && !(last?.branch === branch && last?.ok === false) ? undefined : last;
    const waiting = feature || android ? [] : await this.#waiting(id);
    const tasks = previous && !previous.ok && previous.commits ? previous.tasks : waiting.map(task => task.id);
    const commits: Record<string, string> = previous && !previous.ok && previous.commits ? { ...previous.commits } : {};
    for (const taskId of tasks) if (!(previous && !previous.ok && previous.commits)) {
      const task = waiting.find(task => task.id === taskId)!;
      if (task.landed_commit) commits[taskId] = task.landed_commit;
      else if (task.branch) try { commits[taskId] = await git(project.repo, ['rev-parse', '--verify', `refs/heads/${task.branch}^{commit}`], signal()); } catch {}
    }
    const connection = android ? await androidConnection(this.store, id) : undefined;
    const ref = android ? await androidSource(project, this.#signal()) : undefined;
    const setup = ref ? await androidReleaseReadiness(project, ref, last?.android?.code ?? 0, connection, this.#signal()) : undefined;
    if (android && !setup?.canCut) throw new ForemanError(setup?.items.filter(item => !item.ready).map(item => item.detail).join(' ')
      || 'The base branch has no Android app to release.', 409);
    if (setup?.canUpload && [...notes].length > playNotesLimit) throw new ForemanError('Shorten the Android tester notes to 500 characters before cutting.', 409);
    const state: ReleaseState = { running: true, disk_used: previous?.disk_used, since: new Date().toISOString(), build: '', notes: android ? notes : notes.trim(),
      ...(setup && { android: { app: setup.app.app!, version: setup.app.version!, code: last?.android?.code, artifact: last?.android?.artifact } }),
      ...(notesPath && { notes_file: notesPath }),
      branch: feature?.branch ?? project.base, ...(feature ? { feature: feature.name } : {}),
      sent_build: this.#sentBuild(last)?.toString(),
      ...(!feature && !android && { earlier_builds: releasedBuilds(previous) }), tasks, commits, output: 'Getting a clean copy of ' + (feature?.branch ?? project.base) + '…' };
    const history = last?.history ?? (last?.ok && last.finished ? [{ build: last.build, at: last.finished }] : []);
    state.history = history;
    this.#checkStopped();
    await this.#record(id, state); // reserve durably before running the command
    records.set(id, state);
    this.#track(withHeavy(this.store, 'release', 'a release for ' + id, this.#controller.signal, slot => this.#run(id, state, notes, slot, previous, setup, connection), async reason => { state.output = reason; await this.#record(id, state); }).catch(error => {
      noteEnvironment(this.store, 'Release ' + id, error);
      state.running = false; state.ok = false; state.result = (error as Error).message;
    }).finally(async () => {
      setReleasePhase(this.store, undefined);
      state.finished = new Date().toISOString();
      this.#pid = undefined;
      if (state.ok) state.history = [...history, { build: state.build, at: state.finished, ...(state.feature && { branch: state.branch, tip: state.tip }) }].slice(-50);
      try { await this.#record(id, state); } catch { return; }
      if (state.ok && !android) this.store.changes.emit('release', id, state);
    }));
    return state;
    } finally { this.#starting = false; started(); this.#startup = undefined; }
  }
  async #run(id: string, state: ReleaseState, notes: string, slot: BuildRelease, previous?: ReleaseState,
    setup?: Awaited<ReturnType<typeof androidReleaseReadiness>>, connection?: AndroidReleaseConnection) {
    const project = await this.store.getProject(id), base = state.branch ?? project.base!;
    const copy = await this.#copy(id, state.feature, Boolean(state.android));
    const notesPath = state.notes_file;
    const tip = state.feature ? await featureHead(project.repo, base, this.#signal())
      : state.android ? await androidSource(project, this.#signal()) : `refs/remotes/origin/${base}`;
    await ensureWorktree(project, { worktree: copy, branch: `foreman/${state.android ? 'android-' : state.feature ? 'feature-' : ''}release-${id}`, base: tip } as Task, this.#signal(), this.store);
    // Use an immutable SHA for feature builds; FETCH_HEAD is shared by linked worktrees.
    if (!state.feature) await git(copy, ['fetch', 'origin', base], this.#signal());
    const source = state.feature ? tip! : await git(copy, ['rev-parse', 'FETCH_HEAD'], this.#signal());
    if (state.android) {
      if (await git(copy, ['rev-list', '--count', source + '..HEAD'], this.#signal()) !== '0') {
        state.commit = await git(copy, ['rev-parse', 'HEAD'], this.#signal());
        state.build = String(state.android.code ?? '');
        state.unpushed = 'The Android release copy holds a version commit that was not pushed.';
        throw new Error('Push the Android version commit before cutting another Android build.');
      }
      await git(copy, ['reset', '--hard', source], this.#signal());
      await this.#releaseSuite(project, source, slot);
      await runAndroidRelease(project, copy, source, state, setup!, connection!, {
        store: this.store, signal: this.#controller.signal, gitSignal: () => this.#signal(), slot,
        run: (command, cwd, env, output) => this.#releaseCommand(id, state, slot, command, cwd, env, output),
        record: () => this.#record(id, state), file: code => this.#androidFile(id, code),
        push: () => this.#push(project, copy, base),
      });
      return;
    }
    const onBranch = await buildNumber(copy, source, this.#signal(), project.subdir);
    const onBase = state.feature ? await nextBuild(project.repo, project.base, project.subdir) : undefined;
    const before = onBase === undefined ? onBranch : Math.max(onBranch ?? 0, Number(onBase) - 1);
    const recorded = this.#buildFloor(id);
    const build = before === undefined && recorded === undefined ? '' : String(Math.max(before === undefined ? 0 : before + 1, recorded === undefined ? 0 : recorded + 1));
    // A release that failed after its version commit is left as it is, so the command can pick up where it stopped.
    // A feature can resume only while its original tip and build number still apply.
    const resuming = previous?.ok === false && (!state.feature || previous.tip === source && previous.build === build) &&
      (await git(copy, ['rev-list', '--count', source + '..HEAD'], this.#signal())) !== '0';
    if (!resuming) await git(copy, ['reset', '--hard', source], this.#signal());
    const entries = notesPath ? await readNotesFile(copy, source, notesPath, this.#signal()) : [];
    if (notesPath && !build) throw new Error("Foreman could not read this project's build number, so it cannot label the release notes. Nothing was released.");
    if (state.feature) {
      state.build = build;
      state.tip = source;
      const tickets = new Set<string>();
      for (const task of await this.store.listTasks(id)) {
        if (task.feature !== base || task.state !== 'done' || task.kind || task.feature_work || task.undone || task.reverts || !task.jira_key || !task.landed_commit) continue;
        try { await git(copy, ['merge-base', '--is-ancestor', task.landed_commit, source], this.#signal()); } catch { continue; }
        tickets.add(task.jira_key);
      }
      state.tickets = [...tickets];
    }
    const checkedCommit = await git(copy, ['rev-parse', 'HEAD'], this.#signal());
    await this.#releaseSuite(project, checkedCommit, slot);
    if (!state.feature) state.build = build;
    const notesFile = await this.#file(id, state.feature ? 'feature-release-notes.md' : 'release-notes.md');
    const heading = state.feature ? `Feature build: ${state.feature} (${base} at ${source.slice(0, 8)}), not yet in ${project.base}.` : '';
    await atomicWrite(notesFile, [heading, notes.trim()].filter(Boolean).join('\n\n') + '\n');
    await shareFiles(project, copy, undefined, false, this.store);
    state.output = '';
    this.#checkStopped();
    const cwd = await workdir(copy, project.subdir); this.#checkStopped();
    const commandNotesPath = notesPath ? relative(cwd, join(await realpath(copy), notesPath)) : undefined;
    const available = () => statfs(cwd).then(s => s.bavail * s.bsize).catch(() => undefined);
    const startBytes = await available();
    let buffer = '';
    const output = (chunk: string) => {
      const stage = releaseOutputStage(stripVTControlCharacters(buffer.slice(-512) + chunk));
      if (stage > (state.output_stage ?? 0)) {
        const now = new Date().toISOString();
        state.stage_at ??= {};
        for (let i = (state.output_stage ?? 0) + 1; i <= stage; i++) state.stage_at[i] = now;
        state.output_stage = stage;
        setReleasePhase(this.store, stage === 1 ? 'build' : 'upload');
      }
      buffer = (buffer + chunk).slice(-262144);
      const lines = stripVTControlCharacters(buffer).replace(/\r\n?/g, '\n').split('\n').slice(-300);
      if (state.pods_retry && !lines.includes(state.pods_retry)) lines.splice(0, lines.length === 300 ? 1 : 0, state.pods_retry);
      state.output = lines.join('\n');
    };
    const errorLine = () => state.output.split('\n').filter(Boolean).at(-1) ?? 'The release command failed.';
    let code: number | null = null, firstFailure: string | undefined;
    let notesContent = '';
    const entry = (number: string) => notesEntry(number, notes, new Date(state.since));
    for (let attempt = 0; attempt < 2; attempt++) {
      this.#checkStopped();
      if (notesPath) notesContent = await writeNotesFile(copy, notesPath, entries, entry(state.build), this.#signal());
      const references = await startReferenceGuard(project);
      await preflight(cwd, project.release!, undefined, undefined, undefined, { store: this.store, root: copy, log: line => this.store.changes.emit('warning', line) });
      code = await this.#releaseCommand(id, state, slot, project.release!, cwd, { ...subscriptionEnvironment(), GIT_TERMINAL_PROMPT: '0', FOREMAN_NOTES: notesFile,
        FOREMAN_BRANCH: base, FOREMAN_BUILD: state.build, FOREMAN_RESUME: resuming ? '1' : '',
        FOREMAN_RELEASE_NOTES_FILE: commandNotesPath }, output);
      const referenceChange = await referenceFailure(references);
      if (referenceChange) throw new Error(referenceChange);
      const issue = code !== 0 && !this.#stopped && await environmentFailure(state.output);
      if (issue) throw issue;
      if (code === 0 || this.#stopped || attempt > 0 || !staleLocalSpecs.test(state.output)) break;
      firstFailure = errorLine();
      await git(copy, ['reset', '--hard', checkedCommit], this.#signal());
      for (const folder of (await inspectPreparation(project, copy)).pods) {
        await safePath(cwd, folder, 'Pods');
        await clearStalePods(resolve(cwd, folder));
      }
      state.pods_retry = 'The installed pods were left over from an older version; reinstalling them and building again.';
      output('\n' + state.pods_retry + '\n');
      await this.#record(id, state);
      this.#checkStopped();
    }
    setReleasePhase(this.store, undefined);
    if (code !== 0 || this.#stopped) { state.running = false; state.ok = false; state.result = this.#stopped ? 'You stopped this release.' : firstFailure ?? errorLine(); return; }
    state.command_succeeded = true;
    const endBytes = await available();
    if (startBytes !== undefined && endBytes !== undefined) state.disk_used = Math.max(0, startBytes - endBytes);
    const builtCommit = await git(copy, ['rev-parse', 'HEAD'], signal());
    const built = await buildNumber(copy, builtCommit, signal(), project.subdir);
    state.commit = builtCommit;
    if (built !== undefined) {
      if (state.build && String(built) !== state.build) state.build_note = ` The built commit recorded build ${built}, but Foreman passed ${state.build} as FOREMAN_BUILD.`;
      state.build = String(built);
    }
    const hasVersionCommit = (await git(copy, ['rev-list', '--count', source + '..HEAD'], signal())) !== '0';
    if (notesPath) {
      if (!hasVersionCommit || built === onBranch) throw new Error('The release command made no version commit, so Foreman could not add the release notes to it. Nothing was pushed. Make the release command commit the build number, then Cut again.');
      try {
        if (built === undefined) throw new Error('The version commit has no readable build number.');
        if (state.build !== build) notesContent = await writeNotesFile(copy, notesPath, entries, entry(state.build), this.#signal());
        await commitNotesFile(copy, notesPath, notesContent, this.#signal());
        state.commit = await git(copy, ['rev-parse', 'HEAD'], this.#signal());
      } catch (error) {
        throw new Error(`Build ${state.build} went out, but its release notes could not be added to the version commit: ${(error as Error).message} Nothing was pushed. Cut again to retry. Foreman keeps this build's version commit and the release command runs again to finish it.`);
      }
    }
    if (hasVersionCommit) {
      try {
        state.commit = await this.#push(project, copy, base);
        if (!state.feature) await keepLocalBase(this.store, project, base, state.commit!, signal()).catch(() => {});
      } catch (error) { state.unpushed = (error as Error).message; }
    }
    if (state.feature) {
      state.running = false; state.ok = true;
      state.sent_build = this.#sentBuild(state)?.toString();
      state.result = featureResult(state, hasVersionCommit);
      return;
    }
    const problems: string[] = [];
    let tickets = 0, shipped = 0;
    const carried: string[] = [];
    const skipped: NonNullable<ReleaseState['skipped']> = [];
    for (const taskId of state.tasks) {
      const task = await this.store.getTask(taskId);
      if (task.undone || task.reverts) continue;
      const commit = state.commits?.[taskId];
      if (!commit) { skipped.push({ id: taskId, reason: 'no-commit' }); continue; }
      try { await git(copy, ['merge-base', '--is-ancestor', commit, builtCommit], signal()); } catch { skipped.push({ id: taskId, reason: 'not-in-release' }); continue; }
      shipped++; carried.push(taskId);
      await this.store.updateTask(taskId, task => ({ ...task, build: state.build || undefined }));
      if (!task.jira_key) continue;
      try { await this.jira.syncDone(taskId, state.build); tickets++; } catch (error) {
        const reason = (error as Error).message;
        await this.store.updateTask(taskId, task => ({ ...task, jira_pending: { build: state.build, reason } }));
        problems.push(`${task.jira_key}: Jira update pending. ${reason}`);
      }
    }
    state.carried = carried;
    state.skipped = skipped;
    if (!state.unpushed) await this.#finishCleanup(id, state, project.keep_release_cache === false);
    state.running = false; state.ok = true;
    state.sent_build = this.#sentBuild(state)?.toString();
    state.result = [`Build ${state.build || '(number unknown)'} went out with ${shipped} task${shipped === 1 ? '' : 's'}; ${tickets} Jira ticket${tickets === 1 ? '' : 's'} updated.${state.build_note ?? ''}`, ...problems].join(' ');
  }
  async #releaseSuite(project: Project, commit: string, slot: BuildRelease) {
    const checkSignal = this.#controller.signal;
    setReleasePhase(this.store, 'tests');
    const failure = await checkSuite(this.store, project, commit, slot, checkSignal).finally(() => setReleasePhase(this.store, undefined));
    if (failure) {
      await reportSuiteFailure(this.store, project, commit, failure, 'Pre-release', checkSignal);
      throw new Error('The full test suite failed before release. ' + failure);
    }
  }
  async #releaseCommand(id: string, state: ReleaseState, slot: BuildRelease, command: string, cwd: string,
    env: NodeJS.ProcessEnv, output: (chunk: string) => void) {
    const child = heldCommand(command, cwd, env);
    trackJob(child, { store: this.store, project: id, kind: 'release' });
    this.#pid = child.pid;
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', output); child.stderr.on('data', output); child.on('error', error => output(error.message));
    const closed = new Promise<number | null>(done => child.once('close', done));
    state.pid = child.pid; state.identity = child.identity;
    try {
      if (child.pid) await markBuildPid(child.pid, child.identity, slot);
      state.command_started = new Date().toISOString();
      await this.#record(id, state);
      this.#checkStopped(); child.stdin.end('start\n');
    } catch (error) { child.stdin.destroy(); if (child.pid) await stopCommand(child.pid); await closed; throw error; }
    const code = await closed;
    state.command_finished = new Date().toISOString();
    this.#pid = undefined;
    return code;
  }
  /** Make one of the project's shareable files from the base branch as it is now. */
  async make(id: string, name: string): Promise<ReleaseState> {
    if (this.alive) throw new ForemanError('Wait for the release or the file being made to finish first.', 409);
    this.#starting = true; this.#stopped = false; this.#controller = new AbortController();
    let started!: () => void; this.#startup = new Promise(done => { started = done; });
    try {
    await this.#recover();
    if (this.#running()) throw new ForemanError('Wait for the release or the file being made to finish first.', 409);
    const project = await this.store.getProject(id), item = project.exports?.find(entry => entry.name === name);
    if (!item) throw new ForemanError('That is not set up in Project settings.', 404);
    if (!project.base) throw new ForemanError('Set the base branch in Project settings first.', 409);
    const state: ReleaseState = { running: true, since: new Date().toISOString(), build: '', tasks: [], output: 'Getting the code ready…', name };
    const record = async () => atomicWrite(await this.#file(id, 'export.json'), JSON.stringify(state, null, 2));
    this.#checkStopped();
    await record();
    this.#made.set(id, state);
    this.#track(withHeavy(this.store, 'release', 'an export for ' + id, this.#controller.signal, async slot => {
      const settings = await this.store.readSettings();
      const copy = join(resolve(settings.worker?.worktree_root ?? join(homedir(), 'Development/foreman-worktrees')), id, '_release');
      await ensureWorktree(project, { worktree: copy, branch: `foreman/release-${id}`, base: `refs/remotes/origin/${project.base}` } as Task, this.#signal(), this.store);
      // Built from the base branch as it is now; a release that stopped after its version commit is left alone.
      await git(copy, ['fetch', 'origin', project.base!], this.#signal());
      if ((await git(copy, ['rev-list', '--count', 'FETCH_HEAD..HEAD'], this.#signal())) === '0') await git(copy, ['reset', '--hard', 'FETCH_HEAD'], this.#signal());
      const build = await buildNumber(copy, 'HEAD', this.#signal(), project.subdir); state.build = build === undefined ? '' : String(build);
      await shareFiles(project, copy, undefined, false, this.store);
      state.output = '';
      const cwd = await workdir(copy, project.subdir);
      this.#checkStopped();
      const references = await startReferenceGuard(project);
      await preflight(cwd, item.command, undefined, undefined, undefined, { store: this.store, root: copy, log: line => this.store.changes.emit('warning', line) });
      const child = heldCommand(item.command, cwd, { ...subscriptionEnvironment(), GIT_TERMINAL_PROMPT: '0', FOREMAN_BUILD: state.build });
      trackJob(child, { store: this.store, project: id, kind: 'release' });
      this.#pid = child.pid;
      let buffer = '';
      const output = (chunk: string) => { buffer = (buffer + chunk).slice(-262144); state.output = stripVTControlCharacters(buffer).replace(/\r\n?/g, '\n').split('\n').slice(-300).join('\n'); };
      child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8'); child.stdout.on('data', output); child.stderr.on('data', output); child.on('error', error => output(error.message));
      const closed = new Promise<number | null>(done => child.once('close', done));
      state.pid = child.pid; state.identity = child.identity;
      try { if (child.pid) await markBuildPid(child.pid, child.identity, slot); await record(); this.#checkStopped(); child.stdin.end('start\n'); }
      catch (error) { child.stdin.destroy(); if (child.pid) await stopCommand(child.pid); await closed; throw error; }
      const code = await closed;
      this.#pid = undefined; state.running = false;
      const failure = await referenceFailure(references);
      if (failure) throw new Error(failure);
      const issue = code !== 0 && !this.#stopped && await environmentFailure(state.output);
      if (issue) throw issue;
      if (code !== 0 || this.#stopped) { state.ok = false; state.result = this.#stopped ? 'You stopped this.' : state.output.split('\n').filter(Boolean).at(-1) ?? 'The command failed.'; return; }
      // The file may carry the build number in its name: accept the configured path or the last line the command printed.
      const printed = state.output.split('\n').map(line => line.trim()).filter(Boolean).at(-1) ?? '';
      const root = await realpath(copy);
      for (const candidate of [resolve(cwd, item.file), resolve(cwd, printed)]) {
        try { await safePath(root, relative(root, candidate)); const info = await stat(candidate); if (info.isFile()) { state.file = candidate; state.ok = true; await atomicWrite(await this.#filesPath(id), JSON.stringify([...(await this.#files(id)).filter(entry => entry.file !== candidate), { name, file: candidate, build: state.build, at: new Date().toISOString() }], null, 2)).catch(() => {}); this.#sizes.delete(id); state.result = `Made ${candidate.split('/').at(-1)} (${Math.max(1, Math.round(info.size / 1048576))} MB) from build ${state.build || 'unknown'}.`; return; } } catch {}
      }
      state.ok = false; state.result = `The command finished but ${item.file} was not there.`;
    }, async reason => { state.output = reason; await record(); }).catch(error => {
      noteEnvironment(this.store, 'Release ' + id, error);
      state.running = false; state.ok = false; state.result = (error as Error).message;
    }).finally(() => { this.#pid = undefined; return record().catch(() => {}); }));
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
    for (const [map, made] of [[this.#state, false], [this.#made, true], [this.#feature, false], [this.#android, false]] as const) for (const [id, state] of map) if (state.running && this.#recovered.has(state)) {
      if (await ownsCommand(state.pid, state.identity)) await stopCommand(state.pid!);
      else if (state.pid && processGroupAlive(state.pid)) throw new ForemanError('Foreman could not verify this command. It is still running.', 409);
      state.running = false; state.ok = false; state.result = 'You stopped this.'; await this.#record(id, state, made);
    }
    if (this.#pid) await stopCommand(this.#pid);
    await Promise.all(this.#jobs);
  }
  async close() { await this.stop(); }
}
