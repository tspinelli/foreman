import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';
import { agentsMayRead } from '../core/secrets.ts';
import type { CodeResult, Project, ReviewRecord, Task } from '../core/types.ts';
import { git } from './git.ts';
import { testFile } from './test-weakening.ts';

const declaration = /(?:^|[;)](?=[ \t]))([ \t]*)(?:await\s+)?(?:test|it)(?:\.(?:skip|only|todo))?\s*\(\s*(['"`])(.+?)\2|^(\s*)(?:@Test\b.*?\bfunc\s+|func\s+)(\w+)\s*\(/;

export function testTexts(source: string) {
  const lines = source.split('\n'), tests = new Map<string, string>();
  for (const [i, line] of lines.entries()) {
    const match = declaration.exec(line);
    if (!match) continue;
    const indent = line.search(/\S/);
    const name = match[3] ?? match[5];
    let end = i + 1;
    if (!/(?:\}\s*\)?;?|\);)\s*$/.test(line)) while (end < lines.length) {
      const next = lines[end];
      if (declaration.test(next) && next.search(/\S/) <= indent) break;
      end++;
      if (next.search(/\S/) <= indent && /^\s*\}/.test(next)) break;
    }
    const attribute = /^\s*@Test\b/.test(lines[i - 1] ?? '');
    const start = attribute ? i - 1 : i;
    const bodyLines = lines.slice(start, end);
    if (match.index) bodyLines[i - start] = line.slice(match.index + 1).trimStart();
    const body = bodyLines.map(text => text.slice(Math.min(indent, Math.max(0, text.search(/\S/))))).join('\n');
    tests.set(name, tests.has(name) ? tests.get(name) + '\n' + body : body);
  }
  return tests;
}

export function editedTests(before: Map<string, string>, after: Map<string, string>) {
  const destinations = new Map<string, number>();
  for (const [key, body] of after) if (!before.has(key)) destinations.set(body, (destinations.get(body) ?? 0) + 1);
  return [...before].filter(([key, body]) => {
    if (after.get(key) === body) return false;
    const moved = !after.has(key) && destinations.get(body);
    if (moved) destinations.set(body, moved - 1);
    return !moved;
  }).map(([key]) => key);
}

function readableTests(project: Project, files: string[]) {
  const access = { ...project, share_agents: Object.fromEntries(Object.entries(project.share_agents ?? {}).map(([path, allow]) => [join(project.subdir, path), allow])) };
  return files.filter(file => (testFile.test(file) || /(?:^|\/)(?:__snapshots__|[^/]+-snapshots)\//.test(file)) && agentsMayRead(access, file));
}

async function readTexts(task: Task, commit: string, files: string[], signal: AbortSignal) {
  if (!files.length) return new Map<string, string>();
  const present = new Set((await git(task.worktree!, ['ls-tree', '-r', '--name-only', '-z', commit, '--', ...files.map(file => ':(literal)' + file)], signal)).split('\0'));
  return new Map(await Promise.all(files.filter(file => present.has(file)).map(async file =>
    [file, await git(task.worktree!, ['show', '-z', commit + ':' + file], signal)] as const)));
}

export async function testVerdictPatch(task: Task, project: Project, from: string, to: string, files: string[], signal: AbortSignal) {
  const paths = readableTests(project, [...new Set(files)]).map(file => ':(literal)' + file);
  return paths.length ? '\nDiff for the requested tests:\n' +
    await git(task.worktree!, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', from, to, '--', ...paths], signal) : '';
}

export async function recordTestUpdates(task: Task, project: Project, before: string, fork: string, result: CodeResult, fix: boolean, signal: AbortSignal) {
  const run = (args: string[]) => git(task.worktree!, args, signal);
  const head = await run(['rev-parse', 'HEAD']);
  const changed = async (base: string) => (await run(['diff', '--name-only', '--no-renames', '-z', base, head, '--', project.subdir || '.'])).split('\0');
  const files = readableTests(project, await changed(before));
  const [old, current] = await Promise.all([readTexts(task, before, files, signal), readTexts(task, head, files, signal)]);
  const blocks = (sources: Map<string, string>) => new Map([...sources].flatMap(([file, source]) =>
    [...testTexts(source)].map(([name, body]) => [JSON.stringify([file, name]), body] as const)));
  const oldBlocks = blocks(old), newBlocks = blocks(current);
  const edited = new Set(editedTests(oldBlocks, newBlocks));
  const updates = structuredClone(task.test_updates ?? []);
  let nextKey = Math.max(0, ...updates.map(u => Number(u.key.slice(1)))) + 1;
  for (const file of files) {
    if (!old.has(file) || !current.has(file)) continue;
    const keyFor = (name: string) => JSON.stringify([file, name]);
    const removed = new Set([...testTexts(old.get(file)!).keys()].filter(name => edited.has(keyFor(name)) && !newBlocks.has(keyFor(name))));
    const added = new Set([...testTexts(current.get(file)!).keys()].filter(name => !oldBlocks.has(keyFor(name))));
    if (!removed.size || !added.size) continue;
    const patch = await run(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--unified=3', before, head, '--', ':(literal)' + file]);
    for (const hunk of patch.split(/^@@ .* @@/m).slice(1)) {
      const titles = (prefix: string) => hunk.split('\n').flatMap(line => {
        if (!line.startsWith(prefix)) return [];
        const match = declaration.exec(line.slice(1));
        return match ? [match[3] ?? match[5]] : [];
      });
      const oldNames = titles('-').filter(name => removed.has(name));
      const newNames = titles('+').filter(name => added.has(name));
      if (oldNames.length !== 1 || newNames.length !== 1) continue;
      const [oldName] = oldNames, [newName] = newNames;
      edited.delete(keyFor(oldName));
      edited.add(keyFor(newName));
      const prior = updates.find(update => update.file === file && update.test === oldName);
      if (prior) prior.test = newName;
    }
  }
  for (const key of edited) {
    const [file, test] = JSON.parse(key) as [string, string];
    add(file, test, '');
  }
  for (const file of files) {
    const reports = result.test_updates?.filter(u => u.file === file || u.file === relative(project.subdir || '.', file)) ?? [];
    const unparsed = !testTexts(old.get(file) ?? '').size && !testTexts(current.get(file) ?? '').size;
    for (const report of reports) {
      const key = JSON.stringify([file, report.test]);
      if (edited.has(key) || !oldBlocks.has(key) && newBlocks.has(key) && ![...oldBlocks.values()].includes(newBlocks.get(key)!) ||
          unparsed) add(file, report.test, report.reason);
    }
    if (fix && !reports.length && !old.has(file) && [...testTexts(current.get(file) ?? '').values()].some(body => /\b(?:test|it)\.(?:skip|only|todo)\b/.test(body) && ![...oldBlocks.values()].includes(body))) add(file, file, '');
  }
  for (const update of updates) {
    const report = result.test_updates?.find(u => (u.file === update.file || u.file === relative(project.subdir || '.', update.file)) && u.test === update.test);
    const reason = report?.reason.trim();
    if (reason) update.reason = reason;
  }
  return currentTestUpdates({ ...task, test_updates: updates }, project, fork, head, signal);

  function add(file: string, test: string, reason: string) {
    const prior = updates.find(u => u.file === file && u.test === test)
      ?? updates.find(u => u.file === file && u.test === file && !u.reason);
    if (prior) Object.assign(prior, { test, reason: reason.trim() || prior.reason });
    else updates.push({ key: 'U' + nextKey++, file, test, reason: reason.trim() });
  }
}

export async function currentTestUpdates(task: Task, project: Project, fork: string, head: string, signal: AbortSignal) {
  const updates = task.test_updates ?? [];
  const files = readableTests(project, [...new Set(updates.map(u => u.file))]);
  const [before, after] = await Promise.all([readTexts(task, fork, files, signal), readTexts(task, head, files, signal)]);
  const changed = new Map(files.filter(file => before.get(file) !== after.get(file)).map(file =>
    [file, [testTexts(before.get(file) ?? ''), testTexts(after.get(file) ?? '')]] as const));
  return updates.filter(update => {
    const texts = changed.get(update.file);
    if (!texts) return false;
    const [old, current] = texts;
    return update.test === update.file || (!old.size && !current.size) || old.get(update.test) !== current.get(update.test);
  });
}

export const missingTestReason = (text: string) => /^U\d+ changed a test without a reason: /.test(text);

export function withdrawnTestReason(finding: string, key: string, version: string, history: ReviewRecord[], previous: ReviewRecord | undefined, withdrawn: unknown) {
  const matches = (record: ReviewRecord, numbers: unknown) => record.test_verdicts?.[key]?.version === version
    && Array.isArray(numbers) && numbers.some(n => Number.isInteger(n) && record.findings[n - 1]?.text === finding);
  return (!!previous && matches(previous, withdrawn)) || history.some(record => {
    if (!record.withdrawn?.length) return false;
    const earlier = history.find(candidate => candidate.id === record.previous_id);
    return !!earlier && matches(earlier, record.withdrawn);
  });
}

export async function updateVersions(task: Task, project: Project, commit: string, signal: AbortSignal) {
  const updates = [...task.test_updates ?? [], ...task.snapshot_update?.files ?? []];
  const sources = await readTexts(task, commit, readableTests(project, [...new Set((task.test_updates ?? []).map(u => u.file))]), signal);
  return Object.fromEntries(updates.map(update => {
    const source = sources.get(update.file);
    const tests = testTexts(source ?? '');
    const content = 'reason' in update
      ? tests.get(update.test) ?? (update.test === update.file || !tests.size ? source ?? null : null)
      : [update.path, update.before, update.current ?? update.after];
    return [update.key, createHash('sha256').update(JSON.stringify([update.file, update.test, content])).digest('hex')];
  }));
}

export function testVerdicts(
  versions: Record<string, string>,
  previous: NonNullable<ReviewRecord['test_verdicts']>,
  notes: string[], blocking: string[], agreed: (note: string) => string[],
) {
  return Object.fromEntries(Object.entries(versions).map(([key, version]) => {
    const rejection = blocking.find(text => new RegExp('\\b' + key + '\\b', 'i').test(text))
      ?? notes.find(text => text.startsWith(key + ' disagreed:') && text.slice(key.length + 11).trim());
    const note = notes.find(text => agreed(text).includes(key));
    const prior = previous[key];
    return [key, rejection ? { version, blocking: rejection } : note ? { version, note }
      : prior?.version === version && prior.note ? prior : { version }];
  }));
}
