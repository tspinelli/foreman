import { mapIndexHeading } from './map-context.ts';
import { stat } from 'node:fs/promises';
import type { ForemanStore } from './store.ts';
import type { RunFiles, Usage } from './types.ts';
import { atomicWrite, frontMatter, missing, textFile } from './files.ts';

export function recordMapUsage({ prompt, transcript }: RunFiles) {
  const index = /^Notes index \(read files when relevant\):\n([\s\S]*?)(?=\n\n|(?![\s\S]))/m.exec(prompt)?.[1] ?? '';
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
    const note = /(?:^|\/)notes\/((?:(?:map|research|sources)\/)?[^/\r\n]+\.md)$/.exec(path.trim());
    if (direct && note) opened.add(note[1]);
    for (const quoted of path.matchAll(/(['"])([^'"\r\n]+)\1/g)) {
      const note = /(?:^|\/)notes\/((?:(?:map|research|sources)\/)?[^/\r\n]+\.md)$/.exec(quoted[2]);
      if (note) opened.add(note[1]);
    }
    for (const m of path.matchAll(/(?:^|[\s'"\x60/])notes\/((?:(?:map|research|sources)\/)?[^/\s'"\x60]+\.md)(?=$|[\s'"\x60])/g)) opened.add(m[1]);
    for (const m of path.matchAll(/(?:(?:^|[\s'"])(?:\.\/)?(?:notes\/)?|\/notes\/)(map\/[a-z0-9-]+\.md)(?=$|[\s'"])/g)) opened.add(m[1]);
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
  return { exploration: { reads, searches, edited }, notes_opened: [...opened].sort(), notes_index_chars: index.length, map_notes_opened: [...opened].filter(file => file.startsWith('map/')).sort(), map_index: prompt.split('\n').includes(mapIndexHeading) || /^map\/[a-z0-9-]+\.md:/m.test(index) };
}

type Entry = ReturnType<typeof recordMapUsage> & { backfilled: true };
type Cache = Record<string, Entry | null>;
const jobs = new Set<string>();
const key = (u: Usage) => JSON.stringify([u.task, u.run, u.started]);
const tokens = (u: Usage) => u.tokens.input - u.tokens.cached + u.tokens.output;
const minutes = (u: Usage) => (Date.parse(u.ended!) - Date.parse(u.started)) / 60000;
const median = (ns: number[]) => {
  ns.sort((a, b) => a - b);
  return (ns[Math.floor((ns.length - 1) / 2)] + ns[Math.floor(ns.length / 2)]) / 2;
};
type Row = { tokens: number; minutes: number; exploration: number | null; opened: boolean | null; fixes: number; stuck: boolean; backfilled: number };
function arm(rows: Row[]) {
  const n = rows.length, measured = rows.flatMap(r => r.exploration === null ? [] : [r.exploration]);
  return { n, backfilled: rows.reduce((s, r) => s + r.backfilled, 0), comparison: n < 10 ? null : {
    tokens: median(rows.map(r => r.tokens)), minutes: median(rows.map(r => r.minutes)), exploration_n: measured.length,
    exploration: measured.length >= 10 ? median(measured) : null, fixes: rows.reduce((s, r) => s + r.fixes, 0), stuck: rows.filter(r => r.stuck).length / n,
  }, reason: n < 10 ? 'not enough tasks yet' : undefined };
}

export async function mapReviewState(store: ForemanStore, project: string) {
  const state = JSON.parse(await textFile(await store.path('projects', project, 'map.json'), '{}'));
  // Approval publishes the draft directory before it records the final state in map.json.
  if (state.status === 'review') {
    try {
      await stat(await store.path('projects', project, 'notes', 'map'));
      return { ...state, approved: true, status: 'approved' };
    } catch (error) { if (!missing(error)) throw error; }
  }
  return state;
}

export async function projectMapSummary(store: ForemanStore, project: string, since: number, until: number, fixes: Set<string>) {
  const all = await store.readUsage({ project }), mapping = all.filter(u => u.task.startsWith('map:'));
  const state = await mapReviewState(store, project);
  const first = state.approved ? Date.parse(state.approved_at) : NaN;
  const period = (u: Usage) => Date.parse(u.started) >= since && Date.parse(u.started) <= until;
  const tasks = (await store.listTasks(project)).filter(t => t.kind !== 'research');
  const eligible = new Set(tasks.map(t => t.id)), byTask = new Map<string, Usage[]>();
  const path = await store.path('projects', project, 'map-usage.json');
  const cache: Cache = JSON.parse(await textFile(path, '{}')), missing: Usage[] = [];
  const month = new Date(until); month.setHours(0, 0, 0, 0); month.setDate(month.getDate() - 29);
  const notes = new Map<string, { opens: number; tasks: Set<string>; tokens: number; runs: number; recent: boolean; refreshed: boolean }>();
  function note(id: string) {
    if (!notes.has(id)) notes.set(id, { opens: 0, tasks: new Set(), tokens: 0, runs: 0, recent: false, refreshed: false });
    return notes.get(id)!;
  }
  for (const file of await store.listNotes(project)) if (file.file.startsWith('map/')) {
    note(file.file).refreshed = Date.parse(frontMatter(file.content).header.refreshed) >= +month;
  }
  for (const u of mapping.filter(period)) {
    const item = note('map/' + u.task.split(':').at(-1) + '.md');
    item.tokens += tokens(u); item.runs++;
  }
  let unknownRecent = false;
  for (const u of all) {
    if (!eligible.has(u.task) || !u.ended || ['chat', 'research'].includes(u.step)) continue;
    if (!byTask.has(u.task)) byTask.set(u.task, []);
    byTask.get(u.task)!.push(u);
    const k = key(u), ids = u.map_notes_opened ?? cache[k]?.map_notes_opened;
    // New receipts record map_index even when the completed run had no transcript.
    if (u.map_index === undefined && !u.exploration && !(k in cache)) missing.push(u);
    if (!ids && Date.parse(u.started) >= +month) unknownRecent = true;
    for (const id of ids ?? []) {
      const item = note(id);
      if (period(u)) { item.opens++; item.tasks.add(u.task); }
      if (Date.parse(u.started) >= +month) item.recent = true;
    }
  }
  if (missing.length && !jobs.has(path)) {
    jobs.add(path);
    setImmediate(async () => {
      try {
        const updated = { ...cache };
        for (const u of missing) {
          const files = await store.readRunFiles(u.task, u.run);
          updated[key(u)] = files.transcript.trim() ? { ...recordMapUsage(files), backfilled: true } : null;
        }
        await atomicWrite(path, JSON.stringify(updated)); store.changes.emit('change', { path, project });
      } catch (e) { store.changes.emit('warning', String(e)); } finally { jobs.delete(path); }
    });
  }
  const groups = [];
  let saved = 0, before_n = 0, after_n = 0, backfilled = 0;
  for (const size of ['small', 'medium', 'large']) {
    const before: Row[] = [], after: Row[] = [];
    for (const t of tasks.filter(t => t.size === size)) {
      const runs = byTask.get(t.id);
      if (!runs?.length) continue;
      const start = Math.min(...runs.map(u => Date.parse(u.started)));
      if (!Number.isFinite(first) || start < since || start > until) continue;
      const data = runs.map(u => u.exploration ? u : cache[key(u)]);
      const known = data.every(r => r?.exploration);
      const row = { tokens: runs.reduce((s,u) => s + tokens(u), 0), minutes: runs.reduce((s,u) => s + minutes(u), 0),
        exploration: known ? data.reduce((s,r) => s + r!.exploration!.reads + r!.exploration!.searches, 0) : null,
        opened: data.some(r => r?.map_notes_opened?.length) ? true : known ? false : null,
        fixes: runs.filter(u => fixes.has(key(u))).length, stuck: (await store.readEvents(t.id)).some(e => e.type === 'stuck' || e.data.to === 'stuck'),
        backfilled: runs.filter(u => !u.exploration && cache[key(u)]).length };
      (start < first ? before : after).push(row);
    }
    const b = arm(before), a = arm(after);
    groups.push({ size, before: b, after: a, opened: arm(after.filter(r => r.opened === true)), unopened: arm(after.filter(r => r.opened === false)) });
    if (b.comparison && a.comparison) {
      saved += (b.comparison.tokens - a.comparison.tokens) * a.n;
      before_n += b.n; after_n += a.n; backfilled += b.backfilled + a.backfilled;
    }
  }
  const costs = mapping.filter(period), mapping_tokens = costs.reduce((s,u) => s + tokens(u), 0);
  return { approved: state.approved === true, approval_recorded: Number.isFinite(first), groups, notes: [...notes].map(([id, v]) => ({ id, opens: v.opens, n: v.tasks.size, tokens: v.tokens, runs: v.runs, not_used: v.refreshed && !v.recent && !unknownRecent })),
    mapping_tokens, mapping_minutes: costs.reduce((s,u) => s + minutes(u), 0), mapping_runs: costs.length,
    net: after_n ? saved - mapping_tokens : null, before_n, after_n, backfilled, pending: !!missing.length };
}
