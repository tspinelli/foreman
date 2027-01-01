import { atomicWrite, textFile, withLock } from './files.ts';
import type { ForemanStore } from './store.ts';
import { ForemanError, type Note, type RunFiles, type Usage } from './types.ts';

export function recordNoteUsage({ prompt, transcript }: RunFiles) {
  const noteIndex = /^Notes index \(read files when relevant\):\n([\s\S]*?)(?=\n\n|(?![\s\S]))/m.exec(prompt)?.[1] ?? '';
  const index = noteIndex.split('\n').filter(line => !line.startsWith('map/')).join('\n');
  const opened = new Set<string>(), failed = new Set<string>();
  const actions: { id?: string; kind: string; input: string }[] = [];
  for (const line of transcript.split('\n')) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    for (const b of Array.isArray(e?.message?.content) ? e.message.content : []) {
      if (!b) continue;
      if (b.type === 'tool_result' && b.is_error) failed.add(b.tool_use_id);
      if (b.type === 'tool_use') actions.push({ id: b.id, kind: b.name, input: String(b.input?.command ?? b.input?.file_path ?? b.input?.path ?? '') });
    }
    if (e?.type !== 'item.completed') continue;
    const item = e.item;
    if (['command_execution', 'commandExecution'].includes(item?.type) && (item.exit_code ?? item.exitCode) === 0) actions.push({ kind: 'Bash', input: String(item.command ?? '') });
    if (['mcp_tool_call', 'mcpToolCall'].includes(item?.type) && item.status === 'completed' && item.server === 'research_files' && item.tool === 'read_file' && !(item.result?.isError ?? item.result?.is_error)) actions.push({ kind: 'Read', input: String(item.arguments?.path ?? '') });
    if (['file_change', 'fileChange', 'apply_patch'].includes(item?.type) && item.status !== 'failed') actions.push({ kind: 'Edit', input: '' });
  }
  let reads = 0, searches = 0, edited = false;
  function notePaths(path: string, direct = false) {
    const note = /(?:^|\/)notes\/((?:(?:research|sources)\/)?[^/\r\n]+\.md)$/.exec(path.trim());
    if (direct && note) opened.add(note[1]);
    for (const quoted of path.matchAll(/(['"])([^'"\r\n]+)\1/g)) {
      const note = /(?:^|\/)notes\/((?:(?:research|sources)\/)?[^/\r\n]+\.md)$/.exec(quoted[2]);
      if (note) opened.add(note[1]);
    }
    for (const m of path.matchAll(/(?:^|[\s'"\x60/])notes\/((?:(?:research|sources)\/)?[^/\s'"\x60]+\.md)(?=$|[\s'"\x60])/g)) opened.add(m[1]);
  }
  for (const { id, kind, input } of actions) {
    if (id && failed.has(id)) continue;
    if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(kind)) edited = true;
    if (kind === 'Read' || kind === 'mcp__research_files__read_file') { if (!edited) reads++; notePaths(input, true); }
    if (!edited && ['Grep', 'Glob', 'LS'].includes(kind)) searches++;
    if (kind !== 'Bash') continue;
    const wrapper = input.trim().match(/^(?:\S*\/)?(?:bash|zsh|sh)\s+-[lc]+\s+(['"])([\s\S]*)\1$/);
    const shell = wrapper?.[2] ?? input;
    // Keep quoted patterns and scripts together when recognizing command boundaries.
    for (const part of shell.match(/(?:[^;&|\n'"]+|'[^']*'|"[^"]*")+/g) ?? []) {
      const cmd = part.trim().replace(/^(?:\/[^\s]+\/)/, '');
      if (/^apply_patch\b/.test(cmd)) { edited = true; if (cmd.includes('<<')) break; }
      if (/^(?:cat|head|tail)\s|^sed\s+-n\b/.test(cmd)) {
        if (!edited) reads++;
        notePaths(cmd);
      }
      if (/^(?:rg|grep)\s/.test(cmd) && !/(?:^|\s)(?:-l|-L|--files\S*|--count\S*|-c)(?:\s|$)/.test(cmd)) notePaths(cmd);
      if (!edited && /^(?:rg|grep|find|ls|fd)(?:\s|$|['"]$)/.test(cmd)) searches++;
    }
  }
  return { exploration: { reads, searches, edited }, notes_opened: [...opened].sort(), notes_index_chars: index.length };
}

const day = 86400000;
const jobs = new Set<string>();
const taskRun = (run: Usage) => /^[a-z0-9]+-\d{4}$/.test(run.task);
type Evidence = { notes_opened: string[]; notes_index_chars: number };
type Pin = { restored: string } | { folded: true };
export const noteSettingsPath = (store: ForemanStore, project: string) => store.path('projects', project, 'note-index.json');

export async function noteSettings(store: ForemanStore, project: string): Promise<{ pins: Record<string, Pin>; folded?: boolean }> {
  const state = JSON.parse(await textFile(await noteSettingsPath(store, project), '{"pins":{}}'));
  return { ...state, pins: Object.assign(Object.create(null), state.pins) };
}

// Approved moves already use this filename. Match case-insensitive filesystem aliases too.
export function isMovedRuleNote(file: string) {
  return /^rules-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:-[1-9]\d*)?\.md$/i.test(file);
}

type NoteAge = Pick<Note, 'file' | 'updated' | 'first_saved'>;
export function retirementDate(note: NoteAge, last: string | null, pin?: Pin) {
  if (isMovedRuleNote(note.file)) return Infinity;
  return Math.max(Date.parse(note.first_saved ?? note.updated), Date.parse(last ?? '') || 0,
    pin && 'restored' in pin ? Date.parse(pin.restored) || 0 : 0) + 60 * day;
}

export function retiredNote(note: NoteAge, last: string | null, pin?: Pin, now = Date.now()) {
  return Boolean(pin && 'folded' in pin) || retirementDate(note, last, pin) <= now;
}

export function noteRetiringSoon(note: NoteAge, last: string | null, pin?: Pin, now = Date.now()) {
  if (pin && 'folded' in pin) return false;
  const at = retirementDate(note, last, pin);
  return at > now && at <= now + 7 * day;
}

export async function noteUsage(store: ForemanStore, project: string, backfill = true) {
  const path = await store.path('projects', project, 'note-usage.json');
  const cache: Record<string, Evidence | null> = JSON.parse(await textFile(path, '{}'));
  const key = (run: Usage) => JSON.stringify([run.task, run.run, run.started]);
  const runs = [...new Map((await store.readUsage({ project })).filter(run => run.ended).map(run => [key(run), run])).values()];
  const missing = runs.filter(run => run.notes_index_chars === undefined && taskRun(run) && !Object.hasOwn(cache, key(run)));
  if (backfill && missing.length && !jobs.has(path)) {
    jobs.add(path);
    setImmediate(async () => {
      try {
        for (const run of missing) {
          const files = await store.readRunFiles(run.task, run.run).catch(error => {
            if (error.status === 404) return null;
            throw error;
          });
          if (!files?.transcript.trim()) { cache[key(run)] = null; continue; }
          const { notes_opened, notes_index_chars } = recordNoteUsage(files);
          cache[key(run)] = { notes_opened, notes_index_chars };
        }
        await atomicWrite(path, JSON.stringify(cache));
        store.changes.emit('change', { path, project });
      } catch (error) { store.changes.emit('warning', String(error)); }
      finally { jobs.delete(path); }
    });
  }
  const opened = new Map<string, { count: number; last: string; tasks: Set<string> }>();
  const before: { at: string; chars: number; read: boolean }[] = [], after: typeof before = [];
  for (const run of runs) {
    const legacy = cache[key(run)];
    const ids = (run.notes_opened ?? legacy?.notes_opened)?.filter(file => !file.startsWith('map/'));
    const chars = run.notes_index_chars ?? legacy?.notes_index_chars;
    if (ids && chars !== undefined && taskRun(run)) (run.notes_index_chars === undefined ? before : after).push({ at: run.started, chars, read: ids.length > 0 });
    for (const file of new Set(ids)) {
      const activity = opened.get(file) ?? { count: 0, last: run.ended!, tasks: new Set<string>() };
      activity.count++;
      if (activity.last < run.ended!) activity.last = run.ended!;
      if (taskRun(run)) activity.tasks.add(run.task);
      opened.set(file, activity);
    }
  }
  function report(rows: typeof before) {
    const chars = rows.reduce((sum, row) => sum + row.chars, 0);
    const dates = rows.map(row => row.at.slice(0, 10)).sort();
    const days = dates.length ? (Date.parse(dates.at(-1)!) - Date.parse(dates[0])) / day + 1 : 1;
    return { runs: rows.length, chars_per_prompt: rows.length ? Math.round(chars / rows.length) : null,
      opened_runs: rows.filter(row => row.read).length, tokens_per_day: rows.length ? Math.round(chars / 4 / days) : null };
  }
  return { opened, pending: missing.length > 0, metrics: { before: report(before), after: report(after) } };
}

export async function changeRetiredNote(store: ForemanStore, project: string, file: string, action: 'restore' | 'delete' | 'keep' | 'retire', remove?: () => Promise<unknown>) {
  const path = await noteSettingsPath(store, project);
  return withLock(path, async () => {
    const note = await store.readNote(project, file);
    const prefs = await noteSettings(store, project);
    if (action !== 'retire') {
      const history = await noteUsage(store, project);
      const last = history.opened.get(file)?.last ?? null, pin = prefs.pins[file], now = Date.now();
      const retired = (!history.pending || Boolean(pin && 'folded' in pin)) && retiredNote(note, last, pin, now);
      if (action === 'keep') {
        if (!retired && (history.pending || !noteRetiringSoon(note, last, pin, now))) {
          throw new ForemanError('This note is no longer due to retire soon. Refresh Context to see its current status.', 409);
        }
      } else if (!retired) {
        throw new ForemanError('This note is no longer retired. Refresh Context to see its current status.', 409);
      }
    }
    if (action === 'restore' || action === 'keep') prefs.pins[file] = { restored: new Date().toISOString() };
    else if (action === 'retire') prefs.pins[file] = { folded: true };
    else {
      if (remove) await remove(); else await store.deleteNote(project, file, note.content);
      delete prefs.pins[file];
    }
    await atomicWrite(path, JSON.stringify(prefs));
    store.changes.emit('change', { path, project });
    return { updated: true };
  });
}
