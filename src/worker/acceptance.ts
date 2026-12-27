import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { atomicWrite, missing, safePath } from '../core/files.ts';
import { acceptanceKept, canCarryAcceptance } from '../core/transitions.ts';
import type { ForemanStore, Task } from '../core/index.ts';
import { git, streamGit } from './git.ts';
import { lowRiskCheck, readSwitch } from './low-risk.ts';
import type { Context } from './index.ts';

type Hunk = { key: string; lines: string[] };
type FileChange = { file: string; oldPath?: string; status: string; oldMode: string; newMode: string; binary?: string; hunks: Hunk[] };
type Snapshot = NonNullable<Task['reviewed_change']> & { files: FileChange[] };
type Host = {
  store: Pick<ForemanStore, 'taskFile' | 'path' | 'getProject' | 'readEvents'>;
  task(ctx: Context): Promise<Task>;
  save(ctx: Context, update: (task: Task) => Task): Promise<Task>;
  move(ctx: Context, action: 'stuck' | 'ready', note?: string): Promise<Task>;
  event(id: string, type: string, text: string): Promise<void>;
};

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function occurrence(source: string[], start: number, old: string[]) {
  if (!start && !old.length) return { copy: 1 };
  const matches = (at: number) => old.every((line, index) => source[at + index] === line);
  if (!old.length || !matches(start - 1)) return { line: start };
  let copy = 1;
  for (let at = 0; at < start - 1; at++) if (matches(at)) copy++;
  return { copy };
}

export async function ownChange(repo: string, base: string, signal: AbortSignal): Promise<Snapshot> {
  const head = await git(repo, ['rev-parse', 'HEAD'], signal);
  let output = '';
  const result = await streamGit(repo, ['-c', 'diff.suppressBlankEmpty=false', 'diff', '-U3', '--inter-hunk-context=0',
    '--binary', '-M', '--raw', '-z', '--no-abbrev', '--no-color', '--no-ext-diff', '--no-textconv', '--no-relative',
    '--ignore-submodules=none', '--submodule=short', base, head, '--'], signal, chunk => { output += chunk; });
  if (result.exit || output.includes('\uFFFD')) throw new Error('Foreman could not read the complete change for acceptance.');
  const files: FileChange[] = [];
  if (!output) return { id: hash(files), head, files };
  // Raw records give exact paths and modes, in the same order as the patch sections.
  const boundary = output.indexOf('\0\0');
  if (boundary < 0) throw new Error('Foreman could not read the file changes for acceptance.');
  const raw = output.slice(0, boundary).split('\0');
  const patches = output.slice(boundary + 2).split(/^diff --git /m).slice(1);
  let section = 0;
  for (let index = 0; index < raw.length;) {
    const [oldMode, newMode, oldBlob, newBlob, statusCode] = raw[index++].slice(1).split(' ');
    const status = statusCode[0], oldFile = raw[index++];
    const file = status === 'R' ? raw[index++] : oldFile;
    const entry: FileChange = { file, ...(status === 'R' && { oldPath: oldFile }), status, oldMode, newMode, hunks: [] };
    const count = status === 'T' ? 2 : 1; // Git shows a type change as a delete and an add.
    const parts = patches.slice(section, section + count);
    section += count;
    const hunks = parts.flatMap(patch => patch.split(/(?=^@@ )/m).slice(1));
    if (parts.some(patch => /^(GIT binary patch|Binary files )/m.test(patch))) entry.binary = oldBlob + '..' + newBlob;
    const source = hunks.length && oldMode !== '000000'
      ? await git(repo, ['show', '-z', base + ':' + oldFile], signal).catch(() => '') : '';
    signal.throwIfAborted();
    const sourceLines = source ? source.replace(/\n$/, '').split('\n') : [];
    for (const hunk of hunks) {
      const [header, ...body] = hunk.replace(/\n$/, '').split('\n');
      const start = Number(/^@@ -(\d+)/.exec(header)?.[1]);
      const lines = body.filter(line => /^[ +\\-]/.test(line));
      const old = lines.filter(line => /^[ -]/.test(line)).map(line => line.slice(1));
      entry.hunks.push({ key: hash([lines, occurrence(sourceLines, start, old)]), lines: lines.filter(line => !line.startsWith(' ')) });
    }
    files.push(entry);
  }
  if (section !== patches.length) throw new Error('Foreman could not match the patches to their files for acceptance.');
  files.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : 0);
  return { id: hash(files), head, files };
}

function fileNotes(before: FileChange | undefined, after: FileChange | undefined) {
  if (!after) return ['This task no longer changes this file.'];
  const notes: string[] = [];
  if (!before) notes.push('This file is newly changed by this task.');
  if (before?.oldPath !== after.oldPath) notes.push(after.oldPath ? 'Renamed from ' + after.oldPath + '.' : 'No longer renamed.');
  if (before?.status !== after.status && after.status === 'A') notes.push('Now added as a new file.');
  if (before?.status !== after.status && after.status === 'D') notes.push('Now deleted.');
  if ((before?.status === 'A' || before?.status === 'D') && after.status !== 'A' && after.status !== 'D') notes.push('This task now edits an existing file.');
  const previousMode = before?.newMode ?? after.oldMode;
  if ((previousMode !== after.newMode || before && before.oldMode !== after.oldMode) && after.status !== 'A' && after.status !== 'D') {
    notes.push(after.status === 'T' || before?.status === 'T' ? 'File type changed.'
      : after.newMode === '100755' ? 'File permissions changed (now executable).'
        : after.newMode === '100644' && previousMode === '100755' ? 'File permissions changed (no longer executable).' : 'File permissions changed.');
  }
  if (before?.binary !== after.binary) notes.push('Binary file contents changed. Review the full change below.');
  return notes;
}

function differingHunks(before: Hunk[], after: Hunk[]) {
  const keys = new Set(after.map(hunk => hunk.key));
  return before.filter(hunk => !keys.has(hunk.key)).flatMap(hunk => hunk.lines);
}

export function sinceAccepted(before: Snapshot, after: Snapshot): NonNullable<Task['since_accepted']> {
  const previous = new Map(before.files.map(file => [file.file, file]));
  const latest = new Map(after.files.map(file => [file.file, file]));
  return [...new Set([...previous.keys(), ...latest.keys()])].flatMap(file => {
    const old = previous.get(file), next = latest.get(file);
    const notes = fileNotes(old, next);
    const removed = differingHunks(old?.hunks ?? [], next?.hunks ?? []);
    const added = differingHunks(next?.hunks ?? [], old?.hunks ?? []);
    const changes = removed.length !== added.length || removed.some((line, index) => line !== added[index]);
    if (!changes && old && next && (old.hunks.length !== next.hunks.length || old.hunks.some((hunk, index) => hunk.key !== next.hunks[index].key))) {
      notes.push("The task's edited lines are the same. Their surrounding lines or location changed.");
    }
    return changes || notes.length ? [{ file, ...(notes.length && { notes }), removed: changes ? removed : [], added: changes ? added : [] }] : [];
  });
}

async function acceptedSnapshot(path: string, accepted?: string): Promise<Snapshot | undefined> {
  if (accepted) try {
    const snapshot = JSON.parse(await readFile(path, 'utf8'))?.[accepted];
    if (Array.isArray(snapshot?.files) && snapshot.id === accepted && hash(snapshot.files) === accepted) return snapshot;
  } catch (error) {
    if (!missing(error) && !(error instanceof SyntaxError)) throw error;
  }
}

async function resolvedDocText(repo: string, head: string, file: string, signal: AbortSignal) {
  const object = `${head}:${file}`;
  // Batch mode preserves the whole blob, including whitespace, and reports a deleted path separately.
  const output = await git(repo, ['cat-file', '--batch', '-z'], signal, 20000, object + '\0');
  if (output === `${object} missing\n`) {
    await git(repo, ['rev-parse', '--verify', '--end-of-options', `${head}^{commit}`], signal);
    return '';
  }
  const header = output.indexOf('\n');
  const text = output.slice(header + 1, -1);
  if (!/^[a-f0-9]+ blob \d+$/.test(output.slice(0, header)) || /[\0\uFFFD]/.test(text)) {
    throw new Error(`Could not read ${file} as documentation text.`);
  }
  return text;
}

async function saveSnapshot(host: Host, ctx: Context, task: Task, snapshot?: Snapshot, docs?: string[]) {
  const path = await safePath(dirname(await host.store.taskFile(ctx.id)), 'reviewed-change.json');
  const accepted = task.accepted_change?.id;
  const previous = await acceptedSnapshot(path, accepted).catch(error => {
    if (!docs?.length) throw error;
  });
  // If the diff cannot be represented, pin this commit without allowing acceptance to carry to another one.
  const head = snapshot?.head ?? (task.worktree && await git(task.worktree, ['rev-parse', 'HEAD'], ctx.controller.signal));
  const reviewed_change = head ? { id: snapshot?.id ?? 'commit-' + head, head } : undefined;
  const since_accepted = accepted && accepted !== snapshot?.id ? previous && snapshot ? sinceAccepted(previous, snapshot) : [] : undefined;
  if (snapshot) await atomicWrite(path, JSON.stringify({ ...(previous && { [previous.id]: previous }), [snapshot.id]: snapshot }));
  await host.save(ctx, current => ({ ...current, reviewed_change, since_accepted, carry_acceptance: undefined }));
}

async function reviewChange(host: Host, ctx: Context, base?: string, docs?: string[]) {
  const task = await host.task(ctx);
  if (task.kind || task.feature_work) return { kept: false };
  base ??= task.merged_base ?? task.base;
  const signal = ctx.controller.signal;
  const snapshot = task.worktree && base ? await ownChange(task.worktree, base, signal).catch(() => undefined) : undefined;
  signal.throwIfAborted();
  if (snapshot && canCarryAcceptance(task)) {
    if (!docs?.length && task.accepted_change?.id === snapshot.id) return { kept: true, snapshot };
    if (docs?.length && !task.low_risk && task.worktree && task.accepted_change) try {
      const { worktree, accepted_change } = task;
      const path = await safePath(dirname(await host.store.taskFile(ctx.id)), 'reviewed-change.json');
      const before = await acceptedSnapshot(path, accepted_change.id);
      const outsideDocs = ({ file }: FileChange) => !docs.includes(file);
      const crossesDocs = ({ file, oldPath }: FileChange) => oldPath && docs.includes(file) !== docs.includes(oldPath);
      if (before &&
          !before.files.some(crossesDocs) && !snapshot.files.some(crossesDocs) &&
          hash(before.files.filter(outsideDocs)) === hash(snapshot.files.filter(outsideDocs))) {
        const comparison = new Map(sinceAccepted(before, snapshot).map(file => [file.file, file]));
        const since_accepted = await Promise.all(docs.map(async file => {
          const [acceptedText, landedText] = await Promise.all([resolvedDocText(worktree, accepted_change.head, file, signal),
            resolvedDocText(worktree, snapshot.head, file, signal)]);
          return {
            ...(comparison.get(file) ?? { file, notes: ["The task's edit to this file is the same as when you accepted it."], removed: [], added: [] }),
            resolved: { before: acceptedText, after: landedText },
          };
        }));
        await host.save(ctx, current => ({ ...current, since_accepted }));
        return { kept: true, snapshot };
      }
    } catch {
      signal.throwIfAborted();
    }
  }
  await saveSnapshot(host, ctx, task, snapshot, docs);
  return { kept: false, snapshot };
}

export async function carry(host: Host, ctx: Context, stop?: string) {
  if (stop) { await host.move(ctx, 'stuck', stop); return; }
  const { kept, snapshot } = await reviewChange(host, ctx);
  const task = await host.task(ctx);
  if (kept && snapshot && !task.low_risk) await host.save(ctx, task => ({ ...task,
    reviewed_change: { id: snapshot.id, head: snapshot.head }, carry_acceptance: true }));
  else {
    const settings = await readSwitch(host.store, task.project).catch(() => undefined);
    const result = !settings ? { stop: 'Foreman could not read the low-risk settings.' } : settings.on
      ? await lowRiskCheck(await host.store.getProject(task.project), task, settings, snapshot, ctx.controller.signal) : undefined;
    if (result && 'stop' in result) await host.event(ctx.id, 'low-risk-stopped', 'Waiting for you: ' + result.stop);
    else if (result && snapshot) {
      const accepted_change = { id: snapshot.id, head: snapshot.head };
      await host.save(ctx, task => ({ ...task, low_risk: result, accepted_change, reviewed_change: accepted_change, carry_acceptance: true }));
    }
    if (task.low_risk && (!result || 'stop' in result)) await host.save(ctx, task => ({ ...task, carry_acceptance: undefined }));
  }
  await host.move(ctx, 'ready');
}

export async function keepAcceptance(host: Host, ctx: Context, base: string, branch: string, docs?: string[]) {
  if (!(await reviewChange(host, ctx, base, docs)).kept) return false;
  if (docs?.length) {
    const text = `${docs.join(', ')} also changed on ${branch}; the conflict was resolved and your accept was kept.`;
    const events = await host.store.readEvents(ctx.id);
    const accepted = events.findLastIndex(event => event.data.action === 'accept');
    if (!events.slice(accepted + 1).some(event => event.type === 'acceptance-kept' && event.text === text)) {
      await host.event(ctx.id, 'acceptance-kept', text);
    }
  } else await host.event(ctx.id, 'acceptance-kept', acceptanceKept);
  return true;
}

export async function refreshResolvedDocs(host: Host, ctx: Context, task: Task) {
  const { worktree, since_accepted } = task;
  if (!worktree || !since_accepted?.some(entry => entry.resolved)) return;
  const signal = ctx.controller.signal;
  const head = await git(worktree, ['rev-parse', 'HEAD'], signal);
  const comparison = await Promise.all(since_accepted.map(async entry => {
    if (!entry.resolved) return entry;
    const after = await resolvedDocText(worktree, head, entry.file, signal);
    return after === entry.resolved.after ? entry : { ...entry, resolved: { ...entry.resolved, after } };
  }));
  if (comparison.some((entry, i) => entry !== since_accepted[i])) {
    await host.save(ctx, current => ({ ...current, since_accepted: comparison }));
  }
}
