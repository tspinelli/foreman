import { basename, dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Task } from './types.ts';

export const finishedTask = (task: Pick<Task, 'state'>) => task.state === 'done' || task.state === 'cancelled';

type TaskRow = Pick<Task, 'id' | 'project' | 'title' | 'state' | 'created' | 'updated' | 'kind' |
  'backlog' | 'needs_you' | 'after' | 'links' | 'feature' | 'reverts' | 'undone' | 'landed_commit'> & {
  dir: string;
  stamp?: string;
  overlap?: string;
  finishBranch?: string;
  trying: boolean;
  fromSuggestion: boolean;
  pause?: NonNullable<Task['worker']>['pause'];
};

function row(dir: string, task: Task, stamp?: string): TaskRow {
  // Serialize only the selected fields so string slices cannot retain the source Markdown.
  const { id, project, title, state, created, updated, kind, backlog, needs_you, after, links, feature, reverts, undone, landed_commit } = task;
  return JSON.parse(JSON.stringify({
    dir, stamp, id, project, title, state, created, updated, kind, backlog, needs_you, after, links, feature, reverts, undone, landed_commit,
    overlap: task.overlap?.task, finishBranch: task.feature_work?.action === 'finish' && state !== 'cancelled' ? task.feature_work.branch : undefined,
    trying: Boolean(task.trying?.running), pause: task.worker?.pause, fromSuggestion: Boolean(task.proposal_id),
  }));
}

const record = 1, chat = 2, both = record | chat;

type TaskFiles = {
  projects: () => Promise<string[]>;
  directories: (project: string) => Promise<Set<string>>;
  creating: (dir: string) => boolean;
  read: (dir: string) => Promise<Task | undefined>;
  pending?: (dir: string) => Promise<boolean>;
  recordStamp?: (task: Task) => string | undefined;
  stamp?: (dir: string, file: string) => Promise<string>;
};

export class StartupFinished extends Set<string> {
  group() { return Array.from(this.values().take(250)); }
}

export class TaskIndex {
  #rows = new Map<string, TaskRow>();
  #byDir = new Map<string, TaskRow>();
  #duplicates = new Map<string, Set<TaskRow>>();
  #directories = new Map<string, Set<string>>();
  #unfinished = new Set<string>();
  #messages = new Set<string>();
  #held = new Set<string>();
  #finishes = new Map<string, Set<string>>();
  #landedUndos = new Map<string, Set<string>>();
  #changedFinished = new Map<string, boolean>();
  #dirty = new Map<string, number>();
  #layout = new Set<string>();
  #rescan = new Set<string>();
  #allProjects = true;
  #stamps = new Map<string, [string, string]>();

  projectChanged(project: string) {
    if (!this.#directories.has(project)) this.#layout.add(project);
  }

  invalidate(project?: string, dir?: string, file?: string) {
    if (!project) { this.#allProjects = true; return; }
    if (!dir) {
      if (!this.#directories.has(project)) this.#allProjects = true;
      this.#layout.add(project); this.#rescan.add(project); return;
    }
    if (!file || !this.#directories.get(project)?.has(dir)) this.#layout.add(project);
    if (!file || file === 'task.md') this.#mark(dir, record);
    if (!file || file === 'chat.jsonl') this.#mark(dir, chat);
  }

  #mark(dir: string, mask: number) { this.#dirty.set(dir, (this.#dirty.get(dir) ?? 0) | mask); }

  async refresh(files: TaskFiles) {
    const all = this.#allProjects, layout = this.#layout, rescan = this.#rescan;
    this.#allProjects = false; this.#layout = new Set(); this.#rescan = new Set();
    try {
      if (all || files.stamp) {
        const projects = new Set(await files.projects());
        for (const project of this.#directories.keys()) {
          if (projects.has(project)) continue;
          for (const dir of this.#directories.get(project)!) this.#remove(dir);
          this.#directories.delete(project);
        }
        layout.clear();
        for (const project of projects) layout.add(project);
      }
      for (const project of layout) {
        const next = await files.directories(project), previous = this.#directories.get(project);
        for (const dir of previous ?? []) if (!next.has(dir)) this.#remove(dir);
        for (const dir of next) if (!previous?.has(dir) || all || rescan.has(project)) this.#mark(dir, both);
        this.#directories.set(project, next);
      }
    } catch (error) {
      this.#allProjects ||= all;
      for (const project of layout) this.#layout.add(project);
      for (const project of rescan) this.#rescan.add(project);
      throw error;
    }

    if (files.stamp) {
      const stamp = files.stamp;
      await this.#inGroups([...this.#directories.values()].flatMap(dirs => [...dirs]), async dir => {
        const stamps = await Promise.all([stamp(dir, 'task.md'), stamp(dir, 'chat.jsonl')]) as [string, string];
        const previous = this.#stamps.get(dir);
        if (stamps[0] !== previous?.[0]) this.#mark(dir, record);
        if (stamps[1] !== previous?.[1]) this.#mark(dir, chat);
        this.#stamps.set(dir, stamps);
      });
    }

    const dirty = this.#dirty;
    this.#dirty = new Map();
    await this.#inGroups([...dirty.keys()], async dir => {
      if (!this.#directories.get(basename(dirname(dirname(dir))))?.has(dir)) return;
      const mask = dirty.get(dir)!;
      if (files.creating(dir)) { this.#mark(dir, mask); return; }
      const previous = this.#byDir.get(dir);
      if (mask & record) {
        const wasCurrent = previous && this.#rows.get(previous.id) === previous;
        const task = await files.read(dir);
        // Drop stale state immediately, then retry in case an editor was replacing the file.
        if (!task) { this.#remove(dir); this.#mark(dir, record); dirty.delete(dir); return; }
        const next = row(dir, task, files.recordStamp?.(task));
        // A retry can finish after a new folder with the same ID took its place.
        const duplicates = this.#duplicates.get(next.id);
        if (previous && wasCurrent && duplicates?.delete(previous)) {
          duplicates.add(next);
          this.#byDir.set(dir, next);
        }
        // A broad watcher event can reread every task without changing any records.
        else if (!isDeepStrictEqual(previous, next)) this.#setRow(next, previous);
      }
      const current = this.#byDir.get(dir);
      if (current && (mask & chat || !previous || previous.id !== current.id)) {
        // Startup runs before the worker can retry malformed chat files.
        if (!files.pending) this.#mark(dir, chat);
        else if (await files.pending(dir)) this.#messages.add(dir);
        else this.#messages.delete(dir);
      }
      dirty.delete(dir);
    }).catch(error => {
      // Retry the snapshot, including reads that raced a partly written record.
      for (const [dir, mask] of dirty) this.#mark(dir, mask);
      throw error;
    });
  }

  async #inGroups(dirs: string[], read: (dir: string) => Promise<void>) {
    for (let i = 0; i < dirs.length; i += 32) {
      const results = await Promise.allSettled(dirs.slice(i, i + 32).map(read));
      const failure = results.find(result => result.status === 'rejected');
      if (failure?.status === 'rejected') throw failure.reason;
    }
  }

  #finishKey(project: string, branch: string) { return project + ':' + branch; }

  #removeFinish(row: TaskRow) {
    const key = this.#finishKey(row.project, row.finishBranch!);
    const ids = this.#finishes.get(key);
    ids?.delete(row.id);
    if (!ids?.size) this.#finishes.delete(key);
  }

  #removeUndo(row: TaskRow) {
    const original = row.reverts!.task;
    const ids = this.#landedUndos.get(original);
    ids?.delete(row.id);
    if (!ids?.size) this.#landedUndos.delete(original);
  }

  #setRow(next: TaskRow, previous?: TaskRow) {
    const { id, dir } = next;
    if (previous && previous.id !== id) this.#remove(dir);
    const current = this.#rows.get(id);
    if (current) {
      this.#unlink(current);
      if (current.dir !== dir) {
        const other = this.#duplicates.get(id) ?? new Set();
        if (previous) other.delete(previous);
        other.add(current);
        this.#duplicates.set(id, other);
      }
    }
    this.#rows.set(id, next); this.#byDir.set(dir, next);
    if (next.state === 'done' && next.landed_commit && next.reverts) {
      const original = next.reverts.task;
      if (!this.#landedUndos.has(original)) this.#landedUndos.set(original, new Set());
      this.#landedUndos.get(original)!.add(id);
    }
    if (!next.undone) {
      for (const undo of this.#landedUndos.get(id) ?? []) this.#changedFinished.set(undo, true);
    }
    if (finishedTask(next)) {
      this.#changedFinished.set(id, previous !== undefined);
      if (next.trying || next.pause) this.#held.add(id);
    } else this.#unfinished.add(id);
    if (next.finishBranch) {
      const key = this.#finishKey(next.project, next.finishBranch);
      if (!this.#finishes.has(key)) this.#finishes.set(key, new Set());
      this.#finishes.get(key)!.add(id);
    }
  }

  #unlink(row: TaskRow) {
    this.#rows.delete(row.id);
    this.#unfinished.delete(row.id);
    this.#held.delete(row.id);
    this.#changedFinished.delete(row.id);
    if (row.finishBranch) this.#removeFinish(row);
    if (row.reverts) this.#removeUndo(row);
  }

  #remove(dir: string) {
    const row = this.#byDir.get(dir);
    this.#stamps.delete(dir);
    this.#messages.delete(dir);
    if (!row) return;
    this.#byDir.delete(dir);
    const other = this.#duplicates.get(row.id);
    other?.delete(row);
    if (this.#rows.get(row.id) === row) {
      this.#unlink(row);
      const replacement = other?.values().next().value;
      if (replacement) {
        other!.delete(replacement);
        this.#setRow(replacement, replacement);
        this.#mark(replacement.dir, chat);
      }
    }
    if (!other?.size) this.#duplicates.delete(row.id);
  }

  messages() {
    return [...this.#messages].flatMap(dir => {
      const row = this.#byDir.get(dir);
      return row && this.#rows.get(row.id) === row ? [row.id] : [];
    });
  }
  startup() {
    const newest = (a: TaskRow, b: TaskRow) => b.updated.localeCompare(a.updated) || a.id.localeCompare(b.id);
    const rows = [...this.#rows.values()];
    const paused = rows.filter(row => row.pause).sort(newest);
    const finished = new StartupFinished(rows.filter(finishedTask).sort(newest).map(row => row.id));
    // Startup already queued these rows. Later record changes are handled in the next pass.
    this.#changedFinished.clear();
    return {
      ids: rows.map(row => row.id), finished,
      checking: rows.filter(row => row.state === 'checking' && !row.needs_you && !row.pause).map(row => row.id),
      providerTasks: paused.map(row => ({ worker: { pause: structuredClone(row.pause) } })),
    };
  }
  improvementRows(project: string) {
    return this.#byDir.values().filter(row => row.project === project)
      .map(({ state, created, updated, fromSuggestion }) => ({ state, created, updated, fromSuggestion }));
  }
  unfinished() { return [...this.#unfinished].map(id => this.#rows.get(id)!); }
  hasFinish(project: string, branch: string) { return this.#finishes.has(this.#finishKey(project, branch)); }

  schedulerRows(include: Iterable<string>, finished?: Set<string>, startupFinished?: ReadonlySet<string>) {
    if (finished) {
      for (const [id, updated] of this.#changedFinished) {
        // A watcher reset rediscovers queued rows without changing their place in startup recovery.
        if (updated || !startupFinished?.has(id)) finished.add(id);
      }
      this.#changedFinished.clear();
      for (const id of finished) if (!this.#rows.has(id)) finished.delete(id);
    }
    const ids = new Set([...this.#unfinished, ...this.messages(), ...this.#held, ...include, ...(finished ?? [])]);
    for (const id of startupFinished ? ids : [...ids]) {
      const row = this.#rows.get(id);
      if (!row) continue;
      if (!finishedTask(row)) {
        for (const dependency of row.after ?? []) ids.add(dependency);
        if (row.overlap) ids.add(row.overlap);
      }
      if (startupFinished?.has(id)) finished?.add(id);
      if (row.reverts && (!finishedTask(row) || finished?.has(id))) ids.add(row.reverts.task);
    }
    return [...ids].flatMap(id => {
      const row = this.#rows.get(id);
      return row ? [row] : [];
    });
  }
}
