import { stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isAbsolute, relative, resolve } from 'node:path';
import type { ForemanStore } from '../core/store.ts';
import type { Task } from '../core/types.ts';
import { taskCategory } from '../core/task-kinds.ts';
import { skillFiles, repoPath } from '../core/context.ts';
import { frontMatter, jsonLines, textFile } from '../core/files.ts';

interface Item { id: string; kind: 'note' | 'skill' | 'rules' | 'task' | 'file'; label: string; href?: string; detail?: string; state?: Task['state'] | 'waiting'; created?: string; started?: string; updated?: string; landed?: string; landed_work?: boolean; unlanded?: boolean; category?: Task['category']; reviewRounds?: number; extraReviewRounds?: number; stuckStops?: number; weight: number }
interface Graph { nodes: Item[]; edges: { from: string; to: string; why: string }[] }
const run = promisify(execFile);
const cache = new WeakMap<ForemanStore, Map<string, { until: number; dirty: boolean; value: Promise<Graph> }>>();
const title = (text: string, fallback: string) => text.match(/^#\s+(.+)$/m)?.[1] ?? fallback;
const normalized = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim();
const field = (task: Task, name: string) => task.result.match(new RegExp(`^\\s*(?:[-*] )?(?:\\*\\*)?${name}(?:\\*\\*)?\\s*:\\s*(.+)$`, 'im'))?.[1].trim().replace(/^`|`$/g, '');

export function invalidateGraph(store: ForemanStore, project?: string) {
  for (const [id, entry] of cache.get(store) ?? []) {
    if (!project || project === id) entry.dirty = true;
  }
}

/** Read-only, disposable cache; concurrent requests share the same derivation. */
export async function projectGraph(store: ForemanStore, id: string): Promise<Graph> {
  let projects = cache.get(store); if (!projects) { projects = new Map(); cache.set(store, projects); }
  const existing = projects.get(id);
  if (existing?.dirty && existing.until === Infinity) {
    // Wait for the old build before joining or starting its replacement.
    await existing.value.catch(() => {});
    return projectGraph(store, id);
  }
  if (existing && !existing.dirty && existing.until > Date.now()) return existing.value;
  const entry = { until: Infinity, dirty: false, value: buildGraph(store, id) }; projects.set(id, entry);
  try {
    const graph = await entry.value;
    entry.until = Date.now() + 30000;
    return graph;
  } catch (error) { if (projects.get(id) === entry) projects.delete(id); throw error; }
}
async function buildGraph(store: ForemanStore, id: string): Promise<Graph> {
  const project = await store.getProject(id), home = `/p/${encodeURIComponent(id)}`;
  const [notes, skills, tasks] = await Promise.all([store.listNotes(id), skillFiles(store, project), store.listTasks(id)]);
  const nodes: Item[] = [], edges: Graph['edges'] = [], texts = new Map<string, string>(), aliases = new Map<string, string[]>(), seen = new Set<string>();
  const add = (item: Omit<Item, 'weight'>, text = '', names: string[] = []) => { nodes.push({ ...item, weight: 0 }); texts.set(item.id, text); aliases.set(item.id, names.filter(Boolean)); };
  const connect = (from: string, to: string, why: string) => { const key = JSON.stringify([from, to, why]); if (from !== to && !seen.has(key)) { seen.add(key); edges.push({ from, to, why }); } };
  for (const note of notes) {
    const source = note.file.startsWith('sources/') ? frontMatter(note.content).header : null;
    const label = source?.title ?? title(note.content, note.file);
    add({ id: `note:${note.file}`, kind: 'note', label, href: `${home}/notes/${encodeURIComponent(note.file)}`, detail: source ? 'Source: ' + (source.url || source.original) : note.file },
      note.content, [note.file, note.file.replace(/\.md$/, ''), source ? label : title(note.content, ''), source?.url || source?.original]);
  }
  for (const skill of skills) add({ id: `skill:${skill.name}`, kind: 'skill', label: skill.name, href: `${home}/context`, detail: skill.description }, skill.content, [skill.name]);
  for (const file of ['AGENTS.md', 'CLAUDE.md']) {
    // Repository-wide rules win; a selected subfolder can also carry its own rules.
    for (const subdir of new Set(['', project.subdir])) {
      let text: string;
      try { text = await textFile(await repoPath({ ...project, subdir }, file)); }
      catch (error) { if ((error as any).status === 404) continue; throw error; }
      add({ id: `rules:${file}`, kind: 'rules', label: file, href: `${home}/context`, detail: 'Repository rules' }, text);
      break;
    }
  }
  if (project.rules.trim()) add({ id: 'rules:owner', kind: 'rules', label: 'Rules for agents', href: `${home}/context`, detail: 'Rules from the project owner' }, project.rules);
  const taskItems = new Map<string, Item>();
  for (const task of tasks) {
    add({ id: `task:${task.id}`, kind: 'task', label: task.title, href: `/t/${encodeURIComponent(task.id)}`, category: taskCategory(task).category, created: task.created, started: task.started_at, updated: task.updated, unlanded: !!task.unlanded, state: task.state === 'stuck' || task.state === 'done' || task.state === 'cancelled' ? task.state : task.needs_you ? 'waiting' : task.state }, `${task.plan}\n${task.result}`, [task.id, task.jira_key ?? '']);
    taskItems.set(task.id, nodes.at(-1)!);
  }
  const pathLinks = new Map<string, Set<string>>(), changed = new Set<string>();
  const cleanPath = (raw: string) => {
    let path = raw.replaceAll('\\', '/').replace(/[.,:;]+$/, '').replace(/^\.\//, '').replace(/\/$/, '');
    if (isAbsolute(path)) path = relative(resolve(project.repo, project.subdir), path);
    if (project.subdir && path.startsWith(project.subdir + '/')) path = path.slice(project.subdir.length + 1);
    if (!path || path.startsWith('/') || path.split('/').some(p => !p || p === '..' || p === '.git') || /[\x00-\x1f]/.test(path)) return '';
    // Never expose credential-like paths as source items, even if mentioned in history.
    if (path.split('/').some(p => /^\.env(?:\.|$)|^(?:secrets|credentials)(?:\.|$)/i.test(p))) return '';
    return path;
  };
  const linkPath = (from: string, path: string, why: string, change = false) => {
    path = cleanPath(path); if (!path) return;
    const sources = pathLinks.get(path) ?? new Set(); sources.add(from); pathLinks.set(path, sources);
    if (change) changed.add(path);
    connect(from, `file:${path}`, why);
  };
  // Paths are recognized in prose, backticks and markdown links; content of source files is never read.
  const paths = (text: string) => [...new Set((text.match(/(?:\.?\/?[\w@.-]+\/)+[\w@.\/-]*|\b[\w-]+\.(?:[cm]?[jt]sx?|swift|py|rs|go|c|h|cpp|hpp|m|mm|java|kt|kts|vue|svelte|rb|php|cs|md|json|ya?ml|css|html|sh|toml)\b/g) ?? []).map(cleanPath).filter(Boolean))];
  const valid = new Map<string, Promise<boolean>>();
  const exists = (path: string) => { if (!valid.has(path)) valid.set(path, (async () => { try { const info = await stat(await repoPath(project, path)); return info.isFile() || info.isDirectory(); } catch { return false; } })()); return valid.get(path)!; };
  const mentions = async (from: string, text: string, citations = false) => {
    if (!citations) for (const path of paths(text)) if (await exists(path) || changed.has(path)) linkPath(from, path, 'Mentions this path');
    const lower = normalized(text);
    for (const [to, names] of aliases) if ((!citations || to.startsWith('note:sources/')) && names.some(name => {
      const needle = normalized(name);
      let index = lower.indexOf(needle);
      while (index >= 0) {
        if (!/[\w-]/.test(lower[index - 1] ?? '') && !/[\w-]/.test(lower[index + needle.length] ?? '')) return true;
        index = lower.indexOf(needle, index + 1);
      }
      return false;
    })) connect(from, to, citations ? 'Cites this source' : 'Mentions this item');
  };
  for (const task of tasks) {
    const from = `task:${task.id}`, events = await store.readEvents(task.id);
    const item = taskItems.get(task.id)!;
    const reviews = (await store.readReviews(task.id)).filter(review => !review.reused_from);
    item.reviewRounds = reviews.length;
    item.extraReviewRounds = reviews.length - new Set(reviews.map(review => review.gate)).size;
    item.stuckStops = events.filter(event => event.data.action === 'stuck' || event.type === 'stuck').length;
    if (task.state === 'done' && !task.unlanded) {
      const finish = events.findLast(event => event.data.to === 'done' && typeof event.data.action === 'string');
      item.landed_work = finish ? finish.data.action === 'landed' : !!task.landed_commit || (!task.kind && !task.outcome);
      if (item.landed_work) item.landed = finish?.t ?? task.updated;
    }
    await mentions(from, [task.plan, task.result, ...events.map(e => e.text + ' ' + JSON.stringify(e.data))].join('\n'), true);
    let found = false;
    const tree = task.worktree || field(task, '(?:Worktree|Worktree path)');
    if (tree && isAbsolute(tree)) {
      try {
        if ((await stat(tree)).isDirectory()) {
          const base = task.base || field(task, 'Base') || project.base || 'main';
          if (!base.startsWith('-') && !/[\x00-\x20]/.test(base)) {
            const opts = { cwd: tree, timeout: 5000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' } };
            const committed = (await run('git', ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', `${base}...HEAD`, '--'], opts)).stdout;
            const pending = (await run('git', ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', 'HEAD', '--'], opts)).stdout;
            const untracked = (await run('git', ['ls-files', '--others', '--exclude-standard', '-z', '--'], opts)).stdout;
            for (const path of new Set((committed + pending + untracked).split('\0').filter(Boolean))) {
              const local = project.subdir ? relative(project.subdir, path) : path;
              linkPath(from, local, 'Changed this file', true);
            }
            found = true;
          }
        }
      } catch { /* Removed trees and unavailable bases fall back to recorded paths. */ }
    }
    if (!found) for (const path of paths(`${task.result}\n${task.plan}\n${events.map(e => `${e.text}\n${JSON.stringify(e.data)}`).join('\n')}`)) linkPath(from, path, 'Changed this file', true);
    if (!skills.length) continue;
    // Receipts identify runs; tool-read evidence in those runs identifies actual skill use.
    for (const receipt of await store.readRuns(task.id)) {
      const transcript = await store.readRunTranscript(task.id, receipt.run);
      const reads = transcript.split('\n').flatMap(line => {
        let e: any; try { e = JSON.parse(line); } catch { return []; } // CLI diagnostics and interrupted lines are retained verbatim.
        const blocks = Array.isArray(e.message?.content) ? e.message.content : [];
        return [...blocks.filter((b: any) => b.type === 'tool_use' && ['Read', 'Bash'].includes(b.name)).map((b: any) => String(b.input?.file_path ?? b.input?.command ?? '')),
          ...(['command_execution', 'commandExecution'].includes(e.item?.type) ? [String(e.item.command ?? '')] : [])];
      }).join('\n').replaceAll('\\', '/');
      for (const skill of skills) if (reads.includes(`/skills/${skill.name}/SKILL.md`)) connect(from, `skill:${skill.name}`, 'Used this skill');
    }
  }
  const lessons = jsonLines<any>(await textFile(await store.path('projects', id, 'lessons.jsonl'), ''));
  for (const lesson of lessons) if (lesson.kind === 'learned' && typeof lesson.text === 'string' && tasks.some(t => t.id === lesson.task)) {
    for (const note of notes) if (normalized(note.content).includes(normalized(lesson.text)) && lesson.text.trim()) connect(`task:${lesson.task}`, `note:${note.file}`, 'Added a learned fact');
  }
  for (const item of nodes) if (item.kind !== 'task') await mentions(item.id, texts.get(item.id) ?? '');
  const files = [...pathLinks].filter(([path, sources]) => changed.has(path) || sources.size >= 2).sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0])).slice(0, 2000);
  for (const [path] of files) add({ id: `file:${path}`, kind: 'file', label: path, detail: 'Source file or folder' });
  const byId = new Map(nodes.map(n => [n.id, n]));
  const kept = edges.filter(e => byId.has(e.from) && byId.has(e.to));
  for (const e of kept) { byId.get(e.from)!.weight++; byId.get(e.to)!.weight++; }
  return { nodes, edges: kept };
}
