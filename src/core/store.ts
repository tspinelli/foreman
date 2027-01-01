import { recordReviewOutcomes } from './review-outcomes.ts';
import { requestedStuckReason } from './stuck-reasons.ts';
import { arbitrationChoice } from './arbitration.ts';
import { recordSpec } from './standing-spec.ts';
import { dependencyRequest } from './package-requests.ts';
import { attachFailures } from './failure-evidence.ts';
import { updateRequirements } from './requirements.ts';
import { learnedIsolation, recentIsolation, type IsolationEvidence } from './test-isolation.ts';
import { featuresFor, featureFinish, featureMoveProblem, featureWaiters, checkFeatureMove, checkFeatureWaiters, moveToFeature, withWaiterLocks, saveFeatureMove } from './features.ts';
import { looksSecret } from './secrets.ts';
import { isCategory } from './task-kinds.ts';
import { picturesOnly, sortFailures } from '../worker/snapshots.ts';
import { baseHead } from '../worker/git.ts';
import { PLAN_VERSION } from '../worker/managed-paths.ts';
import { deepReviewConfig, fullSuite } from '../worker/config.ts';
import { sharedRules } from './rules.ts';
import { migrateSecrets } from './settings.ts';
import { listProposals, type Proposal } from './proposals.ts';
import { appendLesson, eventLesson } from './context.ts';
import { recordNoteUsage } from './note-usage.ts';
import { detectSkillsUsed } from './skill-usage.ts';
import { isRepeatedCleanupEvent } from './cleanup-events.ts';
import { openCache } from './cache-storage.ts';
import { createHash, randomUUID } from 'node:crypto';
import { checkShares, taskIdForNumber } from './shared.ts';
import { relatedTestCommands, validateRepo } from './repositories.ts';
import { checkWebTry } from './web-try.ts';
import { object, safeBranch, mergeCategoryRules, mergeModelRules, validFileAccess, taskCreationKind, alsoReadError } from './validation.ts';
import { defaultCodingModel, initialCodexModels, modelCatalog, type ModelCatalog } from './models.ts';
import { EventEmitter } from 'node:events';
import { lstatSync, watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { mkdir, readdir, readFile, stat, lstat, realpath, rename, rm } from 'node:fs/promises';
import { isDeepStrictEqual, stripVTControlCharacters } from 'node:util';
import { resolve, join, relative, isAbsolute, dirname, basename, extname } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { TaskIndex } from './task-index.ts';
import { WatchedReads } from './watched-reads.ts';
import { needsStopAdvice, recordedStopAdvice } from './stop-advice.ts';
import { atomicWrite, registerProjectData, entries, removedFolders, projectUnavailable, pathExists, withLock, safePath, WatchedPaths, component, textFile, missing, json, jsonLines, frontMatter, markdown, taskBody, parseTaskBody } from './files.ts';
import { transition, transitionStamp } from './transitions.ts';
import { landingCheckStop, landingNetworkRecovered, taskStop } from './task-stop.ts';
import { PROJECT_COLORS, ForemanError, states } from './types.ts';
import type { Allowance, Agent, Settings, Project, Task, TaskInput, TaskEvent, ReviewRecord, RunReceipt, RunFiles, Usage, Note, AttachmentInput, Change, ActivityLine, Action, TransitionResult, Overview, ChatMessage, ChatSession } from './types.ts';
import { dropStaleSnooze, storedSettings, settingsFile, projectFile, taskFile as validateTask, receiptFile, eventFile, validateProjectInput, gatePolicy, tryTargets, preparationPolicy, buildGatePolicy, fileList, required, string } from './validation.ts';

const run = promisify(execFile);
export const defaultSettings = { projects: [], model_rules: { plan: { agent: 'claude', model: 'opus' }, execute: { agent: 'codex', model: 'gpt-6.1-sol' }, review: { agent: 'claude', model: 'opus' } }, budget: { minutes: 45, tokens: 2000000 } } satisfies Settings;
const slug = (value: string) => value.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 70).replace(/-$/, '') || 'task';
const dataFileReason = 'Wrong project: this work belongs in Foreman’s data folder.';
const projectId = (value: string) => { if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value)) throw new ForemanError('Choose a project name using lowercase letters, numbers and hyphens.'); return value; };

function planDependencyEdit(task: Task) {
  if (task.lane !== 'fast' || task.lane_source !== 'auto' || task.started_at || !['inbox', 'queued'].includes(task.state) ||
      !dependencyRequest(task.title + '\n' + task.request)) return;
  task.lane = 'full';
  task.size = 'medium';
  task.steps = ['plan', 'code', 'check'];
  task.plan = '';
}

export function usagePeriod(filters: { from?: string; to?: string }) {
  const parseDate = (value: string | undefined, end: boolean) => {
    if (!value) return end ? Infinity : -Infinity;
    const normalized = /^\d{4}-\d{2}-\d{2}$/.test(value) ? value + (end ? 'T23:59:59.999Z' : 'T00:00:00.000Z') : value;
    const timestamp = Date.parse(normalized); if (!Number.isFinite(timestamp)) throw new ForemanError('Use an ISO date for the usage filter.'); return timestamp;
  };
  const from = parseDate(filters.from, false), to = parseDate(filters.to, true);
  if (from > to) throw new ForemanError('The usage start date must come before the end date.');
  return { from, to };
}

const watchedTrees = ['projects', 'features'];
class UnreadableTask extends Error {}
function skipUnreadable(error: unknown) {
  if (!(error instanceof UnreadableTask)) throw error;
  return undefined;
}

function freezeTaskRecord(record: object) {
  if (Object.isFrozen(record)) return;
  Object.freeze(record);
  for (const value of Object.values(record)) {
    if (value && typeof value === 'object') freezeTaskRecord(value);
  }
}

// Attachments and the created event expose a folder before its first task.md exists.
const creatingTasks = new Set<string>();
const watchedFiles = new Set(['foreman.json', 'usage.jsonl', 'models.json', 'health.json',
  'cli-updates.json', 'self-update.json', 'build-speed.json']);

type SchedulerRead = { scheduler: true; unreadable?: Set<string>; include?: Iterable<string>; finished?: Set<string>; pending?: Set<string>; startupFinished?: ReadonlySet<string> };
type OverviewDisplay = { records: Promise<Readonly<Task>[]>; proposals(project: string): Promise<Proposal[]> };
const usageRun = (task: string, run: number) => task + ':' + run;
const usageChanged = new Error('Usage changed during recovery.');
async function usageVersion(path: string) {
  const info = await lstat(path, { bigint: true }).catch(error => { if (!missing(error)) throw error; });
  const content = info ? `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}` : 'missing';
  return { content, stamp: info ? `${content}:${info.ctimeNs}` : content };
}

export class ForemanStore {
  suggestStopAdvice?: (task: Task) => Promise<string | undefined>;
  root: string;
  #cache?: Awaited<ReturnType<typeof openCache>>;
  get cacheRoot() { return this.#cache?.root ?? join(this.root, 'cache'); }
  get cacheWarning() { return this.#cache?.warning; }
  changes = new EventEmitter();
  #watcher?: FSWatcher[];
  #watchTimers = new Map<string, ReturnType<typeof setTimeout>>();
  #rootStatTimer?: ReturnType<typeof setInterval>;
  #pollTimer?: ReturnType<typeof setInterval>;
  #polling = false;
  #fileStats = new Map<string, string>();
  #parsed = new Map<string, { stamp: string; value: Promise<unknown> }>();
  #watchedPaths = new WatchedPaths();
  #projectDirectories = new WatchedReads<string[]>();
  #taskDirectories = new WatchedReads<{ paths: Set<string>; byId: Map<string, string> }>();
  #unreadable = new Map<string, string>();
  #taskRecords = new WatchedReads<Task>();
  #taskRecordStamps = new WeakMap<Task, string>();
  #taskIndex = new TaskIndex();
  #updatingTaskIndex = Promise.resolve();
  observeTaskRead?: (id: string) => void;
  #fullTasks = new WatchedReads<Task>();
  #pendingChats = new WatchedReads<ChatMessage[]>();
  #recoveryUsage?: { stamp: string; runs: Set<string>; text?: string };
  #lastActivity = new Map<string, ActivityLine>();
  constructor(root: string) { this.root = resolve(root); registerProjectData(this.root); }

  static async open(root = process.env.FOREMAN_DATA || './data', options: { watch?: boolean; cache?: string; discoverCodingDefault?: boolean } = {}): Promise<ForemanStore> {
    const store = new ForemanStore(root);
    await store.init(options.cache, options.discoverCodingDefault);
    if (options.watch !== false) store.startWatching();
    return store;
  }
  async init(cache?: string, discoverCodingDefault = false): Promise<void> {
    await mkdir(this.root, { recursive: true }); this.root = await realpath(this.root);
    registerProjectData(this.root);
    await withLock(join(this.root, '.init'), async () => {
      const existing = await entries(this.root);
      // launchd needs its log directory before it can start the first server process.
      if (existing.every(entry => entry.name === 'logs' && entry.isDirectory())) {
        const codex = discoverCodingDefault ? await initialCodexModels(this.root) : undefined;
        await run('git', ['init', '--quiet', this.root], { timeout: 10000, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
        await this.#write(await this.path('.gitignore'), 'secrets.json\nlogs/\n.*.tmp\n');
        const execute = { ...defaultSettings.model_rules.execute, model: defaultCodingModel(codex ?? []) };
        const settings: Settings = { ...defaultSettings, model_rules: { ...defaultSettings.model_rules, execute },
          ...(discoverCodingDefault && !codex ? { coding_default_pending: true } : {}) };
        await this.#write(await this.path('foreman.json'), JSON.stringify(settings, null, 2) + '\n');
        if (codex) await this.writeModelCache(JSON.stringify({ agents: { codex } }) + '\n');
      } else { await this.readSettings(); }
      const ignoreFile = await this.path('.gitignore');
      const ignores = await readFile(ignoreFile, 'utf8').catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
      if (!/(?:^|\n)\/?cache\/?(?:\n|$)/.test(ignores)) await this.#write(ignoreFile, ignores + (ignores.endsWith('\n') || !ignores ? '' : '\n') + 'cache/\n');
      this.#cache = await openCache(this.root, cache);
      await migrateSecrets(this);
      if (!(await this.readSettings()).related_tests_migrated) {
        await withLock(join(this.root, 'project-input'), async () => {
          for (const project of await this.listProjects()) {
            if (!project.gates?.tests || project.gates.tests_full || project.gates.tests.includes('{files}')) continue;
            const commands = await relatedTestCommands(resolve(project.repo, project.subdir), project.gates.tests);
            if (commands) await this.writeProject({ ...project, gates: { ...project.gates, ...commands } });
          }
          await this.writeSettings({ ...await this.readSettings(), related_tests_migrated: true });
        });
      }
    });
    for (const tree of watchedTrees) await mkdir(await this.path(tree), { recursive: true });
  }
  async path(...parts: string[]): Promise<string> {
    if (parts[0] === 'cache' && this.cacheRoot !== join(this.root, 'cache')) {
      const root = await safePath(dirname(this.cacheRoot), basename(this.cacheRoot));
      return safePath(root, ...parts.slice(1));
    }
    return safePath(this.root, ...parts);
  }
  #readPath(...parts: string[]): Promise<string> {
    return this.#watcher ? this.#watchedPaths.path(this.root, ...parts) : this.path(...parts);
  }
  #watchedRead<T>(cache: WatchedReads<T>, key: string, load: () => Promise<T>): Promise<T> {
    return this.#watcher ? cache.read(key, load) : load();
  }
  #invalidateReads(path: string, external: boolean): void {
    const [area, project, section, folder, file] = relative(this.root, path).split('/');
    if (area === 'projects' && section === 'project.md') {
      this.#taskIndex.projectChanged(project);
    } else if (!area || area === 'projects' && (!project || !section)) {
      this.#taskIndex.invalidate(project);
    } else if (area === 'projects' && section === 'tasks') {
      this.#taskIndex.invalidate(project, folder && join(this.root, area, project, section, folder), file);
    }
    if (!this.#watcher) return;
    if (external) this.#watchedPaths.invalidate(path, this.root);
    if (!area || area === 'projects' && (!project || !section)) {
      this.#projectDirectories.clear();
      this.#taskDirectories.invalidate(path);
      this.#taskRecords.invalidate(path);
      this.#fullTasks.invalidate(path);
      this.#pendingChats.invalidate(path);
      return;
    }
    if (area !== 'projects') return;
    const projectDir = join(this.root, 'projects', project);
    if (section === 'project.md') this.#projectDirectories.clear();
    if (section === 'chat.jsonl') this.#pendingChats.delete(projectDir);
    if (section !== 'tasks') return;
    const parent = join(projectDir, 'tasks');
    if (!folder) {
      this.#taskDirectories.delete(parent);
      this.#taskRecords.invalidate(parent);
      this.#fullTasks.invalidate(parent);
      this.#pendingChats.invalidate(parent);
      return;
    }
    const dir = join(parent, folder);
    if (!file || !this.#taskDirectories.peek(parent)?.paths.has(dir)) {
      this.#taskDirectories.delete(parent);
    }
    if (!file || file === 'task.md') this.#taskRecords.delete(dir);
    if (!file || file === 'task.md' || file === 'attachments') this.#fullTasks.delete(dir);
    if (!file || file === 'chat.jsonl') this.#pendingChats.delete(dir);
  }
  #clearWatchedReads(): void {
    this.#taskIndex = new TaskIndex();
    this.#watchedPaths.clear();
    this.#projectDirectories.clear();
    this.#taskDirectories.clear();
    this.#taskRecords.clear();
    this.#fullTasks.clear();
    this.#pendingChats.clear();
  }
  async #parsedFile<T>(path: string, parse: (source: string, stamp: string) => T, fallback?: string): Promise<T> {
    const info = await lstat(path).catch(error => { if (!missing(error)) throw error; });
    if (!info && basename(path) === 'project.md') throw projectUnavailable();
    if (info?.isSymbolicLink()) throw new ForemanError('Symbolic links are not allowed inside the data folder.');
    const stamp = info ? `${info.mtimeMs}:${info.ctimeMs}:${info.size}:${info.ino}` : 'missing';
    const cached = this.#parsed.get(path);
    if (cached?.stamp === stamp) return cached.value as Promise<T>;
    const value = textFile(path, fallback).then(source => parse(source, stamp));
    const entry = { stamp, value };
    this.#parsed.set(path, entry);
    try { return await value; }
    catch (error) { if (this.#parsed.get(path) === entry) this.#parsed.delete(path); throw error; }
  }
  async readModelCache<T, U>(parse: (source: string) => T, select: (cache: T) => U): Promise<U> {
    return structuredClone(select(await this.#parsedFile(await this.path('models.json'), parse, '{}')));
  }
  async writeModelCache(content: string): Promise<void> {
    await this.#write(await this.path('models.json'), content);
  }
  #notify(path: string, extra: Partial<Change> = {}) {
    if (!extra.activity) {
      this.#parsed.delete(path);
      if (!extra.external) this.#invalidateReads(path, false);
    }
    // A watcher rename can name a parent directory instead of the file.
    if (extra.external && !extname(path)) {
      for (const key of this.#parsed.keys()) if (path === this.root || key.startsWith(path + '/')) this.#parsed.delete(key);
    }
    // Only the same atomic replacement is a quiet echo. A later edit must reach pages.
    if (extra.external && this.#watcher && this.#fileStats.has(path)) {
      let info;
      try { info = lstatSync(path, { throwIfNoEntry: false }); } catch { /* Report uncertain changes. */ }
      if (info && this.#fileStats.get(path) === `${info.mtimeMs}:${info.size}:${info.ino}`) extra.countersOnly = true;
      else this.#fileStats.delete(path);
    }
    const rel = relative(this.root, path);
    const match = rel.match(/^projects\/([^/]+)\/tasks\/([a-z0-9]+-\d{4})(?:-[^/]+)?(?:\/|$)/);
    const project = rel.match(/^projects\/([^/]+)/)?.[1];
    this.changes.emit('change', { path, ...(project ? { project } : {}), ...(match ? { taskId: match[2] } : {}), ...extra } satisfies Change);
  }
  async #write(path: string, content: string | Uint8Array, extra: Partial<Change> = {}) {
    await atomicWrite(path, content, extra.countersOnly && (this.#watcher || this.#pollTimer) ? async temporary => {
      const info = await stat(temporary);
      this.#fileStats.set(path, `${info.mtimeMs}:${info.size}:${info.ino}`);
    } : undefined);
    if (basename(path) === 'task.md') creatingTasks.delete(dirname(path));
    this.#notify(path, extra);
  }
  startWatching(): void {
    if (this.#watcher || this.#pollTimer) return;
    this.#taskIndex = new TaskIndex();
    const changed = (file: string) => {
      if (file.split('/').some(part => part.startsWith('.'))) return;
      this.#invalidateReads(join(this.root, file), true);
      clearTimeout(this.#watchTimers.get(file));
      this.#watchTimers.set(file, setTimeout(() => { this.#watchTimers.delete(file); this.#notify(join(this.root, file), { external: true }); }, 35));
    };
    this.#watcher = [];
    try {
      const info = (name: string) => lstatSync(join(this.root, name), { throwIfNoEntry: false });
      const treeIdentity = (name: string) => {
        const entry = info(name);
        return entry?.isDirectory() ? `${entry.dev}:${entry.ino}` : undefined;
      };
      const fileFingerprint = (name: string) => {
        const entry = info(name);
        return entry && `${entry.dev}:${entry.ino}:${entry.mtimeMs}:${entry.ctimeMs}:${entry.size}`;
      };
      const trees = new Map(watchedTrees.map(name => [name, treeIdentity(name)]));
      const files = new Map([...watchedFiles].map(name => [name, fileFingerprint(name)]));
      for (const [tree, identity] of trees) {
        if (!identity) throw new Error('Expected a data directory');
        const watcher = watch(join(this.root, tree), { recursive: true }, (_event, name) => changed(name ? join(tree, name) : tree));
        this.#watcher.push(watcher);
        watcher.on('error', () => this.#startPolling());
      }
      // A watch on the data root would subscribe to cache events on macOS.
      this.#rootStatTimer = setInterval(() => {
        try {
          for (const [tree, identity] of trees) {
            if (treeIdentity(tree) !== identity) { this.#startPolling(); return; }
          }
          for (const [file, previous] of files) {
            const current = fileFingerprint(file);
            if (current !== previous) { files.set(file, current); changed(file); }
          }
        } catch { this.#startPolling(); }
      }, 1000).unref();
    } catch { this.#startPolling(); }
  }
  #startPolling(): void {
    clearInterval(this.#rootStatTimer); this.#rootStatTimer = undefined;
    this.#watcher?.forEach(watcher => watcher.close()); this.#watcher = undefined;
    this.#clearWatchedReads();
    if (this.#pollTimer) return;
    this.changes.emit('warning', 'The file watcher is unavailable; checking the data folder for edits instead.');
    const scan = async () => {
      if (this.#polling) return;
      this.#polling = true;
      try {
        const next = new Map<string, string>();
        const visit = async (dir: string) => {
          for (const entry of await entries(dir)) {
            if (entry.name.startsWith('.') || dir === this.root && !(entry.isDirectory() ? watchedTrees.includes(entry.name) : watchedFiles.has(entry.name))) continue;
            const path = await this.path(relative(this.root, dir), entry.name);
            if (entry.isDirectory()) await visit(path);
            else if (entry.isFile()) {
              const info = await stat(path); const fingerprint = `${info.mtimeMs}:${info.size}:${info.ino}`;
              next.set(path, fingerprint);
              if (this.#fileStats.get(path) !== fingerprint) this.#notify(path, { external: true });
            }
          }
        };
        await visit(this.root);
        for (const path of this.#fileStats.keys()) if (!next.has(path)) this.#notify(path, { external: true });
        this.#fileStats = next;
      } catch { /* A file may be renamed while scanning; the next scan sees the completed save. */ }
      finally { this.#polling = false; }
    };
    this.#pollTimer = setInterval(() => { void scan(); }, 250); this.#pollTimer.unref();
    void scan();
  }
  close(): void { clearInterval(this.#rootStatTimer); this.#rootStatTimer = undefined; this.#watcher?.forEach(watcher => watcher.close()); this.#watcher = undefined; clearInterval(this.#pollTimer); this.#pollTimer = undefined; for (const timer of this.#watchTimers.values()) clearTimeout(timer); this.#watchTimers.clear(); this.#clearWatchedReads(); }

  #workLimits(settings: Settings): Settings {
    const { limits, ...rest } = settings;
    return rest;
  }
  async readSettings(missingBudget?: string[]): Promise<Settings> {
    const value = json<Settings>(await textFile(await this.path('foreman.json')), 'settings');
    Reflect.deleteProperty(value, 'auto_tune');
    storedSettings(value, defaultSettings.budget, missingBudget, await modelCatalog(this, true));
    return this.#workLimits(value);
  }
  async writeSettings(input: Settings | ((current: Settings, missingBudget: string[]) => Settings | undefined)): Promise<Settings> {
    return withLock(join(this.root, 'settings'), async () => {
      let settings;
      if (typeof input === 'function') {
        const missing: string[] = [], current = await this.readSettings(missing);
        settings = input(current, missing);
        if (!settings) return current;
      } else settings = input;
      Reflect.deleteProperty(settings, 'auto_tune');
      settingsFile(settings, await modelCatalog(this, true)); for (const p of settings.projects) projectId(p);
      settings = this.#workLimits(settings);
      await this.#write(await this.path('foreman.json'), JSON.stringify(settings, null, 2) + '\n');
      return settings;
    });
  }
  async writeTuningSettings(patch: Pick<Settings, 'model_rules_by_category'>): Promise<void> {
    await withLock(join(this.root, 'settings'), async () => {
      const latest = { ...await this.readSettings(), ...patch };
      settingsFile(latest, await modelCatalog(this, true));
      await this.#write(await this.path('foreman.json'), JSON.stringify(latest, null, 2) + '\n');
    });
  }
  async #projectIds(): Promise<string[]> {
    return this.#watchedRead(this.#projectDirectories, join(this.root, 'projects'), async () => {
      const dir = await this.#readPath('projects');
      return (await entries(dir)).filter(entry => entry.isDirectory() && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entry.name)).map(entry => entry.name).sort();
    });
  }
  async listProjects(): Promise<Project[]> {
    const ids = await this.#projectIds();
    if (!ids.length) return [];
    const catalog = await modelCatalog(this, true);
    return Promise.all(ids.map(id => this.#readProject(id, catalog)));
  }
  async getProject(id: string): Promise<Project> {
    return this.#readProject(projectId(id), await modelCatalog(this, true));
  }
  async projectExists(id: string) { return pathExists(await this.path('projects', projectId(id), 'project.md')); }
  async #readProject(id: string, catalog: ModelCatalog, archive?: string): Promise<Project> {
    const project = await this.#parsedFile(await this.path(archive ? 'removed-projects' : 'projects', archive ?? id, 'project.md'), source => {
      const { header, body } = frontMatter(source);
      delete header.auto_tune;
      return { ...header, id, rules: body.replace(/^\n/, '').replace(/\n$/, '') } as Project;
    });
    projectFile(project, catalog);
    return structuredClone(project);
  }
  async writeProject(project: Project): Promise<Project> {
    projectFile(project, await modelCatalog(this, true)); projectId(project.id);
    const suite = fullSuite(project);
    if (suite !== undefined && project.check_files) project = { ...project, check_files: project.check_files.filter(row => row.command.trim() !== suite) };
    return withLock(join(this.root, 'settings'), async () => {
      const { id, rules, ...header } = project;
      Reflect.deleteProperty(header, 'auto_tune');
      await this.#write(await this.path('projects', id, 'project.md'), markdown(header, '\n' + rules + '\n'));
      const settings = await this.readSettings();
      if (!settings.projects.includes(id)) { settings.projects.push(id); await this.#write(await this.path('foreman.json'), JSON.stringify(settings, null, 2) + '\n'); }
      return project;
    });
  }
  async removedProjectIds() { return new Set((await removedFolders(this.root)).map(row => row.id)); }
  async #archives() {
    const folders = await removedFolders(this.root), catalog = await modelCatalog(this, true);
    return Promise.all(folders.map(async row => ({ ...row, project: await this.#readProject(row.id, catalog, row.folder).catch(() => undefined) })));
  }
  async removedProjects() {
    return (await this.#archives()).sort((a, b) => b.date.localeCompare(a.date) || a.id.localeCompare(b.id)).map(({ project, ...row }) => ({ ...row, name: project?.name ?? row.id }));
  }
  moveProject(input: { folder: string } | { id: string; check: (project: Project) => Promise<{ message: string; href?: string } | undefined> }) {
    return withLock(join(this.root, 'task-ids'), () => withLock(join(this.root, 'project-input'), () => withLock(join(this.root, 'settings'), async () => {
      const settings = await this.readSettings(), restoring = 'folder' in input;
      const row = restoring ? (await this.#archives()).find(row => row.folder === input.folder)
        : { id: input.id, folder: input.id + '-' + new Date().toISOString().slice(0, 10), project: await this.getProject(input.id) };
      if (!row) throw new ForemanError('This removed project could not be found. Reload Settings and choose a project.', 404);
      const { id, project } = row, active = await this.path('projects', id), archive = await this.path('removed-projects', row.folder);
      const [from, to] = restoring ? [archive, active] : [active, archive];
      if (await pathExists(to)) throw new ForemanError(restoring ? `The project id ${id} is already in use. The removed project is still saved.` : 'A removed project already has this folder for today. Put it back first.', 409);
      if (!project) throw new ForemanError('Foreman could not read the saved project settings. Check the project record before putting it back.', 409);
      settings.projects = settings.projects.filter(p => p !== id).concat(restoring ? [id] : []);
      if (restoring) this.#checkTaskPrefix(project, await this.listProjects());
      else {
        await mkdir(dirname(archive), { recursive: true });
        const blocked = await input.check(project); if (blocked) return { blocked };
      }
      try { await rename(from, to); }
      catch (error) { this.changes.emit('warning', String(error)); throw new ForemanError('Foreman could not move the project records. Check that the data folder is writable and try again.', 409); }
      this.#invalidateReads(active, true);
      try { await this.#write(await this.path('foreman.json'), JSON.stringify(settings, null, 2) + '\n'); }
      catch (error) { await rename(to, from); this.#invalidateReads(active, true); throw error; }
      this.#notify(active); return restoring ? { id } : { removed: true };
    })));
  }
  async recordTestIsolation(id: string, evidence: IsolationEvidence[]) {
    return withLock(join(this.root, 'project-input'), async () => {
      const project = await this.getProject(id);
      const records = recentIsolation(project);
      const byFile = new Map(records.map(entry => [entry.file, entry]));
      const learned: string[] = [];
      for (const entry of evidence) {
        const previous = byFile.get(entry.file);
        if (previous && previous.at >= entry.at) continue;
        byFile.set(entry.file, { ...entry, learned: Boolean(previous) });
        if (previous && !previous.learned) learned.push(entry.file);
      }
      await this.writeProject({ ...project, test_isolation: [...byFile.values()] });
      return learned;
    });
  }
  async undoTestIsolation(id: string, file: unknown) {
    if (!fileList([file])) throw new ForemanError('Choose a learned test file to undo.');
    return withLock(join(this.root, 'project-input'), async () => {
      const project = await this.getProject(id);
      if (!learnedIsolation(project).some(entry => entry.file === file)) return learnedIsolation(project);
      const updated = await this.writeProject({ ...project, test_isolation: recentIsolation(project).filter(entry => entry.file !== file) });
      return learnedIsolation(updated);
    });
  }
  async recordLoadFlaky(id: string, names: string[], task: string) {
    return withLock(join(this.root, 'project-input'), async () => {
      const project = await this.getProject(id);
      const byTest = new Map((project.load_flaky ?? []).map(entry => [entry.test, entry]));
      const last = Date.now();
      for (const test of new Set(names)) {
        byTest.set(test, { test, count: (byTest.get(test)?.count ?? 0) + 1, last, task });
      }
      await this.writeProject({ ...project, load_flaky: [...byTest.values()] });
    });
  }
  async addProjectCheck(id: string, command: string) {
    return withLock(join(this.root, "project-input"), async () => {
      const project = await this.getProject(id);
      if (!project.checks.includes(command)) await this.writeProject({ ...project, checks: [...project.checks, command] });
    });
  }
  async saveProject(input: any, id?: string): Promise<Project> {
    if (!object(input)) throw new ForemanError('Send project details as an object.');
    return withLock(join(this.root, 'project-input'), async () => {
      const candidate: any = id ? await this.getProject(id) : { standing_spec: true, subdir: '', setup: '', checks: [], agent: 'codex', rules: '' };
      const previousTargets = candidate.try ?? [];
      const previousCheckSandbox = candidate.gates?.sandbox;
      for (const key of ['name', 'repo', 'subdir', 'base', 'setup', 'checks', 'check_files', 'checks_one_at_a_time', 'keep_local_base', 'agent', 'rules', 'shared_rules', 'rule_budget_kb', 'jira', 'gates', 'reference', 'share', 'share_agents', 'try', 'android_command', 'release_target', 'release_launch_command', 'release_launch_check',
        'prepare', 'build_gate', 'release', 'release_checks', 'release_style', 'release_notes_file', 'exports', 'color', 'standing_spec', 'plan_critic', 'approve_plans_automatically', 'research_web', 'research_team', 'research_budget', 'xcode_cache', 'keep_release_cache', 'keep_finished_days', 'fast_lane', 'task_prefix']) if (input[key] !== undefined) candidate[key] = input[key];
      for (const key of ['model_rules', 'model_rules_small']) if (input[key] !== undefined) candidate[key] = mergeModelRules(candidate[key], input[key], await modelCatalog(this));
      if (input.model_rules_by_category !== undefined) candidate.model_rules_by_category = mergeCategoryRules(candidate.model_rules_by_category, input.model_rules_by_category, await modelCatalog(this, false, true));
      if (input.screen_proof !== undefined) candidate.screen_proof = input.screen_proof;
      validateProjectInput(candidate);
      if (candidate.rule_budget_kb !== undefined && ![candidate.rule_budget_kb?.shared, candidate.rule_budget_kb?.project].every(n => Number.isSafeInteger(n) && n > 0 && n <= 1024)) throw new ForemanError("Enter both rule budgets as whole numbers from 1 to 1024 KB.");
      if (candidate.release_checks !== undefined && (!Array.isArray(candidate.release_checks) || candidate.release_checks.some((cmd: unknown) => typeof cmd !== 'string'))) throw new ForemanError('Extra release checks must be a list of commands.');
      if (candidate.standing_spec !== undefined && typeof candidate.standing_spec !== 'boolean') throw new ForemanError('Choose whether to keep a standing spec.');
      if (candidate.keep_local_base !== undefined && typeof candidate.keep_local_base !== 'boolean') throw new ForemanError('Choose whether to keep your local branch up to date.');
      if (candidate.checks_one_at_a_time !== undefined && typeof candidate.checks_one_at_a_time !== 'boolean') throw new ForemanError('Choose whether to run checks one at a time.');
      if (candidate.gates !== undefined && !gatePolicy(candidate.gates)) throw new ForemanError('Enter gate commands as text and test files as project-relative paths.');
      if (candidate.gates && candidate.gates.sandbox === undefined && previousCheckSandbox !== undefined) {
        candidate.gates = { ...candidate.gates, sandbox: previousCheckSandbox };
      }
      if (candidate.share_agents !== undefined && !validFileAccess(candidate.share_agents)) throw new ForemanError('Choose an access setting for each project file.');
      // Only a refusal, or a grant for a secret-looking file, changes what agents may read. Storing every file made project.md megabytes long.
      if (candidate.share_agents) candidate.share_agents = Object.fromEntries(Object.entries(candidate.share_agents as Record<string, boolean>).filter(([path, allow]) => !allow || looksSecret(path)));
      if (candidate.share !== undefined && (!Array.isArray(candidate.share) || candidate.share.some((path: any) => typeof path !== 'string'))) throw new ForemanError('Shared paths must be a list of paths.');
      if (candidate.try !== undefined && !tryTargets(candidate.try)) throw new ForemanError('Each Try-it target needs a unique name and a full command.');
      if (candidate.build_gate !== undefined && !buildGatePolicy(candidate.build_gate)) throw new ForemanError('Enter a simulator compile command or turn the Build gate off.');
      if (candidate.prepare !== undefined && !preparationPolicy(candidate.prepare)) throw new ForemanError('Preparation needs package, CocoaPods and generated folders inside the project, and commands as text.');
      if (!['codex', 'claude'].includes(candidate.agent)) throw new ForemanError('Choose Claude or Codex.');
      if (id && input.jira === null) delete candidate.jira;
      const jiraFlows = object(candidate.jira) ? [candidate.jira, ...(Array.isArray(candidate.jira.also) ? candidate.jira.also : candidate.jira.also === undefined ? [] : [null])] : [null];
      if (candidate.jira !== undefined && jiraFlows.some((flow: any) => !object(flow) || typeof flow.project !== 'string' || !/^[A-Za-z][A-Za-z0-9_]*$/.test(flow.project) || ['start_status', 'done_status', 'done_assignee', 'done_assignee_name'].some(key => flow[key] !== undefined && typeof flow[key] !== 'string'))) throw new ForemanError('Enter Jira project keys such as HELP, separated by commas.');
      if (candidate.jira !== undefined && new Set(jiraFlows.map((flow: any) => flow.project.toUpperCase())).size !== jiraFlows.length) throw new ForemanError('Each Jira project key can be listed once.');
      Object.assign(candidate, await validateRepo(candidate.repo, candidate.subdir, candidate.base));
      if (input.try !== undefined) await checkWebTry(candidate, previousTargets);
      if (candidate.exports !== undefined && (!Array.isArray(candidate.exports) || candidate.exports.some((item: any) => !object(item) || ['name', 'command', 'file'].some(key => typeof item[key] !== 'string' || !item[key].trim()) || isAbsolute(item.file) || item.file.split(/[\\/]/).includes('..')) || new Set(candidate.exports.map((item: any) => item.name)).size !== candidate.exports.length)) throw new ForemanError('Each thing to make needs its own name, a command, and the file it produces (a path inside the project).');
      if (candidate.color !== undefined && candidate.color !== '' && !PROJECT_COLORS.includes(candidate.color)) throw new ForemanError('Choose one of the project colours.');
      if (candidate.color === '') delete candidate.color;
      if (candidate.shared_rules === null) delete candidate.shared_rules;
      if (candidate.shared_rules !== undefined) {
        if (typeof candidate.shared_rules !== 'string') throw new ForemanError('Shared rules need an absolute file path, or an empty string to turn them off.');
        await sharedRules(candidate);
      }
      await checkShares(candidate);
      const projects = [...await this.listProjects(), ...(await this.#archives()).map(row => row.project ?? { id: row.id, name: row.id })];
      if (!id) {
        if (candidate.gates?.tests && !candidate.gates.tests_full && !candidate.gates.tests.includes('{files}')) {
          const commands = await relatedTestCommands(resolve(candidate.repo, candidate.subdir), candidate.gates.tests);
          if (commands) Object.assign(candidate.gates, commands);
        }
        const ids = new Set(projects.map(p => p.id));
        const initial = slug(candidate.name); id = initial; let suffix = 2;
        while (ids.has(id)) id = `${initial}-${suffix++}`;
      }
      this.#checkTaskPrefix(candidate, projects, id);
      candidate.id = id; return this.writeProject(candidate);
    });
  }
  #checkTaskPrefix(candidate: Project, projects: Pick<Project, 'id' | 'name' | 'task_prefix'>[], id = candidate.id) {
    const prefix = candidate.task_prefix ?? id.split('-')[0];
    const clash = projects.find(p => p.id !== id && (candidate.task_prefix || p.task_prefix) && (p.task_prefix ?? p.id.split('-')[0]) === prefix);
    if (clash) throw new ForemanError(`${clash.name} already uses the task prefix "${prefix}". Choose a different one.`);
  }
  #taskDirs(project: string) {
    const parent = join(this.root, 'projects', project, 'tasks');
    return this.#watchedRead(this.#taskDirectories, parent, async () => {
      const dir = await this.#readPath('projects', project, 'tasks');
      const paths = new Set<string>(), byId = new Map<string, string>();
      for (const entry of await entries(dir)) {
        const id = entry.isDirectory() && entry.name.match(/^([a-z0-9]+-\d{4})(?:-|$)/)?.[1];
        if (!id) continue;
        const path = join(dir, entry.name);
        paths.add(path);
        if (!byId.has(id)) byId.set(id, path);
      }
      return { paths, byId };
    });
  }
  async #findTaskDir(id: string): Promise<string> {
    if (/^[a-z0-9]+-\d{4}$/.test(id)) for (const project of await this.#projectIds()) {
      const dir = (await this.#taskDirs(project)).byId.get(id);
      if (dir) return dir;
    }
    throw new ForemanError('That task could not be found.', 404, 'NOT_FOUND');
  }
  async taskFile(id: string): Promise<string> { return this.path(relative(this.root, await this.#findTaskDir(id)), 'task.md'); }
  async #insideTask(id: string, ...parts: string[]): Promise<string> { return this.path(relative(this.root, await this.#findTaskDir(id)), ...parts); }
  #readTask = async (dir: string): Promise<Task> => {
    const task = await this.#watchedRead(this.#fullTasks, dir, async () => {
      const task = await this.#readTaskRecord(dir);
      const attachmentDir = await this.#readPath(relative(this.root, dir), 'attachments');
      return { ...task, attachments: await this.#listAttachments(attachmentDir, task.id) };
    });
    this.observeTaskRead?.(task.id);
    return task;
  };
  async #listAttachments(dir: string, id: string) {
    return (await entries(dir)).filter(entry => entry.isFile() && !entry.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name)).map(entry => ({ name: entry.name, url: `/api/tasks/${id}/attachments/${encodeURIComponent(entry.name)}` }));
  }
  async getTask(id: string): Promise<Task> {
    // Direct reads also serve mutations. Resolve the current on-disk record before updating it.
    const dir = await this.#findTaskDir(id);
    const task = await this.#taskRecord(await this.path(relative(this.root, dir), 'task.md'));
    const attachmentDir = await this.path(relative(this.root, dir), 'attachments');
    return structuredClone({ ...task, attachments: await this.#listAttachments(attachmentDir, task.id) });
  }
  async getTaskSummary<T>(id: string, projectTask: (task: Readonly<Task>) => T): Promise<T> {
    return structuredClone(projectTask(await this.#taskRecord(await this.taskFile(id))));
  }
  async #taskRecord(path: string): Promise<Task> {
    const task = await this.#parsedFile(path, (source, stamp) => {
      const { header, body } = frontMatter(source);
      const task: unknown = { ...header, ...parseTaskBody(body), attachments: [] };
      validateTask(task);
      if (task.mismatch && !task.mismatch.handoff) {
        const prefix = `(?:${RegExp.escape(this.root)}/|data/(?=projects/[a-z0-9]+(?:-[a-z0-9]+)*/))`;
        const paths = new RegExp(`(?<![\\w./~-])(?:(["'\`])${prefix}(.*?)\\1|${prefix}([^\\s"'\`<>():]+))`, 'g');
        const file = task.mismatch.reason.matchAll(paths).map(([, , quoted, bare]) => quoted ?? bare.replace(/[.,;\]]+$/, ''))
          .find(path => path && !path.endsWith('/') && resolve(this.root, path).startsWith(this.root + '/'));
        if (file) task.mismatch.data_file = resolve(this.root, file); else delete task.mismatch.data_file;
        if (file && task.needs_you_reason.startsWith('Wrong project')) Object.assign(task, { needs_you_reason: dataFileReason, stop_advice: undefined });
      }
      // Older stops predate event advice. Only the recorded rules apply on a read.
      if (needsStopAdvice(task) && task.stop_advice === undefined) task.stop_advice = recordedStopAdvice(task) ?? '';
      this.#taskRecordStamps.set(task, stamp);
      return task;
    });
    this.observeTaskRead?.(task.id);
    return task;
  }
  async #refreshTaskIndex(startup = false): Promise<TaskIndex> {
    const index = this.#taskIndex;
    const refresh = this.#updatingTaskIndex.then(() => index.refresh({
      projects: () => this.#projectIds(),
      directories: async project => (await this.#taskDirs(project)).paths,
      creating: dir => creatingTasks.has(dir),
      read: dir => this.#readTaskRecord(dir).catch(skipUnreadable),
      pending: startup ? undefined : async dir => (await this.#taskPendingChats(dir)).length > 0,
      recordStamp: task => this.#taskRecordStamps.get(task),
      stamp: this.#watcher ? undefined : async (dir, file) => {
        // lstat only the final entry. The record reader rejects a symlink without following it.
        const info = await lstat(join(await this.path(relative(this.root, dir)), file)).catch(error => { if (!missing(error)) throw error; });
        return info ? `${info.dev}:${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}` : 'missing';
      },
    }));
    this.#updatingTaskIndex = refresh.catch(() => {});
    await refresh;
    return index === this.#taskIndex ? index : this.#refreshTaskIndex(startup);
  }
  async schedulerStartup() { return (await this.#refreshTaskIndex(true)).startup(); }
  async improvementRows(project: string) { return (await this.#refreshTaskIndex()).improvementRows(project); }
  async pendingTaskIds() { return (await this.#refreshTaskIndex()).messages(); }
  async featureFinishes() {
    const index = await this.#refreshTaskIndex();
    return (project: string, branch: string) => index.hasFinish(project, branch);
  }
  unreadableTaskFolder(project: string) {
    const parent = join(this.root, 'projects', project, 'tasks');
    for (const dir of this.#unreadable.keys()) if (dirname(dir) === parent) return relative(this.root, dir);
  }
  async listTasks(project?: string, selection?: SchedulerRead): Promise<Task[]> {
    if (selection) {
      const index = await this.#refreshTaskIndex();
      if (selection.pending) {
        selection.pending.clear();
        for (const id of index.messages()) selection.pending.add(id);
      }
      const rows = index.schedulerRows(selection.include ?? [], selection.finished, selection.startupFinished)
        .filter(row => !project || row.project === project);
      const tasks = await this.#readTasksIn(rows.map(row => row.dir), this.#readTask);
      if (selection.unreadable) {
        selection.unreadable.clear();
        for (const id of this.#unreadable.values()) selection.unreadable.add(id);
      }
      // A write between selection and loading can introduce a reference we didn't select.
      const selected = new Map(rows.map(row => [row.id, row]));
      for (const task of tasks) {
        const row = selected.get(task.id);
        if (!row || row.state !== task.state || task.after?.some(id => !row.after?.includes(id)) ||
            task.overlap?.task !== row.overlap || task.reverts?.task !== row.reverts?.task || row.undone && !task.undone) {
          if (row) index.invalidate(row.project, row.dir, 'task.md');
          throw new Error('Task references changed while loading the scheduler pass');
        }
      }
      return structuredClone(tasks);
    }
    return structuredClone(await this.#listTaskRecords(project ? [await this.getProject(project)] : await this.listProjects(), this.#readTask));
  }
  async listTaskRecordsForDisplay(project?: string): Promise<Readonly<Task>[]> {
    const projects = project ? [await this.getProject(project)] : await this.listProjects();
    const tasks = await this.#listTaskRecords(projects, this.#readTaskRecord);
    if (process.env.NODE_TEST_CONTEXT) tasks.forEach(freezeTaskRecord);
    return tasks;
  }
  async listTaskSummaries<T>(project: string | undefined, projectTask: (task: Readonly<Task>) => T, options?: { unfinished: true }): Promise<T[]> {
    if (options) {
      const rows = (await this.#refreshTaskIndex()).unfinished().filter(row => !project || row.project === project);
      return (await this.#readTasksIn(rows.map(row => row.dir), this.#readTaskRecord)).map(task => structuredClone(projectTask(task)));
    }
    return this.#projectTaskRecords(project ? [await this.getProject(project)] : await this.listProjects(), projectTask);
  }
  async #projectTaskRecords<T>(projects: Project[], projectTask: (task: Readonly<Task>) => T): Promise<T[]> {
    return (await this.#listTaskRecords(projects, this.#readTaskRecord)).map(task => structuredClone(projectTask(task)));
  }
  #readTaskRecord = async (dir: string): Promise<Task> => {
    const task = await this.#watchedRead(this.#taskRecords, dir, async () => {
      if (!this.#watcher) return this.#taskRecord(join(await safePath(dirname(dir), basename(dir)), 'task.md'));
      try { return await this.#taskRecord(await this.#readPath(relative(this.root, dir), 'task.md')); }
      catch (error) {
        // A removal can be reported as a change to task.md before the folder event arrives.
        if (error instanceof ForemanError && error.code === 'NOT_FOUND') this.#taskDirectories.delete(dirname(dir));
        throw error;
      }
    }).catch(error => {
      const message = `Foreman could not read ${relative(this.root, dir)}/task.md.`;
      if (!this.#unreadable.has(dir)) this.changes.emit('warning', message);
      this.#unreadable.set(dir, basename(dir).split('-').slice(0, 2).join('-'));
      throw new UnreadableTask(message, { cause: error });
    });
    this.#unreadable.delete(dir);
    this.observeTaskRead?.(task.id);
    return task;
  };
  async #listTaskRecords(projects: Project[], read: (dir: string) => Promise<Task>): Promise<Task[]> {
    const groups = await Promise.all(projects.map(project => this.#taskDirs(project.id)));
    for (const dir of this.#unreadable.keys()) {
      const project = projects.findIndex(p => p.id === basename(dirname(dirname(dir))));
      if (project >= 0 && !groups[project].paths.has(dir)) this.#unreadable.delete(dir);
    }
    return this.#readTasksIn(groups.flatMap(group => [...group.paths]), read);
  }
  async #readTasksIn(paths: string[], read: (dir: string) => Promise<Task>) {
    const dirs = paths.filter(dir => !creatingTasks.has(dir)), tasks: Task[] = [];
    // Bound concurrent opens when a large data folder is still cold.
    for (let i = 0; i < dirs.length; i += 32) {
      const group = await Promise.all(dirs.slice(i, i + 32).map(dir => read(dir).catch(skipUnreadable)));
      for (const task of group) if (task) tasks.push(task);
    }
    return tasks.sort((a, b) => b.updated.localeCompare(a.updated) || a.id.localeCompare(b.id));
  }
  async #saveTask(path: string, task: Task, previous?: Task): Promise<void> {
    if (!needsStopAdvice(task)) delete task.stop_advice;
    updateRequirements(task, previous);
    dropStaleSnooze(task);
    validateTask(task);
    const { request, plan, result, owner_notes, attachments, ...header } = task;
    const visible = (record: Task) => ({
      ...record, updated: undefined, tests_spent_ms: undefined, tests_round: undefined,
      worker: { ...record.worker, spent_ms: undefined, tokens: undefined },
    });
    const countersOnly = previous?.worker && task.worker && isDeepStrictEqual(visible(previous), visible(task));
    await this.#write(path, markdown(header, taskBody({ request, plan, result, owner_notes })), countersOnly ? { countersOnly } : {});
  }
  async openFeature(project: string, branch: unknown): Promise<string> {
    await this.getProject(project);
    const features = await featuresFor(this, project);
    if (typeof branch !== 'string' || !features.some(feature => feature.branch === branch && feature.state === 'open')) {
      throw new ForemanError('Choose an open feature in this project.');
    }
    if (featureFinish(await this.listTasks(project), branch)) throw new ForemanError('This feature is finishing or has finished.', 409);
    return branch;
  }
  async createTask(project: string, input: TaskInput, prepare?: (task: Task) => Task, beforeCreate?: (tasks: Task[]) => void): Promise<Task> {
    if (input.lane !== undefined && !['fast', 'full'].includes(input.lane)) throw new ForemanError('Choose Quick change or Full process.');
    if (input.category !== undefined && !isCategory(input.category)) throw new ForemanError('Choose a task category.');
    taskCreationKind(input, Boolean(prepare));
    required(input.title, 'a title'); string(input.request, 'request');
    if (input.from_branch !== undefined && !safeBranch(input.from_branch)) throw new ForemanError('Choose a valid local branch to copy.');
    if (input.jira_key !== undefined && (typeof input.jira_key !== 'string' || !/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(input.jira_key))) throw new ForemanError('Enter a Jira issue key.');
    const links = this.#links(input.links ?? []);
    const attachments = this.#attachments(input.attachments ?? [], input.source === 'jira' ? 15 * 1024 * 1024 : undefined);
    const create = () => withLock(join(this.root, 'task-ids'), async () => {
      const p = await this.getProject(project); const settings = await this.readSettings();
      const also = [...new Set(input.also_read)].filter(id => id !== project);
      const others = also.length ? await this.listProjects() : [];
      for (const id of also) {
        const other = others.find(item => item.id === id);
        if (!other) throw new ForemanError(alsoReadError);
        if (other.repo === p.repo) throw new ForemanError(`${other.name} uses the same Git repository as this project, so its files are already in the task's copy. Leave it unticked.`);
      }
      const short = p.task_prefix || project.split('-')[0];
      const all = await this.listTasks();
      beforeCreate?.(all);
      const reserved = [...this.#unreadable].map(([dir, id]) => ({ id, project: basename(dirname(dirname(dir))) }));
      for (const row of await removedFolders(this.root)) for (const entry of await entries(await this.path('removed-projects', row.folder, 'tasks'))) {
        const id = entry.isDirectory() && entry.name.match(/^([a-z0-9]+-\d{4})(?:-|$)/)?.[1];
        if (id) reserved.push({ id, project: row.id });
      }
      const counter = Math.max(0, ...[...all, ...reserved].filter(task => task.project === project || task.id.startsWith(short + '-')).map(task => Number(task.id.split('-').at(-1)))) + 1;
      if (counter > 9999) throw new ForemanError('This project has used all four-digit task numbers.', 409, 'COUNTER_FULL');
      const id = `${short}-${String(counter).padStart(4, '0')}`; const now = new Date().toISOString();
      let task: Task = { id, project, title: input.title.trim(), state: 'inbox', needs_you: false, needs_you_reason: '',
        source: input.source ?? 'direct', ...(input.jira_key ? { jira_key: input.jira_key } : {}), size: 'medium', steps: ['plan', 'code', 'check'], agent: p.agent, model: '', budget: { ...settings.budget },
        created: now, updated: now, request: input.request, plan: '', result: '', owner_notes: '', attachments: [] };
      const reason = requestedStuckReason(task.request);
      if (reason) task.fixes_stuck_reason = reason;
      if (input.category) { task.category = input.category; task.category_source = 'owner'; }
      if (also.length) task.also_read = also;
      if (input.feature !== undefined) {
        if (input.from_branch || input.reverts || input.kind === 'batch') throw new ForemanError('Choose a feature without copying another branch.');
        task.feature = await this.openFeature(project, input.feature);
      }
      if (input.from_branch) task.from_branch = input.from_branch;
      task.links = links;
      const after = this.#after(input.after === undefined ? [] : input.after, all, project, id, task.feature);
      if (after.length) task.after = after;
      if (input.backlog) { task.backlog = true; task.rank = Math.max(0, ...all.filter(t => t.project === project).map(t => t.rank ?? 0)) + 1; }
      if (input.kind === 'batch') task = { ...task, kind: 'batch', steps: ['plan'] };
      if (input.kind === 'research') task = { ...task, kind: 'research', outcome: 'research', steps: ['research'], ...(after.length ? { state: 'queued' as const } : {}), research: {}, budget: { ...(p.research_budget ?? settings.budget) } };
      if (input.deep_review) task = { ...task, ...await deepReviewConfig(this, settings, input.second_opinion) };
      const proposalId = input.proposal_ids?.[0] ?? input.proposal_id;
      if (input.proposal_ids?.length) task.proposal_ids = input.proposal_ids;
      if (proposalId) { task.state = 'landing'; task.proposal_id = proposalId; task.landing = { checks_pending: false }; task.plan = 'Apply the owner-approved file change and land it.'; }
      if (input.reverts) {
        task.reverts = input.reverts;
        task.state = 'landing';
        task.plan = `Undo ${input.reverts.task} by reverting its landing commit.`;
        task.landing = { checks_pending: true };
      }
      if (prepare) task = prepare(task);
      if (!task.kind) await attachFailures(this, task, all, attachments);
      if (task.state === 'stuck') throw new ForemanError('A task can only be stopped through the stop sorter.');
      // Prepared children and chat hand-offs already have their own plan or workflow.
      if (!prepare && !task.kind && !task.reverts && !proposalId && !task.jira_key && task.source === 'direct') {
        if (input.lane === 'fast' && p.fast_lane?.off) throw new ForemanError('Quick changes are turned off in Project settings. Choose Full process.');
        task.lane = input.lane ?? (p.fast_lane?.off || dependencyRequest(task.title + '\n' + task.request) ? 'full' : 'fast');
        task.lane_source = input.lane ? 'owner' : 'auto';
        if (task.lane === 'fast') {
          task.size = 'small';
          task.steps = ['code', 'check'];
          task.plan = 'Quick change: no separate plan. Make the smallest change the request asks for; ask with a decision if it is unclear.';
        }
      }
      const dir = await this.path('projects', project, 'tasks', `${id}-${slug(task.title)}`);
      creatingTasks.add(dir);
      return withLock(join(this.root, id), async () => {
        for (const attachment of attachments) await this.#write(await this.path(relative(this.root, dir), 'attachments', attachment.name), attachment.bytes);
        const event: TaskEvent = { t: now, type: 'created', text: 'Created the task.', data: {} };
        await this.#write(await this.path(relative(this.root, dir), 'events.jsonl'), JSON.stringify(event) + '\n', { event });
        await this.#saveTask(await this.path(relative(this.root, dir), 'task.md'), task);
        return structuredClone(await this.#readTask(dir));
      }).finally(() => creatingTasks.delete(dir));
    });
    return input.feature === undefined ? create() : withLock(await this.path('features', project + '.json'), create);
  }
  #after(input: string[], all: Task[], project: string, self: string, feature?: string): string[] {
    if (!Array.isArray(input) || input.length > 10 || input.some(id => typeof id !== 'string')) throw new ForemanError('Enter up to ten task numbers to wait for.');
    return [...new Set(input.map(entry => {
      const number = entry.trim();
      const id = /^\d{1,4}$/.test(number) ? taskIdForNumber(number, project, all) : number;
      if (id === self) throw new ForemanError('A task cannot wait for itself.');
      if (!/^[a-z0-9]+-\d{4}$/.test(id) || !all.some(task => task.id === id)) throw new ForemanError('Unknown task number: ' + number);
      const dependency = all.find(task => task.id === id)!;
      if ((feature || dependency.feature) && (dependency.project !== project || dependency.feature !== feature)) throw new ForemanError(`Change Starts after on ${self}: ${id} must be on the same branch.`);
      return id;
    }))];
  }
  #links(input: string[]): string[] {
    if (!Array.isArray(input) || input.some(link => typeof link !== 'string')) throw new ForemanError('Enter website links, one per line.');
    const links = input.map(link => link.trim()).filter(Boolean);
    if (links.length > 20 || links.some(link => !/^https?:\/\//.test(link) && !/^[a-z0-9]+-\d{4}$/.test(link) || link.length > 2000)) throw new ForemanError('Use at most 20 website links or task IDs, each up to 2000 characters.');
    return links;
  }
  async assertCanMoveToBacklog(task: Task): Promise<void> {
    if (task.kind === 'batch') throw new ForemanError('A batch cannot be moved to the backlog.', 409);
    if (task.backlog) throw new ForemanError('This task is already in the backlog.', 409);
    if (task.trying?.running) throw new ForemanError('Try it is running for this task. Wait until it finishes.', 409);
    for (const file of ['release.json', 'export.json']) {
      const path = await this.path('projects', task.project, file);
      const running = await readFile(path, 'utf8').then(text => JSON.parse(text)?.running === true).catch(() => false);
      if (running) throw new ForemanError('A release is running. Wait for it to finish, then try again.', 409);
    }
    if (task.state === 'checking') throw new ForemanError('It is checking the work. Wait until it is ready, then ask for changes or cancel it.', 409);
    if (task.state === 'landing') throw new ForemanError("It is merging and pushing, so it can't be moved now.", 409);
    if (!['inbox', 'questions', 'plan-ready', 'queued', 'planning', 'running'].includes(task.state)) throw new ForemanError('Only tasks that have not finished their work can go back to the backlog.', 409);
  }
  async #toBacklog(task: Task, all: Task[], stopRunning?: boolean): Promise<Task> {
    await this.assertCanMoveToBacklog(task);
    if (stopRunning === false && ['planning', 'running'].includes(task.state)) throw new ForemanError('This task has started. Open its task page to stop it and move it to the backlog.', 409);
    return { ...task, state: ['queued', 'running'].includes(task.state) ? 'queued' : 'inbox',
      backlog: true, backlog_ordered: undefined, rank: Math.max(0, ...all.filter(t => t.project === task.project).map(t => t.rank ?? 0)) + 1,
      worker: undefined, overlap: undefined, overlap_ok: undefined, questions: undefined, question_reasons: undefined, needs_you: false, needs_you_reason: '' };
  }
  async editTask(id: string, { stop_running, stop_waiting_on, ...input }: { stop_running?: boolean; stop_waiting_on?: string; category?: Task['category']; title?: string; request?: string; after?: string[]; links?: string[]; backlog?: boolean; feature?: string; overlap_ok?: boolean; review_risk_min?: Task['review_risk_min'] }, stepRunning = () => false): Promise<Task> {
    const all = input.backlog === true ? await this.listTasks() : [];
    let from: Task['state'] | undefined;
    let released = false;
    const move = { locks: [] as string[], waiters: new Map<Task, Task>() };
    const edit = () => this.updateTask(id, async task => {
      if (input.review_risk_min !== undefined) {
        const level = input.review_risk_min;
        if (Object.keys(input).length !== 1 || !['normal', 'high'].includes(level)) throw new ForemanError('Choose a higher review risk.');
        if (task.kind || !['inbox', 'plan-ready', 'queued', 'stuck'].includes(task.state) || stepRunning())
          throw new ForemanError('Raise review risk before work starts or while the task is stopped.', 409);
        if (task.review_risk_min === 'high' || task.review_risk?.level === 'high' ||
          level === 'normal' && (task.review_risk_min === 'normal' || task.review_risk?.level === 'normal'))
          throw new ForemanError('This task already has that review risk or higher.', 409);
        return { ...task, review_risk_min: level };
      }
      if (input.category !== undefined) {
        if (!isCategory(input.category)) throw new ForemanError('Choose a task category.');
        if (['done', 'cancelled'].includes(task.state)) throw new ForemanError('This task is finished.', 409);
        task.category = input.category;
        task.category_source = 'owner';
        if (Object.keys(input).length === 1) return task;
      }
      if (task.backlog && (await this.listTasks(task.project)).some(b => b.kind === 'batch' && !['done', 'cancelled'].includes(b.state) && b.batch!.items.includes(id))) throw new ForemanError('This item is in an open batch. Approve or cancel the batch before changing it.', 409);
      if (input.backlog === true && Object.keys(input).length === 1) {
        from = task.state;
        return this.#toBacklog(task, all, stop_running);
      }
      if (input.feature !== undefined) {
        if (Object.keys(input).length !== 1) throw new ForemanError('Move the task separately from other edits.', 409);
        const problem = featureMoveProblem(task, stepRunning());
        if (problem) throw new ForemanError(problem, 409);
        const feature = input.feature === '' ? undefined : await this.openFeature(task.project, input.feature);
        if (feature === task.feature) return task;
        await checkFeatureMove(this, task, feature);
        const running = featureMoveProblem(task, stepRunning());
        if (running) throw new ForemanError(running, 409);
        await checkFeatureWaiters(this, task, feature, move, (waiter, projected) =>
          this.#after(waiter.after ?? [], projected, waiter.project, waiter.id, feature));
        return moveToFeature(task, feature);
      }
      if (input.overlap_ok !== undefined) {
        if (task.state !== 'queued' || input.overlap_ok !== true || Object.keys(input).length !== 1 || !task.overlap) throw new ForemanError('Only a task waiting for overlapping files can start anyway.', 409);
        return { ...task, overlap_ok: true, overlap: undefined };
      }
      if (stop_waiting_on !== undefined) {
        const remaining = task.after?.filter(dependency => dependency !== stop_waiting_on);
        if (Object.keys(input).length !== 1 || !task.after?.includes(stop_waiting_on) ||
            !Array.isArray(input.after) || JSON.stringify(remaining) !== JSON.stringify(input.after)) {
          throw new ForemanError('Starts after changed. Choose Move task again to see what still needs to change.', 409);
        }
        return { ...task, after: remaining?.length ? remaining : undefined, after_hint: undefined };
      }
      if (task.state !== 'inbox' && !(input.title !== undefined && Object.keys(input).length === 1) && !(['plan-ready', 'queued'].includes(task.state) && input.after !== undefined && Object.keys(input).length === 1) && !(task.state === 'queued' && task.backlog && input.backlog === false && Object.keys(input).length === 1)) throw new ForemanError('Only tasks that have not started can be edited.', 409);
      if (input.title !== undefined) { required(input.title, 'a title'); task.title = input.title.trim(); }
      if (input.request !== undefined) {
        string(input.request, 'request');
        if (task.request !== input.request) {
          delete task.package_fact;
          delete task.package_plan_done;
        }
        task.request = input.request;
        task.fixes_stuck_reason = requestedStuckReason(input.request);
      }
      if (input.title !== undefined || input.request !== undefined) planDependencyEdit(task);
      if (input.after !== undefined) {
        const after = this.#after(input.after, await this.listTasks(), task.project, id, task.feature);
        task.after = after.length ? after : undefined;
        if (task.kind === 'research' && task.state === 'inbox' && after.length) task.state = 'queued';
        delete task.after_hint;
      }
      if (input.links !== undefined) task.links = this.#links(input.links);
      if (input.backlog !== undefined) {
        if (typeof input.backlog !== 'boolean') throw new ForemanError('Choose whether to keep the task in the backlog.');
        if (input.backlog && !task.backlog) {
          from = task.state;
          return this.#toBacklog(task, all);
        }
        released = Boolean(task.backlog && !input.backlog); task.backlog = input.backlog;
      }
      return task;
    }, input.feature === undefined ? undefined : move);
    const editWaits = () => withLock(join(this.root, 'task-ids'), async () => {
      if (input.feature !== undefined) move.locks = [...featureWaiters(id, await this.listTasks()).keys()].map(t => t.id).sort();
      return edit();
    });
    const task = input.feature === undefined ? await (input.after === undefined && stop_waiting_on === undefined ? edit() : editWaits()) :
      await withLock(await this.path('features', (await this.getTask(id)).project + '.json'), editWaits);
    for (const waiter of move.waiters.keys()) await this.appendEvent(waiter.id, { t: task.updated, type: 'edited', text: `Followed ${id} to ${task.feature ?? 'the project base'}.`, data: {} });
    await this.appendEvent(id, { t: new Date().toISOString(), type: from ? 'backlogged' : released ? 'released' : 'edited', text: from ? 'Moved back to the backlog.' : input.overlap_ok ? 'The owner chose Start anyway.' : released ? 'Started the backlog task.' : 'Edited the task.', data: from ? { from, to: task.state } : {} });
    return task;
  }
  async prepareBacklogSelection(project: string, selection: { id: string; after: (task: Readonly<Task>) => string[]; auto_plan?: boolean }[], destination?: { feature?: string }) {
    const prepare = () => withLock(join(this.root, 'task-ids'), async () => {
      if (destination?.feature) await this.openFeature(project, destination.feature);
      const all = await this.listTasks();
      const byId = new Map(all.map(task => [task.id, task]));
      for (const item of selection) {
        const task = byId.get(item.id);
        if (!task || task.project !== project || !task.backlog || !['inbox', 'queued'].includes(task.state)) throw new ForemanError('An item has left the backlog. Refresh the list and choose again.', 409);
        if (destination && task.feature !== destination.feature) {
          const problem = featureMoveProblem(task);
          if (problem || task.base || task.worktree || task.branch) throw new ForemanError(problem || `Move ${task.title} from its task page before starting it on a different branch.`, 409);
          task.feature = destination.feature;
        }
        const after = item.after(task);
        task.after = after.length ? after : undefined;
      }
      for (const item of selection) {
        const task = byId.get(item.id)!;
        const downstream = all.filter(other => other.after?.includes(task.id));
        const after = this.#after(task.after ?? [], all, project, task.id, task.feature);
        for (const other of downstream) this.#after(other.after!, all, other.project, other.id, other.feature);
        const pending = [...after], seen = new Set<string>();
        while (pending.length) {
          const id = pending.pop()!;
          if (id === task.id) throw new ForemanError(`Move ${task.title} below the tasks it starts after.`, 409);
          if (seen.has(id)) continue;
          seen.add(id);
          pending.push(...(byId.get(id)?.after ?? []));
        }
      }
      for (const item of selection) {
        const prepared = byId.get(item.id)!;
        await this.updateTask(item.id, task => {
          if (!task.backlog || !['inbox', 'queued'].includes(task.state)) throw new ForemanError('An item has already started. Refresh the list and choose again.', 409);
          const moved = task.feature !== prepared.feature;
          return { ...task, after: prepared.after, feature: prepared.feature,
            ...(moved ? { after_hint: undefined, overlap: undefined, overlap_ok: undefined } : {}),
            ...(item.auto_plan ? { auto_plan: true } : {}) };
        });
      }
    });
    return destination ? withLock(await this.path('features', project + '.json'), prepare) : prepare();
  }
  async orderBacklog(project: string, ids: string[]): Promise<void> {
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string') || new Set(ids).size !== ids.length) throw new ForemanError('Choose a task order.');
    for (const id of ids) if ((await this.getTask(id)).project !== project) throw new ForemanError('Choose tasks from this project.');
    for (const [rank, id] of ids.entries()) await this.updateTask(id, task => ({ ...task, rank, backlog_ordered: true }));
  }
  #attachments(input: AttachmentInput[], maxBytes = 10 * 1024 * 1024): { name: string; bytes: Buffer }[] {
    if (!Array.isArray(input) || input.length > 20) throw new ForemanError('Attach at most 20 files.');
    const names = new Set<string>();
    return input.map(item => {
      if (!item || typeof item !== 'object') throw new ForemanError('Each attachment needs a name and base64 content.');
      const name = component(item.name, 'attachment name');
      if (name.length > 180 || names.has(name)) throw new ForemanError('Use a unique attachment name of at most 180 characters.');
      names.add(name);
      if (typeof item.base64 !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(item.base64)) throw new ForemanError('The attachment content must be valid base64.');
      const bytes = Buffer.from(item.base64, 'base64');
      if (bytes.length > maxBytes) throw new ForemanError(`Each attachment must be ${maxBytes / 1024 / 1024} MB or smaller.`, 413);
      return { name, bytes };
    });
  }
  async readAttachment(id: string, name: string): Promise<Buffer> {
    const path = await this.#insideTask(id, 'attachments', component(name, 'attachment name'));
    try { return await readFile(path); } catch (error) { if (missing(error)) throw new ForemanError('That attachment could not be found.', 404, 'NOT_FOUND'); throw error; }
  }
  /** The saved output of one check run, e.g. "3/gate-tests-0.log"; last 400 lines by default. */
  async readRunLog(id: string, file: string, full = false): Promise<string> {
    if (!/^\d+\/[A-Za-z0-9._-]+\.log$/.test(file)) throw new ForemanError('That output could not be found.', 404, 'NOT_FOUND');
    try {
      const text = stripVTControlCharacters(await readFile(await this.#insideTask(id, 'runs', ...file.split('/')), 'utf8')).replace(/\r\n?/g, '\n').trimEnd();
      return full ? text : text.split('\n').slice(-400).join('\n');
    }
    catch (error) { if (missing(error)) throw new ForemanError('That output is no longer on disk.', 404, 'NOT_FOUND'); throw error; }
  }
  async readRunImage(id: string, file: string): Promise<Buffer> {
    if (!/^\d+\/snapshots\/[A-Za-z0-9._-]+\.png$/.test(file)) throw new ForemanError('That screenshot could not be found.', 404, 'NOT_FOUND');
    try { return await readFile(await this.#insideTask(id, 'runs', ...file.split('/'))); }
    catch (error) { if (missing(error)) throw new ForemanError('That screenshot is no longer on disk.', 404, 'NOT_FOUND'); throw error; }
  }
  async writeAttachment(id: string, attachment: AttachmentInput, maxBytes = 10 * 1024 * 1024): Promise<Task> {
    const [file] = this.#attachments([attachment], maxBytes);
    return withLock(join(this.root, id), async () => { await this.#write(await this.#insideTask(id, 'attachments', file.name), file.bytes); return this.getTask(id); });
  }
  async updateTask(id: string, update: (task: Task) => Task | Promise<Task>, move?: { locks: string[]; waiters: Map<Task, Task> }, options?: { preserveUpdated: boolean }): Promise<Task> {
    return withLock(join(this.root, id), () => withWaiterLocks(this.root, move?.locks ?? [], async () => {
      const task = await this.getTask(id); const next = await update(structuredClone(task));
      if (next.id !== task.id || next.project !== task.project) throw new ForemanError('A task cannot change its id or project.');
      if (task.state !== 'stuck' && next.state === 'stuck') throw new ForemanError('A task can only be stopped through the stop sorter.');
      next.updated = options?.preserveUpdated ? task.updated : new Date().toISOString();
      if (move?.waiters.size) await saveFeatureMove(this, task, next, move.waiters, (path, record, previous) => this.#saveTask(path, record, previous));
      else await this.#saveTask(await this.taskFile(id), next, task);
      return this.getTask(id);
    }));
  }
  async transition(id: string, action: Action, note?: string, guard?: { beforeSave?: (task: Task) => Promise<void>; review?: string; epoch?: string; state?: Task['state']; event?: string; after?: string[] }, input: { ask?: import('./owner-asks.ts').OwnerAsk; warning?: string; auto?: boolean; requirePlanApproval?: boolean; planEstimate?: Task['plan_risk']; autoPlanRisk?: Task['plan_risk']; remove_after?: string[]; build?: string; land_first?: boolean; feature_message?: unknown; feature_recheck?: boolean; answers?: string[]; waive?: string[]; block_only?: string; landed?: { commit: string; text: string; members: string[]; test_ms: number } } = {}): Promise<TransitionResult> {
    if (note !== undefined) string(note, 'note');
    if (input.build !== undefined) string(input.build, 'build');
    const landingAction = ['accept', 'accept-anyway', 'use-resolution', 'retry', 'more-budget'].includes(action);
    for (const listener of this.changes.listeners('before-transition')) await (listener as any)(id, action);
    const apply = () => withLock(join(this.root, id), async (): Promise<TransitionResult> => {
      const task = await this.getTask(id);
      if (guard && (guard.review !== undefined && guard.review !== JSON.stringify(task.merge_review) || guard.after && guard.after.join() !== task.after?.join() || guard.epoch !== undefined && task.worker?.epoch !== guard.epoch || guard.state !== undefined && task.state !== guard.state || guard.event !== undefined && transitionStamp(await this.readEvents(id)) !== guard.event)) return { ok: false, error: { code: 'INVALID_ACTION', message: 'The owner has changed this task.' } };
      const featureBranch = task.feature ?? (task.feature_work?.action === 'sync' ? task.feature_work.branch : undefined);
      if (featureBranch && landingAction &&
          !(await featuresFor(this, task.project)).some(feature => feature.branch === featureBranch && feature.state === 'open')) {
        return { ok: false, error: { code: 'INVALID_ACTION', message: 'This feature is closed.' } };
      }
      if (input.ask?.default === 'checks' || input.ask?.default === 're-plan-with-answers') {
        const event = { t: new Date().toISOString(), type: 'ask-default',
          text: input.ask.default === 'checks' ? 'You already answered this and nothing changed since, so Foreman took the default: checking the work on the branch.' : 'Planning again with your earlier answers.',
          data: { action, ask: input.ask, answer: note } };
        await this.#appendEvent(id, event);
        return { ok: true, task, event };
      }
      const selected = action === 'choose' ? input.answers : undefined;
      if (selected !== undefined) {
        const decision = task.decision;
        if (task.state !== 'decision' || !decision?.multi || decision.gate ||
            !Array.isArray(selected) || !selected.length || new Set(selected).size !== selected.length ||
            !selected.every(answer => decision.choices.some(c => c.action !== 'none' && answer === c.label + ' — ' + c.effect))) {
          throw new ForemanError('Reload the decision and select one or more available improvements.');
        }
        note = selected[0];
      }
      if (action === 'answer' && task.state === 'questions') {
        const questions = task.questions ?? [];
        if (input.answers !== undefined) {
          if (!Array.isArray(input.answers) || input.answers.length !== questions.length || !input.answers.every(answer => typeof answer === 'string' && answer.trim())) throw new ForemanError('Answer each question in the same order.');
          note = questions.map((question, i) => `Question: ${question}\nAnswer: ${input.answers![i].trim()}`).join('\n\n');
        } else {
          // Telegram replies answer the question set in one free-text message.
          if (!note?.trim()) throw new ForemanError('Answer each question in the same order.');
          note = questions.map(question => `Question: ${question}`).join('\n') + `\nAnswer: ${note.trim()}`;
        }
      }
      if (action === 'stuck' && task.mismatch?.data_file && note?.startsWith('Wrong project')) note = dataFileReason;
      let result = transition(input.ask?.default === 'queue' ? { ...task, auto_plan: true } : task, action, note, input);
      if (!result.ok) return result;
      // Older picture failures exhausted fix rounds before Foreman could update them.
      if (action === 'retry' && !note?.trim() && result.task.state === 'queued' && !result.task.worker && task.worker?.result) {
        const failed = task.gates?.filter(g => g.status === 'failed') ?? [];
        const pictures = await Promise.all(failed.map(async g =>
          !!g.log && picturesOnly(sortFailures(await this.readRunLog(id, g.log, true).catch(() => '')))));
        if (pictures.length && pictures.every(Boolean)) {
          result.task.worker = { epoch: randomUUID(), spent_ms: 0, tokens: 0, result: task.worker.result };
        }
      }
      if (action === 'stuck') {
        result = taskStop(task, result, guard?.epoch && task.worker && !input.remove_after ? await this.readEvents(id) : undefined);
        if (result.event.data.hiccup) input = { auto: true };
        if ((result.event.data.landing_network === 'exhausted' || result.event.data.base_check_exhausted) && input.ask?.quiet) input = { ...input, ask: { ...input.ask, quiet: false } };
      }
      if (result.event.type === 'stuck' && task.worktree) {
        try { result.event.data.head = (await run('git', ['rev-parse', 'HEAD'], { cwd: task.worktree, timeout: 5000 })).stdout.trim(); } catch {}
        try {
          const project = await this.getProject(task.project);
          result.event.data.base_tip = await baseHead(project.repo, AbortSignal.timeout(5000), project.base);
        } catch {}
      }
      if (input.ask?.default === 'queue') result.task.auto_plan = task.auto_plan;
      result.task.circling_warning = input.warning;
      if (input.ask?.quiet) result.task.needs_you = false;
      if (input.warning) result.event.data.warning = input.warning;
      if (input.ask) result.event.data.ask = input.ask;
      if (input.auto) result.event.data.auto = true;
      if (action === 'approve' && task.plan_stale) {
        result.task.plan_version = PLAN_VERSION;
        delete result.task.plan_stale;
      }
      if (action === 'stuck' && input.remove_after) {
        const remaining = task.after?.filter(id => !input.remove_after!.includes(id));
        result.task.after = remaining?.length ? remaining : undefined;
      }
      if (!input.auto && task.review_risk?.level === 'high' && ['choose', 'retry', 'accept-anyway'].includes(action)) {
        const reviews = await this.readReviews(id);
        const arbitration = action === 'choose' ? Object.values(task.arbitration ?? {}).find(entry => entry.phase === 'decision') : undefined;
        const arbitrationAnswer = arbitrationChoice(note);
        for (const gate of task.gates ?? []) {
          if (gate.key !== 'review' && gate.key !== 'security') continue;
          const review = reviews.findLast(r => r.gate === gate.key);
          if (!review || gate.commit !== review.commit || gate.context_hash !== review.context_hash) continue;
          const scoped = action === 'choose' && task.decision?.gate === gate.key;
          const ruled = arbitration?.scoped_review_id === review.id && arbitrationAnswer >= 0;
          const correctedRetry = action === 'retry' && gate.status === 'pending' &&
            gate.detail === 'An owner marked a finding wrong. Try again to rerun this check.';
          const failedDecision = gate.status === 'failed' && (action === 'accept-anyway' || action === 'retry' && (
            task.needs_you_reason.startsWith(`${gate.name} still fails`) ||
            task.needs_you_reason.startsWith(`${landingCheckStop} ${gate.name} still fails`)));
          if (!scoped && !ruled && !correctedRetry && !failedDecision) continue;
          const scope = result.task.review_scope?.[gate.key];
          const newWaivers = scope?.waived?.filter(id => !task.review_scope?.[gate.key as 'review' | 'security']?.waived?.includes(id));
          recordReviewOutcomes(result.task, review, (finding, index) => {
            if (finding.correction?.by === 'arbiter') return;
            const item = review.classified?.blocking[index];
            if (action === 'accept-anyway' || ruled && arbitrationAnswer === 1 || finding.correction?.by === 'owner'
                || scoped && item && (scope?.waived?.includes(item.id) || scope?.block_only === 'P1' && item.priority !== 'P1' && !/^W-[0-9a-f]{6} /.test(item.text)))
              return 'waived';
            if (scoped && newWaivers?.length && !input.block_only && !note?.startsWith('Fix only the P1s') && !note?.startsWith('Split this task')) return;
            if (action === 'retry' && task.review_outcomes?.[finding.same_as ?? finding.id]?.outcome === 'waived') return;
            return 'upheld';
          });
        }
      }
      if (action === 'accept-anyway') {
        if (task.secrets?.found) result.event.text = 'Allowed the flagged lines once as not secrets; landing it now.';
        const reviews = await this.readReviews(id);
        result.event.data.accepted_findings = (task.gates ?? []).filter(g => g.status === 'failed').flatMap(gate => {
          const latest = reviews.findLast(r => r.gate === gate.key);
          return latest?.result === 'failed' ? latest.findings.map(f => f.same_as && latest.reused_from ? f.same_as : f.id) : [];
        });
      }
      if (action === 'accept' && result.task.feature_work?.action === 'finish') {
        const feature = result.task.feature_work;
        if (input.feature_message !== undefined) {
          if (typeof input.feature_message !== 'string' || !input.feature_message.trim() || input.feature_message.length > 4000 || input.feature_message.includes('\0')) {
            throw new ForemanError('Enter a commit message between 1 and 4,000 characters.');
          }
          feature.commit_message = input.feature_message.trim();
        }
        if (input.feature_recheck) {
          feature.reviewed_base = undefined;
          feature.reviewed_tree = undefined;
          feature.checks = undefined;
          feature.checked_at = undefined;
          result.task.landing = { ...result.task.landing, checks_pending: true };
        }
      }
      if (action === 'accept' || action === 'accept-anyway') {
        if (typeof input.land_first === 'boolean') result.task.land_first = input.land_first || undefined;
        result.task.build = task.feature || task.feature_work ? undefined : input.build?.trim() || undefined;
        if (result.task.build) await withLock(join(this.root, 'project-input'), async () => {
          await this.writeProject({ ...await this.getProject(task.project), last_build: result.task.build });
        });
      }
      if (action === 'landed' && input.landed) {
        result.task.landed_commit = input.landed.commit;
        result.event.text = input.landed.text;
        Object.assign(result.event.data, { batch: input.landed.members, test_ms: input.landed.test_ms });
      }
      if (action === 'landed' && task.worker?.landing_network_retry) {
        result.event.text = input.landed ? `${landingNetworkRecovered} ${result.event.text}` : landingNetworkRecovered;
        delete result.task.worker?.landing_network_retry;
      }
      if (needsStopAdvice(result.task) && result.event.data.to === result.task.state && !result.event.data.hiccup) {
        const advice = recordedStopAdvice(result.task) ?? await this.suggestStopAdvice?.(result.task).catch(() => undefined);
        result.task.stop_advice = advice ?? '';
        result.event.data.stop_advice = result.task.stop_advice;
      }
      await guard?.beforeSave?.(task);
      if (selected && selected.length > 1) {
        const existing = await this.listTasks(task.project);
        for (const answer of selected.slice(1)) {
          const choice = task.decision!.choices.find(c => answer === c.label + ' — ' + c.effect)!;
          // A retry after a partial write should reuse children already saved.
          if (existing.some(child => child.after?.includes(id) && child.links?.includes(id) &&
              child.request === answer && child.state !== 'cancelled')) continue;
          await this.createTask(task.project, { title: choice.label, request: answer,
            feature: task.feature, links: [id], after: [id] });
        }
      }
      if (action === 'landed') await recordSpec(this, result.task);
      await this.#appendEvent(id, result.event);
      if (note?.trim() && !['stuck', 'package-replan', 'start-planning', 'plan-ready', 'queue', 'start', 'check', 'ready', 'landed', 'ask'].includes(action)) await this.#appendEvent(id, { t: result.event.t, type: 'owner-note', text: note.trim(), data: {} });
      await this.#saveTask(await this.taskFile(id), result.task, task);
      const saved = await this.getTask(id);
      this.changes.emit('transition', saved, result.event);
      return { ...result, task: saved };
    });
    if (landingAction) {
      const task = await this.getTask(id);
      return withLock(await this.path('features', task.project + '.json'), apply);
    }
    return apply();
  }
  async chatPath(scope: 'task' | 'project', id: string, ...parts: string[]): Promise<string> {
    if (scope === 'task') return this.#insideTask(id, ...parts);
    await this.getProject(id); return this.path('projects', projectId(id), ...parts);
  }
  async readChat(scope: 'task' | 'project', id: string): Promise<ChatMessage[]> {
    return this.#readChat(await this.chatPath(scope, id, 'chat.jsonl'));
  }
  async #readChat(path: string): Promise<ChatMessage[]> {
    const lines = jsonLines<ChatMessage>(await textFile(path, ''));
    // Append-only updates retain the file contract while readers see each message's latest version.
    return [...new Map(lines.map(message => [message.id, message])).values()];
  }
  #taskPendingChats(dir: string) {
    return this.#watchedRead(this.#pendingChats, dir, async () =>
      (await this.#readChat(await this.#readPath(relative(this.root, dir), 'chat.jsonl')))
        .filter(message => message.role === 'you' && ['sent', 'waiting'].includes(message.state)));
  }
  async pendingChat(scope: 'task' | 'project', id: string, currentId?: string): Promise<ChatMessage | undefined> {
    const dir = scope === 'task' ? await this.#findTaskDir(id) : join(this.root, 'projects', projectId(id));
    if (!this.#watcher && scope === 'project') await this.getProject(id);
    return structuredClone((await this.#taskPendingChats(dir)).find(message => message.id !== currentId));
  }
  async #chatArchives(scope: 'task' | 'project', id: string) {
    return jsonLines<{ id: string; messages: ChatMessage[] }>(await textFile(await this.chatPath(scope, id, 'chat-archives.jsonl'), ''));
  }
  async chatConversation(scope: 'task' | 'project', id: string, earlier?: string) {
    const archives = await this.#chatArchives(scope, id);
    let messages = await this.readChat(scope, id);
    const owners = new Map(archives.flatMap(archive => archive.messages.map(message => [message.id, archive.id] as const)));
    if (scope === 'task') {
      const belongsTo = (message: ChatMessage) => owners.get(message.id) ?? owners.get(message.reply_to ?? '');
      messages = messages.filter(message => belongsTo(message) === earlier);
    } else if (earlier) {
      messages = archives.find(archive => archive.id === earlier)?.messages ?? [];
    }
    if (earlier && !archives.some(archive => archive.id === earlier)) throw new ForemanError('That conversation could not be found. Choose another conversation.', 404);
    const conversations = archives.map(archive => {
      const first = archive.messages.find(message => message.role === 'you') ?? archive.messages[0];
      return { id: archive.id, title: first.text.trim().split('\n')[0].slice(0, 90) || 'Conversation with images', t: first.t };
    }).reverse();
    return { messages, conversations };
  }
  async archiveChat(scope: 'task' | 'project', id: string) {
    const path = await this.chatPath(scope, id, 'chat-archives.jsonl');
    await withLock(await this.chatPath(scope, id, 'chat-suggestions'), async () => {
      const { messages } = await this.chatConversation(scope, id);
      if (scope === 'task' && messages.some(m => m.role === 'you' && ['sent', 'waiting'].includes(m.state))) {
        throw new ForemanError('Wait for Foreman to finish before starting a new conversation.', 409);
      }
      if (messages.length && !(await this.#chatArchives(scope, id)).some(archive => archive.id === messages[0].id)) {
        await this.#write(path, await textFile(path, '') + JSON.stringify({ id: messages[0].id, messages }) + '\n');
      }
      if (scope === 'project') {
        // Attachment URLs in saved transcripts still point to the original images.
        for (const name of ['chat.jsonl', 'chat-session.json', 'chat-runs']) {
          const file = await this.chatPath(scope, id, name);
          await rm(file, { recursive: true, force: true });
          if (name === 'chat.jsonl') this.#pendingChats.delete(dirname(file));
        }
      }
    });
  }
  async clearProjectChat(id: string): Promise<void> {
    await this.archiveChat('project', id);
  }
  async saveChat(scope: 'task' | 'project', id: string, message: ChatMessage): Promise<ChatMessage> {
    const path = await this.chatPath(scope, id, 'chat.jsonl');
    await withLock(path, async () => { await this.#write(path, await textFile(path, '') + JSON.stringify(message) + '\n', { chat: { scope, id, message } }); });
    return message;
  }
  async sendChat(scope: 'task' | 'project', id: string, text: string, attachments: AttachmentInput[] = [], source?: ChatMessage['source'], beforeSave?: (message: ChatMessage) => Promise<unknown>): Promise<{ message: ChatMessage; suggest_action?: ChatMessage['suggest_action'] }> {
    return withLock(await this.chatPath(scope, id, 'chat-control'), () => this.#sendChat(scope, id, text, attachments, source, beforeSave));
  }
  async #invalidateWaiverResult(task: Task) {
    if (!task.worker?.result) return;
    if (task.state === 'decision' && ['review', 'security'].includes(task.decision?.gate ?? '') && task.decision?.choices.some(choice => choice.waive?.length) ||
        task.state === 'queued' && (await this.readEvents(task.id)).findLast(event => event.data.to === 'queued')?.data.waiver_recheck) {
      delete task.worker.result;
    }
  }
  async appendTaskChatNote(id: string, text: string): Promise<Task> {
    return this.updateTask(id, async latest => {
      await this.#invalidateWaiverResult(latest);
      return { ...latest, owner_notes: [latest.owner_notes, text].filter(Boolean).join('\n\n') };
    });
  }
  async #sendChat(scope: 'task' | 'project', id: string, text: string, attachments: AttachmentInput[], source?: ChatMessage['source'], beforeSave?: (message: ChatMessage) => Promise<unknown>): Promise<{ message: ChatMessage; suggest_action?: ChatMessage['suggest_action'] }> {
    if (!Array.isArray(attachments) || attachments.length > 5) throw new ForemanError('Attach at most 5 images.');
    const files = this.#attachments(attachments);
    if (files.some(f => !/\.(png|jpe?g|gif|webp)$/i.test(f.name))) throw new ForemanError('Attach PNG, JPEG, GIF or WebP images.');
    if (files.length && text === undefined) text = '';
    if (!files.length) required(text, 'a message');
    string(text, 'message');
    if (text.length > 30000) throw new ForemanError('Keep the message under 30000 characters.');
    const task = scope === 'task' ? await this.getTask(id) : undefined;
    if (task && ['done', 'cancelled', 'landing'].includes(task.state)) throw new ForemanError('This task has ended. Create a new task to continue.', 409);
    const suggest_action = task && ['plan-ready', 'questions', 'ready', 'stuck'].includes(task.state) && /^(?:(?:please|(?:can|could|would) you(?: please)?|I (?:want|need) (?:you )?to)\s+)?(?:change|fix|update|add|remove|replace|implement|rewrite|retry|try|use|make|do|switch|run|rename|delete|create|move|set|ensure|stop|revert|apply|enable|disable)\b/i.test(text.trim())
      ? task.state === 'plan-ready' || task.state === 'questions' ? 'change-plan' : task.state === 'ready' ? 'request-changes' : 'retry' : undefined;
    const note = task && ['inbox', 'queued'].includes(task.state);
    if (note || task && ['planning', 'running', 'checking'].includes(task.state)) await this.appendTaskChatNote(id, text.trim());
    const images = [];
    for (const file of files) {
      const name = `${randomUUID()}-${file.name.slice(-140)}`;
      if (scope === 'task') await this.writeAttachment(id, { name, base64: file.bytes.toString('base64') });
      else await this.#write(await this.chatPath(scope, id, 'chat-attachments', name), file.bytes);
      images.push({ name, url: `/api/${scope === 'task' ? 'tasks' : 'projects'}/${id}/${scope === 'project' ? 'chat/' : ''}attachments/${encodeURIComponent(name)}` });
    }
    const message: ChatMessage = { id: randomUUID(), t: new Date().toISOString(), role: 'you', text: text.trim(), attachments: images, ...(source ? { source } : {}), state: note ? 'answered' : 'sent', ...(suggest_action ? { suggest_action } : {}) };
    await beforeSave?.(message);
    await this.saveChat(scope, id, message);
    if (task) await this.appendEvent(id, { t: message.t, type: 'owner-chat', text: `You: ${text.trim()}`, data: {} });
    return { message, ...(suggest_action ? { suggest_action } : {}) };
  }
  async readChatAttachment(scope: 'project', id: string, name: string): Promise<Buffer> {
    try { return await readFile(await this.chatPath(scope, id, 'chat-attachments', component(name, 'attachment name'))); }
    catch (error) { if (missing(error)) throw new ForemanError('That attachment could not be found.', 404); throw error; }
  }
  async amendTask(id: string, text: string): Promise<Task> {
    required(text, 'text to add');
    if (text.length > 30000) throw new ForemanError('Keep the addition under 30000 characters.');
    const task = await this.updateTask(id, async task => {
      if (task.state === 'landing') throw new ForemanError('This task is landing. Press New task from this for more work.', 409);
      if (['done', 'cancelled'].includes(task.state)) throw new ForemanError('This task has ended.', 409);
      await this.#invalidateWaiverResult(task);
      task.request += '\n\nAdded from chat:\n' + text.trim();
      delete task.package_fact;
      delete task.package_plan_done;
      planDependencyEdit(task);
      return task;
    });
    await this.appendEvent(id, { t: new Date().toISOString(), type: 'owner-chat', text: text.trim(), data: {} });
    return task;
  }
  async readAllowance(): Promise<Partial<Record<Agent, Allowance>>> {
    return json(await textFile(await this.path('allowance.json'), '{}'), 'allowance');
  }
  async noteAllowance(agent: Agent, reading: Allowance) {
    const path = await this.path('allowance.json');
    await withLock(path, async () => { await this.#write(path, JSON.stringify({ ...await this.readAllowance(), [agent]: reading }) + '\n'); });
  }
  async chatPauses(): Promise<Partial<Record<'claude' | 'codex', { agent: 'claude' | 'codex'; kind: 'auth' | 'limit' | 'upgrade'; until: number; since?: number }>>> {
    return json(await textFile(await this.path('chat-pauses.json'), '{}'), 'chat pauses');
  }
  async pauseChat(agent: 'claude' | 'codex', pause: { kind: 'auth' | 'limit' | 'upgrade'; until: number; since?: number }): Promise<void> {
    const path = await this.path('chat-pauses.json');
    await withLock(path, async () => {
      const pauses = await this.chatPauses(), previous = pauses[agent];
      if (previous?.kind === 'upgrade' && previous.until > Date.now() && pause.kind !== 'upgrade') return;
      const since = pause.kind === 'auth' && previous?.kind === 'auth' && previous.until > Date.now()
        ? previous.since ?? pause.since : pause.since;
      await this.#write(path, JSON.stringify({ ...pauses, [agent]: { ...pause, agent, since } }) + '\n');
    });
  }
  async clearChatAuth(agent: Agent, checkedAt: number): Promise<void> {
    const path = await this.path('chat-pauses.json');
    await withLock(path, async () => {
      const pauses = await this.chatPauses(), pause = pauses[agent];
      if (pause?.kind !== 'auth' || (pause.since ?? 0) > checkedAt) return;
      delete pauses[agent];
      await this.#write(path, JSON.stringify(pauses) + '\n');
    });
  }
  async readChatSession(id: string): Promise<ChatSession | undefined> {
    const text = await textFile(await this.chatPath('project', id, 'chat-session.json'), '');
    return text ? json<ChatSession>(text, 'chat session') : undefined;
  }
  async writeChatSession(id: string, session: ChatSession): Promise<void> {
    await this.#write(await this.chatPath('project', id, 'chat-session.json'), JSON.stringify(session) + '\n');
  }
  async removeChatUsage(id: string): Promise<void> {
    const dir = await this.chatPath('project', id, 'chat-runs');
    const starts = new Set<string>();
    for (const number of await readdir(dir).catch(() => [])) {
      if (/^[1-9]\d*$/.test(number)) starts.add(json<RunReceipt>(await textFile(join(dir, number, 'receipt.json')), 'chat receipt').started);
    }
    await withLock(join(this.root, 'usage'), async () => {
      const usage = (await this.readUsage()).filter(u => u.task !== `chat:${id}` || !starts.has(u.started));
      await this.#write(await this.path('usage.jsonl'), usage.map(u => JSON.stringify(u) + '\n').join(''));
    });
  }
  async writeChatRun(scope: 'task' | 'project', id: string, receipt: RunReceipt, prompt?: string, record = false): Promise<string> {
    if (scope === 'task') {
      if (record) await this.recordRun(id, receipt); else await this.writeRun(id, receipt, prompt === undefined ? undefined : { prompt, transcript: '' });
      return this.#insideTask(id, 'runs', String(receipt.run), 'transcript.jsonl');
    }
    const dir = await this.chatPath(scope, id, 'chat-runs', String(receipt.run));
    if (record && receipt.ended && receipt.skills_used === undefined) receipt.skills_used = detectSkillsUsed(await textFile(join(dir, 'transcript.jsonl'), ''));
    if (prompt !== undefined) { await this.#write(join(dir, 'prompt.md'), prompt); await this.#write(join(dir, 'transcript.jsonl'), ''); }
    await this.#write(join(dir, 'receipt.json'), JSON.stringify(receipt) + '\n');
    if (record) await this.appendUsage({ ...receipt, project: id, task: `chat:${id}` });
    return join(dir, 'transcript.jsonl');
  }
  async readReviews(id: string): Promise<ReviewRecord[]> {
    return jsonLines<ReviewRecord>(await textFile(await this.#insideTask(id, 'reviews.jsonl'), ''));
  }
  async appendReview(id: string, record: ReviewRecord): Promise<void> {
    await withLock(join(this.root, id), async () => {
      const path = await this.#insideTask(id, 'reviews.jsonl');
      await this.#write(path, await textFile(path, '') + JSON.stringify(record) + '\n');
    });
  }
  async updateReview(id: string, rid: string, update: (record: ReviewRecord) => void): Promise<ReviewRecord> {
    return withLock(join(this.root, id), async () => {
      const records = await this.readReviews(id);
      const record = records.find(item => item.id === rid);
      if (!record) throw new ForemanError('This review was not found.', 404);
      update(record);
      await this.#write(await this.#insideTask(id, 'reviews.jsonl'), records.map(item => JSON.stringify(item)).join('\n') + '\n');
      return record;
    });
  }
  async readEvents(id: string): Promise<TaskEvent[]> {
    const events = jsonLines<TaskEvent>(await textFile(await this.#insideTask(id, 'events.jsonl'), ''));
    events.forEach(eventFile); return events;
  }
  async #appendEvent(id: string, event: TaskEvent) {
    eventFile(event); const path = await this.#insideTask(id, 'events.jsonl');
    const previous = await textFile(path, '');
    if (isRepeatedCleanupEvent(previous, event)) return;
    await this.#write(path, previous + (previous && !previous.endsWith('\n') ? '\n' : '') + JSON.stringify(event) + '\n', { event });
    await eventLesson(this, (await this.getTask(id)).project, id, event);
  }
  async appendEvent(id: string, event: TaskEvent): Promise<void> { await withLock(join(this.root, id), () => this.#appendEvent(id, event)); }
  /** Read activity is live only; edits and commands also belong in task history. */
  async activity(id: string, text: string, meaningful = false, wait_kind?: ActivityLine['wait_kind']): Promise<void> {
    await withLock(join(this.root, id), async () => {
      const previous = this.#lastActivity.get(id);
      const saved = previous ? undefined : (await this.readEvents(id)).findLast(event => event.type === 'activity');
      if ((previous?.text ?? saved?.text) === text && (previous?.wait_kind ?? saved?.data.wait_kind) === wait_kind) return;
      this.#lastActivity.set(id, { text, wait_kind });
      if (meaningful) await this.#appendEvent(id, { t: new Date().toISOString(), type: 'activity', text, data: wait_kind ? { wait_kind } : {} });
      else this.#notify(await this.taskFile(id), { activity: { id, text, wait_kind } });
    });
  }
  #runNumber(n: number) { if (!Number.isInteger(n) || n < 1) throw new ForemanError('Choose a positive run number.'); return String(n); }
  async readRunReceipt(id: string, n: number): Promise<RunReceipt> {
    const receipt = json<RunReceipt>(await textFile(await this.#insideTask(id, 'runs', this.#runNumber(n), 'receipt.json')), 'run receipt'); receiptFile(receipt); return receipt;
  }
  async readRuns(id: string): Promise<RunReceipt[]> {
    const dir = await this.#insideTask(id, 'runs');
    const receipts = await Promise.all((await entries(dir)).filter(entry => entry.isDirectory() && /^[1-9]\d*$/.test(entry.name)).sort((a, b) => Number(a.name) - Number(b.name)).map(async entry => {
      try {
        const receipt = json<RunReceipt>(await textFile(await safePath(dir, entry.name, 'receipt.json')), 'run receipt'); receiptFile(receipt); return receipt;
      } catch (error) { if (!(error instanceof ForemanError && error.status === 404)) throw error; }
    }));
    return receipts.filter((receipt): receipt is RunReceipt => receipt !== undefined);
  }
  async readRunTranscript(id: string, n: number): Promise<string> {
    return textFile(await this.#insideTask(id, 'runs', this.#runNumber(n), 'transcript.jsonl'), '');
  }
  async readRunFiles(id: string, n: number): Promise<RunFiles> {
    return { prompt: await textFile(await this.#insideTask(id, 'runs', this.#runNumber(n), 'prompt.md'), ''), transcript: await this.readRunTranscript(id, n) };
  }
  async #writeRun(id: string, receipt: RunReceipt, files?: Partial<RunFiles>) {
    receiptFile(receipt); const n = this.#runNumber(receipt.run);
    if (files?.prompt !== undefined) await this.#write(await this.#insideTask(id, 'runs', n, 'prompt.md'), files.prompt);
    if (files?.transcript !== undefined) await this.#write(await this.#insideTask(id, 'runs', n, 'transcript.jsonl'), files.transcript);
    await this.#write(await this.#insideTask(id, 'runs', n, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n');
  }
  async writeRun(id: string, receipt: RunReceipt, files?: Partial<RunFiles>): Promise<void> { await withLock(join(this.root, id), () => this.#writeRun(id, receipt, files)); }
  async recordRun(id: string, receipt: RunReceipt, files?: Partial<RunFiles>, recovering?: ReadonlySet<string>): Promise<void | false> {
    if (receipt.ended) {
      const saved = { ...await this.readRunFiles(id, receipt.run), ...files };
      receipt.skills_used ??= detectSkillsUsed(saved.transcript);
      const evidence = recordNoteUsage(saved);
      receipt.notes_index_chars = evidence.notes_index_chars;
      if (saved.transcript.trim()) receipt.notes_opened = evidence.notes_opened;
      if (receipt.step !== 'research' && (receipt.step !== 'chat' || receipt.budget_epoch && (receipt.chat_step === 'plan' || receipt.chat_step === 'code'))) {
        if (saved.transcript.trim()) Object.assign(receipt, evidence);
      }
    }
    return withLock(join(this.root, id), async () => {
      const task = await this.getTask(id);
      const usage = { ...receipt, project: task.project, task: id };
      if (recovering) {
        try {
          if (!await this.#appendUsage(usage, { runs: recovering, saveReceipt: () => this.#writeRun(id, receipt, files) })) return;
        } catch (error) {
          if (error === usageChanged) return false;
          throw error;
        }
      } else {
        await this.#writeRun(id, receipt, files);
        await this.appendUsage(usage);
      }
      await appendLesson(this, task.project, { key: `run:${id}:${receipt.run}`, task: id, kind: 'run', tokens: receipt.tokens.input + receipt.tokens.output, run: receipt.run, exit: receipt.exit });
    });
  }
  async recoveryUsage(): Promise<ReadonlySet<string> | undefined> {
    return withLock(join(this.root, 'usage'), async () => {
      const path = await this.path('usage.jsonl'), { stamp } = await usageVersion(path);
      if (stamp !== this.#recoveryUsage?.stamp) {
        this.clearRecoveryUsage();
        const text = await textFile(path, '');
        if ((await usageVersion(path)).stamp !== stamp) return;
        const runs = new Set(this.#usageRecords(text).map(line => usageRun(line.task, line.run)));
        this.#recoveryUsage = { stamp, runs, text };
      }
      return this.#recoveryUsage?.runs;
    });
  }
  endRecoveryUsagePass() { if (this.#recoveryUsage) delete this.#recoveryUsage.text; }
  clearRecoveryUsage() { this.#recoveryUsage = undefined; }
  async appendUsage(usage: Usage): Promise<void> { await this.#appendUsage(usage); }
  async #appendUsage(usage: Usage, recovery?: { runs: ReadonlySet<string>; saveReceipt: () => Promise<void> }) {
    receiptFile(usage); required(usage.project, 'a usage project'); required(usage.task, 'a usage task');
    return withLock(join(this.root, 'usage'), async () => {
      const path = await this.path('usage.jsonl'), cache = this.#recoveryUsage;
      const before = cache && (await usageVersion(path)).stamp;
      const matches = cache !== undefined && cache.stamp === before;
      const run = usageRun(usage.task, usage.run);
      // An outside edit invalidates this pass's run keys. Let the next pass read it once.
      if (recovery && (!matches || recovery.runs !== cache.runs)) throw usageChanged;
      if (recovery?.runs.has(run)) return false;

      const previous = (matches ? cache.text : undefined) ?? await textFile(path, '');
      const text = previous + (previous && !previous.endsWith('\n') ? '\n' : '') + JSON.stringify(usage) + '\n';
      if (!matches) {
        await this.#write(path, text);
        if (cache) this.clearRecoveryUsage();
        return true;
      }

      let staged: string | undefined;
      await atomicWrite(path, text, async temporary => {
        staged = (await usageVersion(temporary)).content;
        if (recovery) {
          if ((await usageVersion(path)).stamp !== before) throw usageChanged;
          await recovery.saveReceipt();
          if ((await usageVersion(path)).stamp !== before) throw usageChanged;
        }
      });
      const written = await usageVersion(path).catch(() => undefined);
      // Rename can change ctime. Check the staged inode, size and mtime before adopting the new stamp.
      if (written && written.content === staged) {
        cache.runs.add(run);
        cache.stamp = written.stamp;
        if (recovery || cache.text !== undefined) cache.text = text;
      } else this.clearRecoveryUsage();
      this.#notify(path);
      return true;
    });
  }
  #usageRecords(text: string) {
    const usage = jsonLines<Usage>(text); usage.forEach(receiptFile); return usage;
  }
  async readUsage(filters: { project?: string; from?: string; to?: string } = {}): Promise<Usage[]> {
    const { from, to } = usagePeriod(filters);
    const usage = this.#usageRecords(await textFile(await this.path('usage.jsonl'), ''));
    return usage.filter(line => (!filters.project || line.project === filters.project) && Date.parse(line.started) >= from && Date.parse(line.started) <= to);
  }
  #noteName(file: string) { component(file.replace(/^(?:research|sources)\//, ''), 'note filename'); if (!file.endsWith('.md')) throw new ForemanError('Use a markdown filename ending in .md.'); return file; }
  async readNote(project: string, file: string): Promise<Note> {
    await this.getProject(project); const path = await this.path('projects', project, 'notes', this.#noteName(file));
    const content = await textFile(path), updated = (await stat(path)).mtime.toISOString();
    const first_saved = (await textFile(await safePath(this.root, this.#noteAuthorPath(path)), '')).split('\n')[2];
    return { file, content, updated, ...(first_saved ? { first_saved } : {}) };
  }
  async listNotes(project: string, includeSources = true): Promise<Note[]> {
    await this.getProject(project); const dir = await this.path('projects', project, 'notes');
    const names = (await entries(dir)).filter(e => e.isFile() && !e.name.startsWith('.') && e.name.endsWith('.md')).map(e => e.name);
    for (const folder of ['research', ...(includeSources ? ['sources'] : [])]) names.push(...(await entries(join(dir, folder))).filter(e => e.isFile() && !e.name.startsWith('.') && e.name.endsWith('.md')).map(e => `${folder}/${e.name}`));
    return Promise.all(names.sort().map(name => this.readNote(project, name)));
  }
  #noteAuthorPath(path: string) {
    return join(dirname(path), '.note-author-' + createHash('sha256').update(basename(path)).digest('hex'));
  }
  async noteUpdater(project: string, note: Note): Promise<string | null> {
    const path = await this.path('projects', project, 'notes', this.#noteName(note.file));
    const metadata = await safePath(this.root, this.#noteAuthorPath(path));
    const [updated, author] = (await textFile(metadata, '')).split('\n');
    return updated === note.updated && author ? author : null;
  }
  async writeNote(project: string, file: string, content: string, expected?: string, author = 'Foreman'): Promise<Note> {
    string(content, 'note'); await this.getProject(project); const path = await this.path('projects', project, 'notes', this.#noteName(file));
    return withLock(path, async () => {
      if (expected !== undefined && await textFile(path, '') !== expected) throw new ForemanError('The note changed during the improvement pass.', 409);
      const metadata = await safePath(this.root, this.#noteAuthorPath(path));
      const previous = await stat(path).catch(error => { if (!missing(error)) throw error; });
      const firstSaved = previous && ((await textFile(metadata, '')).split('\n')[2] || previous.mtime.toISOString());
      await atomicWrite(path, content);
      const updated = (await stat(path)).mtime.toISOString();
      // Markdown is authoritative. A missing attribution can be shown as unknown.
      await atomicWrite(metadata, [updated, author, firstSaved].join('\n'))
        .catch(error => this.changes.emit('warning', String(error)));
      this.#notify(path);
      return { file, content, updated, ...(firstSaved ? { first_saved: firstSaved } : {}) };
    });
  }
  async deleteNote(project: string, file: string, expected: string, backup = false): Promise<void> {
    await this.getProject(project); const path = await this.path('projects', project, 'notes', this.#noteName(file));
    await withLock(path, async () => {
      if (await textFile(path, '') !== expected) throw new ForemanError('The note changed during the improvement pass.', 409);
      if (backup) {
        const saved = await this.path('projects', project, 'note-backups', createHash('sha256').update(expected).digest('hex'), file);
        await atomicWrite(saved, expected);
      }
      await rm(path, { force: true });
      await rm(this.#noteAuthorPath(path), { force: true }).catch(error => this.changes.emit('warning', String(error)));
      this.#notify(path);
    });
  }
  async overview(): Promise<Overview>;
  async overview<T extends Pick<Task, 'state' | 'needs_you' | 'declined' | 'project'>>(projectTask: (task: Readonly<Task>) => T, display?: OverviewDisplay): Promise<Omit<Overview, 'needs_you' | 'running' | 'recent'> & { needs_you: T[]; running: T[]; recent: T[] }>;
  async overview<T extends Pick<Task, 'state' | 'needs_you' | 'declined' | 'project'>>(projectTask?: (task: Readonly<Task>) => T, display?: OverviewDisplay) {
    const listed = await this.listProjects();
    const tasks = display ? await display.records : projectTask ? await this.#listTaskRecords(listed, this.#readTaskRecord)
      : structuredClone(await this.#listTaskRecords(listed, this.#readTask));
    const rows = (selected: Readonly<Task>[]) => projectTask ? selected.map(task => display ? projectTask(task) : structuredClone(projectTask(task))) : selected;
    // Colours are stable (by creation order) unless the owner picked one; the board order is the owner's.
    const auto = new Map([...listed].sort((x, y) => x.id.localeCompare(y.id)).map((p, index) => [p.id, PROJECT_COLORS[index % PROJECT_COLORS.length]]));
    const settings = await this.readSettings();
    const order = settings.project_order ?? [], place = (id: string) => { const at = order.indexOf(id); return at < 0 ? order.length : at; };
    const projects = [...listed].sort((x, y) => place(x.id) - place(y.id) || x.name.localeCompare(y.name));
    const unreadable = [...this.#unreadable.keys()].map(dir => relative(this.root, dir));
    const task_warning = unreadable.length ? `Foreman could not read task.md in ${unreadable.join(', ')}. Repair the file or restore it from a backup. Tasks that depend on it will wait.` : undefined;
    const proposals = (await Promise.all(projects.map(async p =>
      (await (display ? display.proposals(p.id) : listProposals(this, p.id)))
        .filter(proposal => proposal.status === 'open')
        .map(({ id, title, kind }) => ({ id, project: p.id, title, kind }))))).flat();
    return { task_warning,
      folders: (settings.folders ?? []).map(folder => ({ ...folder, projects: folder.projects.filter(id => listed.some(project => project.id === id)) })), proposals, needs_you: rows(tasks.filter(task => task.needs_you)), running: rows(tasks.filter(task => ['planning', 'queued', 'running', 'checking', 'landing'].includes(task.state))), recent: rows(tasks.filter(task => ['done', 'cancelled'].includes(task.state) && !task.declined).slice(0, 20)),
      projects: projects.map(project => { const own = tasks.filter(task => task.project === project.id); return { id: project.id, name: project.name, color: PROJECT_COLORS.includes(project.color ?? '') ? project.color! : auto.get(project.id)!, release: Boolean(project.release?.trim()), jira_linked: Boolean(project.jira?.project), backlog_count: own.filter(task => task.backlog && !task.declined && (task.state === 'inbox' || task.state === 'queued')).length, counts: Object.fromEntries(states.map(state => [state, own.filter(task => task.state === state).length])) as Record<typeof states[number], number>, total: own.length }; }) };
  }
}
