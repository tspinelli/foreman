import { realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { baseFiles, untrackedFiles } from '../core/context-files.ts';
import { atomicWrite, textFile, withLock } from '../core/files.ts';
import { listProposals, protectMarkers } from '../core/proposals.ts';
import { protectRuleLines, protectedRule, rulesAttempt, rulesReviewPath, sameRuleWording, wholeRuleLines } from '../core/rules.ts';
import type { ForemanStore } from '../core/store.ts';
import { finishedTask } from '../core/task-index.ts';
import { ForemanError } from '../core/types.ts';
import type { Project, Task } from '../core/types.ts';

const month = 30 * 24 * 60 * 60 * 1000;
const reviewing = new Set<string>();
export interface RulesTarget {
  target: string; path: string; label: string; before: string; bytes: number; budget: number;
}

export async function reserveRules(store: ForemanStore, project: Project, targets: RulesTarget[], automatic: boolean) {
  const claimed = new Map<string, string>(), skipped: string[] = [];
  const release = () => { for (const key of claimed.values()) reviewing.delete(key); };
  try {
    await withLock(join(store.root, 'context', 'rules-reviews'), async () => {
      const candidates = targets.filter(file => !automatic || file.bytes > file.budget);
      if (!candidates.length) return;
      const projects = await store.listProjects();
      const repos = new Map(await Promise.all(projects.map(async p => [p.id, await realpath(p.repo).catch(() => p.repo)] as const)));
      const now = Date.now();
      let tasks: Task[] | undefined;
      for (const file of candidates) {
        const key = await rulesReviewPath(store, file.path);
        const label = file.label;
        if (reviewing.has(key)) { skipped.push(label + ' already has a rules review running.'); continue; }
        if (automatic) {
          const lastAttempt = await rulesAttempt(store, file.path);
          if (Date.parse(lastAttempt?.started ?? '') > now - month) continue;
          const lastReview = JSON.parse(await textFile(key, 'null'));
          // Older button reviews saved one result under the shared or project key.
          const legacyKey = file.target !== 'shared' && await rulesReviewPath(store, targets.find(f => f.target === 'shared')?.path ?? `project:${project.id}`);
          const legacy = !lastReview && legacyKey ? JSON.parse(await textFile(legacyKey, 'null')) : null;
          const lastManual = lastReview?.automatic === true ? undefined : lastReview?.date ?? (legacy?.automatic === undefined ? legacy?.date : undefined);
          if (Date.parse(lastManual ?? '') > now - month) continue;
        }
        const owners = file.target === 'shared' ? [project] : projects.filter(p => join(repos.get(p.id)!, p.subdir, 'AGENTS.md') === file.path);
        const proposals = (await Promise.all(owners.map(p => listProposals(store, p.id)))).flat()
          .filter(p => resolve(repos.get(p.project) ?? project.repo, p.path) === file.path);
        if (proposals.some(p => p.status === 'open' || p.status === 'applying')) {
          skipped.push(label + ' already has a change waiting for approval or being applied.');
          continue;
        }
        tasks ??= (await store.listTasks()).filter(task => !finishedTask(task));
        if (tasks.some(task => task.files?.some(path => resolve(repos.get(task.project) ?? project.repo, path) === file.path))) {
          skipped.push(label + ' is listed in a task that is still open.');
          continue;
        }
        if (automatic) {
          const last = proposals.filter(p => p.reviewed_rules && ['rules-file', 'shared-rules-file'].includes(p.kind) && ['rejected', 'approved'].includes(p.status))
            .sort((a, b) => (b.decided ?? b.created).localeCompare(a.decided ?? a.created))[0];
          if (last?.status === 'rejected' && Buffer.byteLength(file.before) - Buffer.byteLength(last.before ?? '') < 2048) continue;
          await atomicWrite(await rulesReviewPath(store, file.path, true), JSON.stringify({ started: new Date().toISOString() }));
        }
        reviewing.add(key);
        claimed.set(file.target, key);
      }
    });
    return { claimed, skipped, release };
  } catch (error) {
    release();
    throw error;
  }
}

export async function flagRulesFailure(store: ForemanStore, files: RulesTarget[]) {
  for (const file of files) {
    const attempt = await rulesAttempt(store, file.path);
    if (!attempt) continue;
    const path = await rulesReviewPath(store, file.path, true);
    await atomicWrite(path, JSON.stringify({ ...attempt, failed: true }));
    store.changes.emit('change', { path });
  }
}

function repoRelative(root: string, path: string) {
  const name = relative(root, path);
  return name && name !== '..' && !name.startsWith('..' + sep) && !isAbsolute(name) ? name : '';
}

export async function missingRuleFiles(source: string, repos: { project: Project; commit: string }[]) {
  const markdown = source.replace(/^ {0,3}(\x60{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[ \t]*\r?$|(?![\s\S]))|(\x60+)[^\n]*?\2/gm, ' ');
  const links = markdown.matchAll(/(?<!\\)\[[^\]\n]*\]\([ \t]*<?([^)>\n]+)>?\)|^ {0,3}\[[^\]\n]+\]:[ \t]*<?([^>\s]+)>?/gm);
  const names = new Map<string, string>();
  for (const [, inline, reference] of links) {
    const name = (inline ?? reference).trim().replace(/\s+["'][^\n]*["']$/, '');
    if (!name || /^(?:\w[\w+.-]*:|\/\/|www\.|#|~|\$)/i.test(name)) continue;
    const path = decodeURIComponentSafe(name.split('#')[0]).replace(/\/$/, '');
    if (!path || /[<>*?{}\[\]$`\\\x00-\x1f]|\.\.\./.test(path)) continue;
    names.set(name, path);
  }
  const missing = new Set(names.keys()), checked = new Set<string>();
  for (const { project, commit } of repos) {
    const candidates = new Map<string, string>();
    for (const [name, path] of names) {
      if (!missing.has(name)) continue;
      const relativePath = repoRelative(project.repo, resolve(project.repo, project.subdir, path));
      if (relativePath) { candidates.set(name, relativePath); checked.add(name); }
    }
    if (!candidates.size) continue;
    const tracked = new Set<string>();
    for (const file of await baseFiles({ ...project, subdir: '' }, '', undefined, commit)) {
      const parts = file.split('/');
      for (let end = 1; end <= parts.length; end++) tracked.add(parts.slice(0, end).join('/'));
    }
    const unknown = [...new Set([...candidates.values()].filter(path => !tracked.has(path)))];
    const untracked = new Set(await untrackedFiles(project, unknown));
    for (const [name, path] of candidates) if (tracked.has(path) || untracked.has(path)) missing.delete(name);
  }
  return [...missing].filter(name => checked.has(name));
}

function decodeURIComponentSafe(path: string) {
  try { return decodeURIComponent(path); } catch { return path; }
}

type RuleEdit = { start: number; end: number; replace: string; move?: { text: string; title: string } };
const lines = (text: string) => text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
export const ruleSize = (bytes: number) => `${Number((bytes / 1024).toFixed(2))} KB`;
const invalidEdit = () => new ForemanError('Each edit must match once and preserve protected rules and markers.');

export function ruleShortfall(file: RulesTarget, after: string) {
  const outside = file.bytes - Buffer.byteLength(file.before), bytes = outside + Buffer.byteLength(after);
  if (bytes <= file.budget) return '';
  const protectedBytes = [...after.matchAll(/[^\n]+\n?/g)].reduce((n, [line]) => n + (protectedRule(line) || /foreman:/i.test(line) ? Buffer.byteLength(line) : 0), 0);
  return `The review reaches ${bytes.toLocaleString('en-US')} bytes for ${file.label} against a ${ruleSize(file.budget)} budget. ${protectedBytes.toLocaleString('en-US')} bytes are protected and ${outside.toLocaleString('en-US')} bytes belong to rules outside this file.`;
}

export function combineRuleEdits(file: RulesTarget, items: any[], movable: Set<string>, automatic: boolean) {
  const { before } = file, edits: RuleEdit[] = [], evidence: string[] = [];
  const emptyCounts = { removed: 0, shortened: 0, reworded: 0, 'moved to notes': 0, 'copied to shared rules': 0 };
  const counts = { ...emptyCounts };
  let dropped = 0;
  for (const item of items) {
    if (!Array.isArray(item.edits) || !item.edits.length || item.move_to_note && item.edits.length !== 1) { dropped++; continue; }
    const pending: RuleEdit[] = [], itemEvidence: string[] = [], itemCounts = { ...emptyCounts };
    let growth = 0;
    try {
      for (const edit of item.edits) {
        const { find, replace } = edit ?? {};
        if (typeof find !== 'string' || !find || typeof replace !== 'string' || find === replace || /foreman:/i.test(find + replace)) throw invalidEdit();
        const at = before.indexOf(find), end = at + find.length;
        if (at < 0 || before.indexOf(find, at + 1) >= 0) throw invalidEdit();
        const move = item.move_to_note ? { text: find, title: item.title } : undefined;
        if (move && (replace || !find.trim() || !wholeRuleLines(before, at, find) || lines(find).some(protectedRule))) throw invalidEdit();
        const startLine = at ? before.lastIndexOf('\n', at - 1) + 1 : 0;
        const nextLine = before.indexOf('\n', end - 1);
        const endLine = nextLine < 0 ? before.length : nextLine + 1;
        const changed = before.slice(startLine, at) + replace + before.slice(end, endLine);
        const original = before.slice(startLine, endLine);
        if ([...edits, ...pending].some(other => startLine < other.end && endLine > other.start) || lines(original).some(protectedRule) ||
            changed && endLine < before.length && !changed.endsWith('\n')) throw invalidEdit();
        const revised = before.slice(0, startLine) + changed + before.slice(endLine);
        protectMarkers(before, revised);
        protectRuleLines(before, revised);
        const removed = lines(original), rewrites = [], added = [], copies = [];
        for (const line of lines(changed)) {
          const index = removed.indexOf(line);
          if (index >= 0) removed.splice(index, 1);
          else added.push(line);
        }
        for (const line of added) {
          const index = removed.findIndex(old => sameRuleWording(old, line));
          if (index >= 0) rewrites.push({ from: removed.splice(index, 1)[0], to: line });
          else if (!automatic && movable.has(line)) copies.push(line);
          else throw invalidEdit();
        }
        pending.push({ start: startLine, end: endLine, replace: changed, move });
        growth += Buffer.byteLength(changed) - Buffer.byteLength(original);
        if (move) {
          itemCounts['moved to notes']++;
          itemEvidence.push(`Moved to an on-demand note, ${move.title}: ${lines(find)[0]}. ${item.why}`);
        } else {
          itemCounts.removed += removed.length;
          itemEvidence.push(...removed.map(line => `Removed: ${line} Reason: ${item.why}`));
          for (const { from, to } of rewrites) {
            const shorter = Buffer.byteLength(from) > Buffer.byteLength(to);
            itemCounts[shorter ? 'shortened' : 'reworded']++;
            itemEvidence.push(`${shorter ? 'Shortened' : 'Reworded'}: ${from} → ${to}. ${item.why}`);
          }
          itemCounts['copied to shared rules'] += copies.length;
          itemEvidence.push(...copies.map(line => `Copied into shared rules: ${line}. ${item.why}`));
        }
      }
      if (automatic && growth >= 0) throw invalidEdit();
    } catch (error) {
      if (!(error instanceof ForemanError)) throw error;
      dropped++;
      continue;
    }
    edits.push(...pending);
    evidence.push(...itemEvidence, ...item.evidence);
    for (const kind of Object.keys(counts) as (keyof typeof counts)[]) counts[kind] += itemCounts[kind];
  }
  let after = before;
  for (const edit of edits.sort((a, b) => b.start - a.start)) after = after.slice(0, edit.start) + edit.replace + after.slice(edit.end);
  const bytes = file.bytes + Buffer.byteLength(after) - Buffer.byteLength(before);
  const moved = edits.flatMap(edit => edit.move ?? []).reverse();
  const changes = Object.entries(counts).flatMap(([label, count]) => count ? [`${count} ${label}`] : []);
  const sizes = ruleSize(file.bytes) === ruleSize(bytes) ? `${file.bytes} bytes to ${bytes} bytes` : `${ruleSize(file.bytes)} to ${ruleSize(bytes)}`;
  const summary = sizes + (changes.length ? ' (' + changes.join(', ') + ')' : '');
  return { after, moved, summary, evidence, dropped };
}
