import { atomicWrite, textFile, withLock } from './files.ts';
import { recordMapUsage } from './map-usage.ts';
import type { ForemanStore } from './store.ts';
import { ForemanError, type Note, type Usage } from './types.ts';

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
  return /^rules-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.md$/i.test(file);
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
          const { notes_opened, notes_index_chars } = recordMapUsage(files);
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
    const ids = run.notes_opened ?? legacy?.notes_opened ?? run.map_notes_opened;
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
