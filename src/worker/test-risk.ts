import { readFile } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { safePath } from '../core/files.ts';
import { agentsMayRead } from '../core/secrets.ts';
import type { Project, Task } from '../core/types.ts';
import { diff, forkPoint, git } from './git.ts';
import { scanModule } from './related-tests.ts';
import { attributeToRevert } from './revert-attribution.ts';
import { describeAssertionLoss, detailAssertionLoss, testSource } from './test-scan-detail.ts';
import { testTexts } from './test-updates.ts';
import { blocks, waivedRisk, fixedPrefix, fixtureFile, scanFinding, testFile, weakenedTests } from './test-weakening.ts';
import { unrunAdvice, unrunKind, unrunTests } from './unrun-tests.ts';

function checkTargets(project: Project) {
  const scripts = new Map<string, string[]>(), paths = new Map<string, string>();
  const commands = [...project.checks, project.gates?.types, project.gates?.lint, project.gates?.tests, project.gates?.tests_full, project.build_gate?.command]
    .filter((command): command is string => !!command);
  for (const command of commands) {
    let dir = project.subdir;
    for (const part of command.split(/&&|\|\||[;|\n]/)) {
      const words = (part.match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? []).map(word => word.replace(/^(['"])(.*)\1$/, '$2'));
      const [tool, arg] = words;
      if (tool === 'cd' && arg) { dir = join(dir, arg); continue; }
      if (/^(?:npm|pnpm|yarn|bun)$/.test(tool)) {
        const name = arg === 'run' ? words[2] : arg;
        const manifest = join(dir, 'package.json');
        if (name) scripts.set(manifest, [...scripts.get(manifest) ?? [], name]);
        if (tool === 'bun' && name && !isAbsolute(name)) paths.set(join(dir, name), command);
      } else {
        const runner = /^(?:node|tsx|deno|python[\d.]*|ruby|perl|bash|sh|zsh)$/.test(tool?.split('/').at(-1) ?? '');
        const args = words.slice(1).filter(word => !word.startsWith('-'));
        const files = !runner ? [tool] : words.includes('--test') ? args : args.slice(0, 1);
        for (const file of files) if (file && !isAbsolute(file) && !file.startsWith('-')) paths.set(join(dir, file), command);
      }
    }
  }
  return { scripts, paths, commands };
}

const outsideCode = (text: string) => text.replace(/`+[^`]*`+/g, ' ');

function listedTestRemovals(plan: string) {
  const items: string[] = [];
  const listItem = /^(\s*)(?:[-+*]|\d+[.)])\s+(.+)$/;
  const removalHeading = /\b(?:tests?\s+(?:(?:that\s+)?(?:is|are|will\s+be)\s+)?(?:removed|deleted|dropped|retired)|tests?\s+to\s+(?:remove|delete|drop|retire)|(?:remove|delete|drop|retire)\s+(?:(?:the|these|those)\s+)?tests?)\b/i;
  const negated = /\b(?:no|not|none|never|without|keep|keeps|keeping|kept|retain(?:ed)?|don['’]t)\b/i;
  let headingIndent = Infinity, keptIndent = Infinity;
  for (const line of plan.split('\n')) {
    if (!line.trim()) continue;
    const item = listItem.exec(line);
    const indent = /^\s*/.exec(line)![0].length;
    const prose = outsideCode(item?.[2] ?? line);
    if (item && indent > headingIndent) {
      if (indent > keptIndent) continue;
      keptIndent = negated.test(prose) ? indent : Infinity;
      if (keptIndent === Infinity) items.push(item[2]);
      continue;
    }
    keptIndent = Infinity;
    headingIndent = /:\s*$/.test(prose) && removalHeading.test(prose) && !negated.test(prose)
      ? indent - Number(!item) : Infinity;
  }
  return items;
}

export async function testRisks(task: Task, project: Project, signal: AbortSignal) {
  const patch = await diff(task, project.base, signal);
  const { scripts, paths, commands } = checkTargets(project);
  const readable = (file: string) => agentsMayRead(project, file) && agentsMayRead(project, relative(project.subdir || '.', file)) && !file.endsWith('docs/agent-handoff.md');
  const findings = weakenedTests(patch, scripts);
  const deleted = new Set<string>(), changed = new Set<string>();
  for (const section of patch.split(/^diff --git /m).slice(1)) {
    const names = /^a\/(.+) b\/(.+)$/m.exec(section);
    if (!names) continue;
    const [, old, file] = names;
    const renamed = /^rename from /m.test(section), removed = /^deleted file mode /m.test(section);
    if (removed) deleted.add(old);
    changed.add(old);
    const command = paths.get(old);
    if (command && (removed || renamed)) findings.push(scanFinding(old, 'Check command removed', command + ' — ' + (renamed ? 'rename to ' + file : '--- a/' + old)));
    const line = section.match(/^(?:rename to .+|[+-](?![+-]{2} ).+)/m)?.[0] ?? file;
    if (removed && testFile.test(old) && !fixtureFile.test(old) && !section.includes('\n@@')) findings.push(scanFinding(old, 'Test removed', '--- a/' + old));
    if (readable(file) && (testFile.test(file) || fixtureFile.test(file)) && !findings.some(f => f.file === file || f.file === old)) {
      const kind = fixtureFile.test(file) ? 'Fixture changed' : renamed ? 'Test file moved' : /^new file mode /m.test(section) ? 'Test file added' : 'Tests updated';
      findings.push(scanFinding(file, kind, line));
    }
  }
  const added = findings.filter(f => f.kind === 'Test file added' && /\.[cm]?[jt]sx?$/i.test(f.file));
  if (added.length) {
    const unrun = await unrunTests(task.worktree!, project, commands, added.map(f => f.file), readable);
    for (const f of added) if (unrun.has(f.file)) Object.assign(f, scanFinding(f.file, unrunKind, f.line), { excused: unrunAdvice });
  }
  const removals = findings.filter(f => ['Test removed', 'Test file renamed out of test paths', 'Fewer assertions'].includes(f.kind));
  const removalLines = (text: string) => text.split('\n').filter(line => /\b(?:remove|delete|drop|retire)\b/i.test(line) && !/\b(?:not|never|don['’]t|keep)\b/i.test(line));
  const plan = removalLines(task.plan);
  const planExcuse = 'The approved plan names this removal.';
  const useRequest = !task.plan.trim() || task.plan.startsWith('Quick change: no separate plan.');
  const testRemovalLines = useRequest ? removalLines(task.request) : plan;
  const listedRemovals = useRequest ? [] : listedTestRemovals(task.plan);
  const testRemovalExcuse = useRequest ? 'The request names this removal.' : planExcuse;
  const plannedScripts = new Set<string>();
  for (const f of findings) {
    if (f.script?.after !== undefined || !f.script?.name.includes(':')) continue;
    const { name } = f.script;
    if (plan.some(line => [...line.matchAll(/`([^`]+)`/g)].some(match => match[1] === name &&
        !/\b(?:in|from|of)\s+$/i.test(line.slice(0, match.index))))) {
      plannedScripts.add(`${f.file}\n${name}`);
      f.excused = planExcuse;
    }
  }
  for (const f of findings) {
    if (!f.script?.after || /["'`;|()]/.test(f.script.before + f.script.after)) continue;
    const before = f.script.before.split('&&').map(part => part.trim());
    const after = f.script.after.split('&&').map(part => part.trim());
    if (before.length > after.length && before.every(part => {
      if (part === after[0]) return Boolean(after.shift());
      const name = /^npm[ \t]+run[ \t]+([^\s"'`$\\*?[\]<>~!]+)$/.exec(part)?.[1];
      return name !== undefined && plannedScripts.has(`${f.file}\n${name}`);
    }) && !after.length) f.excused = planExcuse;
  }
  const run = (args: string[]) => git(task.worktree!, args, signal);
  let fork = '', known: Set<string> | undefined;
  const named = (line: string, target: string, prefix = false) => new RegExp('(?<![\\w/.-])' + RegExp.escape(target) + (prefix ? '(?=\\w)' : '(?![\\w/-]|\\.\\w)')).test(line);
  const lostExports = new Map<string, string[]>();
  for (const file of new Set(removals.map(f => f.file))) {
    const remaining = removals.filter(f => f.file === file);
    const wholeFile = deleted.has(file) || remaining.some(f => f.kind === 'Test file renamed out of test paths');
    const planned = (sourceLine: string, name?: string) => testRemovalLines.some(line => {
      if (deleted.has(file) && line.includes('|')) {
        const cells = line.split('|').map(cell => cell.trim());
        const pathCell = (cell: string) => cell === file || cell === '`' + file + '`';
        if ((!cells[0] || pathCell(cells[0])) && cells.some((cell, i) => pathCell(cell) &&
          /^(?:delete|remove)(?:\s*(?:\([^()]*\)|\[[^\[\]]*\]))?$/i.test(cells[i + 1] ?? ''))) return true;
      }
      const action = line.slice(line.search(/\b(?:remove|delete|drop|retire)\b/i));
      // A path following "in" or "from" identifies the case's file, not a request to delete every case in it.
      const location = /\b(?:in|from)\s+[`'"]?([^\s`'"]+\.[\w]+)\b/.exec(action);
      if (location && location[1] !== file) return false;
      const prefix = name && fixedPrefix(sourceLine, name);
      return Boolean(name && (named(action, name) || prefix && named(action, prefix, true))) || wholeFile && !location && named(action, file);
    }) || listedRemovals.some(item => {
      const paths = (item.match(/`[^`]+`|[^\s`,;:()]+/g) ?? [])
        .map(part => part.replace(/^`|`$|\.$/g, '')).filter(part => testFile.test(part));
      if (paths.length && !paths.includes(file)) return false;
      return Boolean(name && named(item, name)) || deleted.has(file) && paths.includes(file) &&
        /\b(?:whole|entire) file\b/i.test(outsideCode(item));
    });
    for (const f of remaining) if (planned(f.line, f.test)) f.excused = testRemovalExcuse;
    const losses = remaining.filter(f => f.kind === 'Fewer assertions');
    if (!readable(file) || (!losses.length && remaining.every(f => f.excused))) continue;
    if (!known) {
      fork = await forkPoint(task.worktree!, 'HEAD', project.base, signal, task.feature);
      known = new Set((await run(['ls-tree', '-r', '-z', '--name-only', fork])).split('\0'));
    }
    if (!known.has(file)) continue;
    const source = await run(['show', '-z', fork + ':' + file]);
    if (losses.length) {
      const oldTests = testTexts(source);
      const sources = new Map<string, Promise<string | undefined>>();
      for (const f of losses) {
        if (!f.test) {
          const cases = [...oldTests].filter(([, body]) => body.split('\n').some(line => line.trim() === f.line));
          if (cases.length === 1) {
            f.test = cases[0][0];
            if (planned(f.line, f.test)) f.excused = testRemovalExcuse;
          }
        }
        const target = f.assertionTarget?.file ?? file;
        if (!readable(target)) continue;
        if (!sources.has(target)) sources.set(target, testSource(task.worktree!, target));
        detailAssertionLoss(f, source, oldTests, await sources.get(target));
      }
    }
    if (remaining.every(f => f.excused)) continue;
    const bindings = new Map<string, boolean>();
    const imports = /(?:^|(?<=;))\s*import\s+([^'";()]+?)\s+from\s*(['"])(\.[^'"]+)\2/gm;
    for (const match of source.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/[^\n]*/gm, '').matchAll(imports)) {
      const [path] = scanModule(file, match[0], known).imports;
      const names = match[1].trim();
      for (const name of names.replace(/\{[^}]*\}/, '').match(/[\w$]+/g) ?? []) bindings.set(name, false);
      const namedImports = names.match(/\{([^}]+)\}/)?.[1];
      if (!namedImports) continue;
      if (path && !lostExports.has(path) && readable(path) && changed.has(path)) {
        const previous = scanModule(path, await run(['show', '-z', fork + ':' + path]), known).exports;
        const current = deleted.has(path) ? [] : await safePath(task.worktree!, path)
          .then(file => readFile(file, 'utf8')).then(text => scanModule(path, text, known!).exports).catch(() => undefined);
        lostExports.set(path, current && !current.includes('*') ? previous.filter(name => name !== 'default' && !current.includes(name)) : []);
      }
      for (const item of namedImports.split(',')) {
        const [name, alias = name] = item.trim().split(/\s+as\s+/);
        bindings.set(alias, lostExports.get(path)?.includes(name) ?? false);
      }
    }
    for (const f of remaining.filter(f => !f.excused)) {
      const body = (f.removed?.join('\n') ?? source).replace(imports, '').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g, '');
      const used = (body.match(/[\w$]+/g) ?? []).filter(name => bindings.has(name));
      if (used.length && used.every(name => bindings.get(name)) && !/\b(?:import|require)\s*\(/.test(source)) f.excused = 'The code it tested was deleted.';
    }
  }
  if (findings.some(blocks)) {
    fork ||= await forkPoint(task.worktree!, 'HEAD', project.base, signal, task.feature);
    await attributeToRevert(task, project.subdir, fork, findings, readable, signal);
  }
  return findings.map(({ removed, removedLines, assertionTarget, script, ...finding }) => {
    if (finding.assertionChange && !readable(finding.file)) delete finding.assertionChange;
    const waived = waivedRisk(finding, task.review_scope?.review?.waived);
    if (finding.assertionChange) finding.description = describeAssertionLoss(finding);
    const version = finding.assertionChange?.fileVersion;
    const prior = version && !waived && !finding.excused && task.test_weakening?.find(f =>
      f.key === finding.key && f.file === finding.file && f.test === finding.test && f.assertionChange?.fileVersion === version && f.coverageRestored);
    if (prior && prior.coverageRestored) finding.coverageRestored = prior.coverageRestored;
    return { ...finding, blocking: blocks(finding) && !waived, ...(waived ? { waived: true } : {}) };
  });
}
