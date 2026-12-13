import type { ForemanStore } from './store.ts';
import type { RunReceipt } from './types.ts';
import { atomicWrite, textFile } from './files.ts';
import { relative } from 'node:path';
import { git } from './repositories.ts';
import { contextBase } from './context-files.ts';

export function detectSkillsUsed(transcript: string): string[] {
  return detectContextUsed(transcript, /(?:^|[\s/'"])(?:[^\s'";|]*\/)?skills\/([a-z0-9]+(?:-[a-z0-9]+)*)\/SKILL\.md(?=$|[\s'";|])/g, true);
}

export function detectAgentsUsed(transcript: string): string[] {
  return detectContextUsed(transcript, /(?:^|[\s/'"])\.claude\/agents\/([\w.-]+)\.md(?=$|[\s'";|])/g);
}

/** Only tool inputs count, never prompts, prose or command output. */
function detectContextUsed(transcript: string, pattern: RegExp, nativeSkill = false): string[] {
  const names = new Set<string>();
  const paths = (text: string) => {
    for (const match of text.replaceAll('\\', '/').matchAll(pattern)) names.add(match[1]);
  };
  const command = (text: string) => {
    // Recognize the read commands emitted by the supported CLIs, including shell wrappers.
    // Compound commands are split conservatively; an echo or path in a prompt is not a read.
    for (const part of text.split(/\s*(?:&&|;|\n|\|)\s*/)) {
      const read = part.replace(/^(?:\S*\/)?(?:bash|zsh|sh)\s+-[lc]+\s+['"]/, '').trim();
      if (/^(?:\S*\/)?(?:cat|head|tail|sed)\s/.test(read) && !/\bsed\s+.*-i\b|(?:^|\s)>/.test(read)) paths(read);
    }
  };
  const reads = new Map<string, string>(), commands = new Map<string, string>();
  for (const line of transcript.split('\n')) {
    let event: any; try { event = JSON.parse(line); } catch { continue; }
    const content = event?.message?.content;
    for (const block of Array.isArray(content) ? content : []) {
      if (block.type === 'tool_use' && block.name === 'Read') reads.set(block.id ?? String(reads.size), String(block.input?.file_path ?? ''));
      if (block.type === 'tool_result' && block.is_error) { reads.delete(block.tool_use_id); commands.delete(block.tool_use_id); }
      if (block.type === 'tool_use' && block.name === 'Bash') commands.set(block.id ?? String(commands.size), String(block.input?.command ?? ''));
      // Claude's native Skill tool uses the same tool_use envelope as Read.
      if (nativeSkill && block.type === 'tool_use' && block.name === 'Skill' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(block.input?.skill)) names.add(block.input.skill);
    }
    if (event?.type === 'item.completed' && ['command_execution', 'commandExecution'].includes(event.item?.type) && event.item.exit_code === 0) command(String(event.item.command ?? ''));
  }
  for (const path of reads.values()) paths(path);
  for (const text of commands.values()) command(text);
  return [...names].sort();
}

type Entry = { started: string; names: string[] };
type SkillFile = { path: string; added: string; scope: string };
type Cache = { version: number; runs: Record<string, Entry>; added?: Record<string, string> };
const jobs = new Map<string, Promise<void>>();
const cachePath = (store: ForemanStore, project: string) => store.path('projects', project, 'skill-usage.json');
async function cacheRead(store: ForemanStore, project: string): Promise<Cache> {
  try { const value = JSON.parse(await textFile(await cachePath(store, project), '{}')); if (value.version === 1 && value.runs) return value; } catch {}
  return { version: 1, runs: {} };
}
async function receipts(store: ForemanStore, project: string) {
  const result: { key: string; task: string; receipt: RunReceipt }[] = [];
  for (const task of await store.listTasks(project)) for (const receipt of await store.readRuns(task.id)) {
    if (receipt.ended) result.push({ key: `${task.id}:${receipt.run}:${receipt.started}`, task: task.id, receipt });
  }
  return result;
}
/** One scan per old completed run, off the request path. Never re-record usage or touch live receipts. */
export async function backfillSkillUsage(store: ForemanStore, project: string, files: SkillFile[] = []): Promise<void> {
  const key = store.root + '/' + project;
  if (jobs.has(key)) return jobs.get(key)!;
  const job = (async () => {
    const cache = await cacheRead(store, project); let changed = false;
    cache.added ??= {};
    const config = await store.getProject(project);
    for (const file of files) if (!cache.added[file.path]) {
      let added = file.added;
      if (file.scope === 'project') try {
        const history = await git(config.repo, 'log', '--diff-filter=A', '--format=%aI', await contextBase(config), '--', relative(config.repo, file.path));
        added = history.split('\n')[0] || added;
      } catch { /* A shared/untracked file uses its first observed creation date. */ }
      cache.added[file.path] = added; changed = true;
    }
    for (const run of await receipts(store, project)) {
      if (run.receipt.skills_used !== undefined || cache.runs[run.key]) continue;
      const names = detectSkillsUsed((await store.readRunFiles(run.task, run.receipt.run)).transcript);
      cache.runs[run.key] = { started: run.receipt.started, names }; changed = true;
    }
    if (changed) { const path = await cachePath(store, project); await atomicWrite(path, JSON.stringify(cache)); store.changes.emit('change', { path, project }); }
  })();
  jobs.set(key, job);
  try { await job; } finally { jobs.delete(key); }
}
export async function skillUsage(store: ForemanStore, project: string, files: SkillFile[] = []) {
  const cache = await cacheRead(store, project), runs = await receipts(store, project);
  const pending = runs.some(r => r.receipt.skills_used === undefined && !cache.runs[r.key]);
  if (pending || files.some(f => !cache.added?.[f.path])) {
    setImmediate(() => { void backfillSkillUsage(store, project, files).catch(error => store.changes.emit('warning', `Skill history: ${error.message}`)); });
  }
  return { pending, added: cache.added ?? {}, runs: runs.map(r => ({ started: r.receipt.started, names: r.receipt.skills_used ?? cache.runs[r.key]?.names ?? [] })).sort((a, b) => b.started.localeCompare(a.started)) };
}
