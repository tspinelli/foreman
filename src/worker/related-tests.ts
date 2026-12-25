import { isolationFiles } from '../core/test-isolation.ts';
import { createHash } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, join, relative, matchesGlob } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { atomicWrite, safePath, textFile, withLock } from '../core/files.ts';
import { agentsMayRead, looksSecret } from '../core/secrets.ts';
import { plainNodeTests, testFile } from '../core/repositories.ts';
import { fileList } from '../core/validation.ts';
import type { ForemanStore, Project } from '../core/index.ts';
import { git } from './git.ts';
import { quoteCommand } from './build-errors.ts';
import { fullSuite, gateScope } from './config.ts';
import { readMachine, reduceTestConcurrency } from './machine.ts';
import { learnedRuleInEffect, runAloneRule } from './learned-rules.ts';
import { enterSerialTestPhase, type BuildOptions, type BuildRelease } from './build-queue.ts';

const serialMarker = '# Foreman serial test group';
function serialCommand(command: string) {
  return "(printf '%s\\n' " + quoteCommand(serialMarker) + '; ' + command + ')';
}

const documentFile = (file: string) => /\.(?:md|mdx|rst|adoc)$/i.test(file);
const extensions = ['.ts', '.js', '.mts', '.mjs', '.cts', '.cjs', '.tsx', '.jsx'];
export const sourceFile = (file: string) => extensions.some(ext => file.endsWith(ext));
type Imports = { folders?: string[]; edges: string[]; modules?: string[]; unresolved: string[] };
type TestMap = { tests: string[]; imports: Record<string, Imports>; alias?: string; words?: Record<string, string[]>; sizes?: Record<string, number> };
type Selection = { files: string[]; skipped: number; reason?: string; scripts?: string[]; full: boolean; unresolved: string[] };

function importsOf(file: string, source: string, known: Set<string>, map: Pick<TestMap, 'alias'>): Imports {
  const edges = new Set<string>(), unresolved: string[] = [];
  // Skip comments and quoted text, including import examples inside test fixtures.
  const tokens = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b(?:import|require)\s*\(\s*(?:(['"])([^'"\n]+)\1\s*(?=[,)])|())|\b(?:import\s*(?:type\s+)?|export\s+(?:type\s+)?)(?:(?:[\w$]+(?:\s*,\s*)?)?\s*(?:\{[^{};]*\}|\*\s*(?:as\s+[\w$]+)?)?\s*from\s*)?(['"])([^'"\n]+)\4/g;
  for (const match of source.matchAll(tokens)) {
    if (match[3] === '') { unresolved.push('dynamic module name'); continue; }
    const spec = match[2] ?? match[5];
    if (!spec) continue;
    if (/^(?:@\/|~\/|#)/.test(spec)) { map.alias ??= spec; unresolved.push(spec); continue; }
    if (!spec.startsWith('.')) { if (spec.startsWith('/')) unresolved.push(spec); continue; }
    const path = join(dirname(file), spec), ts = path.replace(/\.(m?j|cj)s(x?)$/, (_, prefix, jsx) => '.' + prefix.replace('j', 't') + 's' + jsx);
    const target = [path, ts, ...extensions.map(ext => path + ext), ...extensions.map(ext => join(path, 'index' + ext))].find(p => known.has(p));
    if (target) edges.add(target); else unresolved.push(spec);
  }
  return { edges: [...edges], unresolved };
}

async function inventory(cwd: string, signal: AbortSignal) {
  const paths = await git(cwd, ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', '.'], signal);
  const deleted = new Set((await git(cwd, ['ls-files', '--deleted', '-z', '--', '.'], signal)).split('\0'));
  return [...new Set(paths.split('\0').filter(file => file && !deleted.has(file)))].sort();
}
async function importMap(store: ForemanStore, project: Project, cwd: string, files: string[], changed: string[], signal: AbortSignal) {
  const run = (args: string[]) => git(cwd, args, signal);
  const dirty = new Set((await run(['diff', '--relative', '--name-only', '--no-renames', '-z', 'HEAD', '--', '.'])).split('\0')
    .concat((await run(['ls-files', '--others', '--exclude-standard', '-z', '--', '.'])).split('\0')).filter(Boolean));
  const readable = (file: string) => !file.endsWith('docs/agent-handoff.md') && !looksSecret(file) && agentsMayRead(project, file) && agentsMayRead(project, join(project.subdir, file));
  const known = new Set(files);
  const missing = changed.filter(file => !known.has(file)).sort();
  const hash = createHash('sha256').update(JSON.stringify([6, project.subdir, project.share_agents, files, missing]));
  for (const file of dirty) {
    hash.update('\0' + file + '\0');
    if (readable(file) && files.includes(file)) {
      const path = await safePath(cwd, file).catch(() => undefined);
      if (path && (await lstat(path)).isFile()) hash.update(await readFile(path));
    }
  }
  const key = await run(['rev-parse', 'HEAD']) + '-' + hash.digest('hex');
  const cache = await store.path('cache', 'test-map', project.id, key + '.json');
  const cached = await textFile(cache, '');
  if (cached) {
    try { return JSON.parse(cached) as TestMap; } catch { /* Rebuild an incomplete cache. */ }
  }
  for (const file of missing) known.add(file);
  const map: TestMap = { tests: files.filter(testFile), imports: Object.create(null), words: Object.create(null), sizes: Object.create(null) };
  for (const file of files) {
    const config = /(?:^|\/)(?:ts|js)config[^/]*\.json$/.test(file);
    if (!config && !sourceFile(file)) continue;
    signal.throwIfAborted();
    const path = join(cwd, file);
    if (!readable(file) || await realpath(path).catch(() => '') !== path) {
      map.imports[file] = { edges: [], unresolved: ['unavailable source'] }; continue;
    }
    const source = await readFile(path, 'utf8');
    if (config) { if (/"(?:paths|baseUrl|extends)"\s*:/.test(source)) map.alias ??= file; }
    else {
      const imports = map.imports[file] = importsOf(file, source, known, map);
      if (!testFile(file)) continue;
      imports.folders = Array.from(source.matchAll(/^\/\/ @related-folder (.+\/)$/gm), match => match[1]);
      imports.modules = [...imports.edges];
      map.sizes![file] = source.length;
      map.words![file] = [...new Set(source.match(/[\w$]+/g))];
      for (const match of source.matchAll(/\b(?:readFile(?:Sync)?|createReadStream|URL|join|resolve)\(\s*(?:new URL\(\s*)?['"]([^'"\n]+)['"]/g)) {
        const literal = match[1];
        const path = join(dirname(file), literal);
        const target = known.has(path) ? path : literal;
        if (known.has(target) && target.includes('/') && !imports.edges.includes(target)) imports.edges.push(target);
      }
      // Tests can pass a path through a table or variable before reading it.
      const edges = new Set(imports.edges);
      for (const [, literal] of source.matchAll(/['"]((?:[\w.@-]+\/)+[\w.@-]+)['"]/g)) {
        const local = join(dirname(file), literal);
        const target = /^(?:\.\.?)\//.test(literal) || !known.has(literal) ? local : literal;
        if (known.has(target)) edges.add(target);
      }
      imports.edges = [...edges];
    }
  }
  await atomicWrite(cache, JSON.stringify(map));
  return map;
}

export async function selectTests(store: ForemanStore, project: Project, cwd: string, changed: string[], signal: AbortSignal, paths?: string[], base = 'HEAD', suite?: string[], alone: string[] = []): Promise<Selection> {
  cwd = await realpath(cwd);
  paths ??= await inventory(cwd, signal);
  if (changed.every(documentFile)) return { files: [], skipped: (suite ?? paths.filter(testFile)).length, full: false, reason: 'Only documentation changed.', unresolved: [] };
  const always = [...(project.gates?.tests_always ?? [])];
  const pageSmoke = 'test/ui-smoke.test.ts';
  if (paths.includes(pageSmoke) && changed.some(file => file.startsWith('src/ui/'))) always.push(pageSmoke);
  try {
    const map = await importMap(store, project, cwd, paths, changed, signal);
    const tests = [...new Set([...map.tests, ...always.filter(file => paths.includes(file))])];
    return await selectMapped({ ...map, tests: suite ?? tests }, changed, always, cwd, base, signal, alone);
  } catch {
    signal.throwIfAborted();
    const tests = suite ?? paths.filter(testFile);
    const files = smokeFiles(tests, always, {}, alone);
    return { full: false, reason: 'The import map could not be read. Running smoke tests.', files, skipped: tests.length - files.length, unresolved: [] };
  }
}

function smokeFiles(tests: string[], always: string[], sizes: Record<string, number>, alone: string[]) {
  const configured = always.filter(file => tests.includes(file));
  if (configured.length) return configured;
  const parallel = tests.filter(file => !alone.includes(file));
  const candidates = parallel.length ? parallel : tests;
  const named = candidates.filter(file => /(?:^|[./_-])smoke(?:[./_-]|$)/i.test(file));
  return (named.length ? named : [...candidates].sort((a, b) => (sizes[a] ?? Infinity) - (sizes[b] ?? Infinity))).slice(0, 2);
}

function reverseImports(map: TestMap, modulesOnly: boolean) {
  const dependents = new Map<string, string[]>();
  for (const [source, { edges, modules }] of Object.entries(map.imports)) {
    for (const dependency of modulesOnly ? modules ?? edges : edges) {
      const parents = dependents.get(dependency);
      if (parents) parents.push(source);
      else dependents.set(dependency, [source]);
    }
  }
  return dependents;
}

function localRename(hunks: string[]) {
  const edits = hunks.map(hunk => {
    const lines = hunk.split('\n').slice(1);
    return [lines.filter(line => line.startsWith('-')), lines.filter(line => line.startsWith('+'))]
      .map(side => side.map(line => line.slice(1)));
  });
  for (const [before, after] of edits) {
    for (const [index, line] of before.entries()) {
      const declaration = /^(\s+(?:const|let|var)\s+)([\w$]+)/.exec(line);
      const renamed = /^(\s+(?:const|let|var)\s+)([\w$]+)/.exec(after[index] ?? '');
      if (!declaration || !renamed || declaration[2] === renamed[2]) continue;
      if (edits.every(([oldLines, newLines]) => oldLines.length === newLines.length &&
        oldLines.every((old, i) => {
          for (const match of old.matchAll(/[\w$]+/g)) {
            if (match[0] !== declaration[2]) continue;
            const left = old.slice(0, match.index).trimEnd();
            const right = old.slice(match.index + match[0].length).trimStart();
            if (/[.'"]$/.test(left) || /^:/.test(right) || /[{,]$/.test(left) && /^[},]/.test(right)) return false;
          }
          return old.replace(/[\w$]+/g, word => word === declaration[2] ? renamed[2] : word) === newLines[i];
        }))) return true;
    }
  }
  return false;
}

function listedExports(source: string, reexports = false) {
  const listed = new Map<string, string[]>();
  for (const [, entries, from] of source.matchAll(/^export\s+(?:type\s+)?\{([^}]*)\}(\s*from\b)?/gm)) {
    if (from && !reexports) continue;
    for (const entry of entries.split(',')) {
      const match = /^\s*(?:type\s+)?([\w$]+)(?:\s+as\s+([\w$]+))?\s*$/.exec(entry);
      if (!match) continue;
      const [, local, alias = local] = match;
      const names = listed.get(local) ?? [];
      names.push(alias);
      listed.set(local, names);
    }
  }
  return listed;
}

export function scanModule(file: string, source: string, known: Set<string>) {
  const code = source.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/[^\n]*/gm, '');
  const names = new Set([...listedExports(code, true).values()].flat());
  for (const [, name] of code.matchAll(/^\s*export\s+(?:(?:declare|abstract|async)\s+)*(?:function\s*\*?|class|interface|type|const\s+enum|const|let|var|enum|namespace)\s+([\w$]+)/gm)) names.add(name);
  if (/^\s*export\s+default\b/m.test(code)) names.add('default');
  for (const [, name] of code.matchAll(/^\s*export\s*\*\s*(?:as\s+([\w$]+)\s+)?from\b/gm)) names.add(name ?? '*');
  return { exports: [...names].sort(), imports: importsOf(file, source, known, {}).edges };
}

function changedExports(source: string, hunks: string[], side: '+' | '-') {
  const listed = listedExports(source);
  const changed = new Set<number>();
  for (const hunk of hunks) {
    const [header, ...lines] = hunk.split('\n');
    const range = /^-(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(header);
    if (!range) continue;
    let line = Number(range[side === '-' ? 1 : 2]);
    for (const edit of lines) if (edit.startsWith(side)) changed.add(line++);
  }
  const names = new Set<string>();
  let exported: RegExpExecArray | null = null;
  let memberIndent = Infinity, member: string | undefined;
  for (const [index, line] of source.split('\n').entries()) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const indent = line.length - line.trimStart().length;
    if (!indent && !/^[})\]]/.test(trimmed) && !/^(?:\/\/|\/\*|\*)/.test(trimmed)) {
      const declaration = /^(export\s+(?:default\s+)?)?(?:(?:declare|abstract|async)\s+)*(function|class|interface|type|const|let|var|enum)\s+([\w$]+)/.exec(line);
      exported = declaration && (declaration[1] || listed.has(declaration[3])) ? declaration : null;
      memberIndent = Infinity;
      member = undefined;
    }
    if (!exported) continue;
    if (exported[2] === 'class' && indent && indent <= memberIndent && /^[\w$#]/.test(trimmed)) {
      memberIndent = indent;
      const method = /^(?:(?:public|protected|private|static|async|override|abstract|get|set|readonly)\s+)*(#?[\w$]+)\s*(?:\(|<)/.exec(trimmed);
      member = method && !/\bprivate\b/.test(method[0]) && !method[1].startsWith('#')
        ? method[1] === 'constructor' ? exported[3] : method[1] : '';
    }
    const name = indent ? member ?? exported[3] : exported[3];
    if (name && changed.delete(index + 1)) {
      if (name !== exported[3] || exported[1]) names.add(name);
      if (name === exported[3]) for (const alias of listed.get(name) ?? []) names.add(alias);
    }
    if (!indent && /^[})\]]/.test(trimmed)) exported = null;
  }
  return { names, unmatched: changed.size > 0 };
}

async function selectMapped(map: TestMap, changed: string[], always: string[], cwd: string, base: string, signal: AbortSignal, alone: string[]): Promise<Selection> {
  const selected = new Set<string>(), scripts = new Set<string>(), reasons = new Set<string>(), unresolved = new Set<string>();
  const files = changed.filter(file => !documentFile(file));
  for (const test of map.tests) {
    if (map.imports[test]?.folders?.some(folder => files.some(file => file.startsWith(folder)))) selected.add(test);
  }
  const smoke = () => smokeFiles(map.tests, always, map.sizes ?? {}, alone).forEach(test => selected.add(test));
  const dependents = reverseImports(map, false), moduleDependents = reverseImports(map, true);
  const matchedNames = new Set<string>();
  const paired = files.filter(file => map.tests.includes(file));
  const additions = paired.length ? new Set((await git(cwd, ['--literal-pathspecs', 'diff', '--name-only',
    '--diff-filter=A', '--no-renames', '--relative', '-z', base, '--', ...files], signal)).split('\0')
    .concat((await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z', '--', '.'], signal)).split('\0'))) : new Set<string>();
  if (map.alias) reasons.add('Project import aliases may hide links (' + map.alias + ').');
  for (const file of files) {
    if (map.tests.includes(file)) { always.filter(test => map.tests.includes(test)).forEach(test => selected.add(test)); selected.add(file); continue; }
    if (sourceFile(file) && additions.has(file)) {
      const stem = basename(file).replace(/\.[^.]+$/, '');
      const ownTests = paired.filter(test => additions.has(test) &&
        (moduleDependents.get(file)?.includes(test) || basename(test).replace(/(?:\.(?:test|spec))?\.[^.]+$/, '') === stem));
      if (ownTests.length) {
        ownTests.forEach(test => selected.add(test));
        smoke();
        reasons.add('Running the new tests for ' + file + ' and smoke tests.');
        continue;
      }
    }
    const reachable = new Set([file]);
    for (const dependency of reachable) {
      for (const parent of dependents.get(dependency) ?? []) reachable.add(parent);
    }
    const linked = map.tests.filter(test => reachable.has(test));
    const onTestPath = new Set(linked);
    for (const source of onTestPath) {
      for (const spec of map.imports[source]?.unresolved ?? []) unresolved.add(spec);
      for (const dependency of map.imports[source]?.edges ?? []) {
        if (reachable.has(dependency)) onTestPath.add(dependency);
      }
    }
    if (!linked.length) {
      if (sourceFile(file) && /(?:^|\/)scripts?\//.test(file) && /\.(?:[cm]?[jt]s)$/.test(file)) {
        if (map.imports[file] && !map.imports[file].unresolved.includes('unavailable source')) {
          scripts.add(file);
          reasons.add('No linked tests for ' + file + '. Checking its syntax.');
        } else reasons.add('No linked tests for ' + file + '. The script is unavailable.');
      } else { smoke(); reasons.add('No test could be linked to ' + file + '. Running smoke tests.'); }
      continue;
    }
    if (linked.length > map.tests.length / 2 && sourceFile(file) && map.imports[file] && !map.imports[file].unresolved.includes('unavailable source')) {
      const patch = await git(cwd, ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--relative', '-U0', base, '--', file], signal);
      const hunks = patch.split(/^@@ /m).slice(1);
      if (/\.[cm]?ts$/.test(file) && hunks.length && hunks.every(hunk => {
        const [context, ...lines] = hunk.trimEnd().split('\n');
        return /@@\s+(?:export\s+)?(?:interface|type)\s+\w+/.test(context) &&
          lines.length && lines.every(line => /^[+-]\s+[\w$]+\?\s*:/.test(line));
      })) {
        scripts.add(file);
        reasons.add('Only optional type fields changed in ' + file + '. Checking its syntax.');
        continue;
      }
      const names = new Set<string>();
      let unmatched = false;
      if (!localRename(hunks)) {
        const source = await readFile(await safePath(cwd, file), 'utf8');
        const after = changedExports(source, hunks, '+');
        for (const name of after.names) names.add(name);
        unmatched = after.unmatched;
        if (hunks.some(hunk => hunk.split('\n').slice(1).some(line => line.startsWith('-')))) {
          const before = await git(cwd, ['show', base + ':./' + file], signal);
          const removed = changedExports(before, hunks, '-');
          for (const name of removed.names) names.add(name);
          unmatched ||= removed.unmatched;
        }
      }
      const direct = map.tests.filter(test => moduleDependents.get(file)?.includes(test));
      const imported = new Set([file]);
      for (const dependency of imported) {
        for (const parent of moduleDependents.get(dependency) ?? []) imported.add(parent);
      }
      for (const name of names) {
        const uses = map.tests.filter(test => map.words?.[test]?.includes(name));
        const common = uses.length > map.tests.length / 3;
        const matches = common ? direct : uses.filter(test => imported.has(test));
        matches.forEach(test => selected.add(test));
        if (matches.length) matchedNames.add(name);
        if (common) reasons.add(name + ' is used by more than a third of tests. Running direct importers of ' + file + ' and smoke tests.');
      }
      smoke();
      if (names.size) reasons.add('Matched changed names in ' + file + ' (' + [...names].join(', ') + ') and included smoke tests.');
      if (unmatched) {
        direct.forEach(test => selected.add(test));
        reasons.add('Some changed lines in ' + file + ' are outside exported names. Running direct importers and smoke tests.');
      } else if (!names.size) reasons.add('No changed exported names in ' + file + '. Running smoke tests.');
    } else linked.forEach(test => selected.add(test));
    always.filter(test => map.tests.includes(test)).forEach(test => selected.add(test));
  }
  if (selected.size > map.tests.length / 2 && matchedNames.size)
    reasons.add('Selection exceeds half the suite. Changed names contributing tests: ' + [...matchedNames].join(', ') + '.');
  if (unresolved.size) reasons.add('Unresolved imports on linked test paths: ' + [...unresolved].join(', ') + '.');
  return { files: [...selected].sort(), scripts: [...scripts], skipped: map.tests.length - selected.size, full: false,
    reason: [...reasons].join(' ') || 'Selected tests linked to changed files.', unresolved: [...unresolved] };
}

export async function testConcurrency(store: ForemanStore, project: Project) {
  const [settings, machine] = await Promise.all([store.readSettings(), readMachine()]);
  const configured = project.gates?.test_files_at_once ?? settings.test_files_at_once;
  const limit = configured ?? Math.max(1, Math.min(16, machine.cores - 2));
  return reduceTestConcurrency(machine) ? Math.max(1, Math.floor(limit / 2)) : limit;
}
export interface TestRun {
  proof?: import('./fix-proof.ts').Overlay;
  baseProofMs?: number;
  proofPassedWithChange?: string[];
  command: string; full: boolean; files: string[]; skipped: number; reason?: string;
  refreshIsolation?: () => Promise<TestRun | undefined>;
  native?: boolean; runnerSelected?: boolean; nativeTemplate?: string; folder?: string; node?: { template: string; alone: string[]; concurrency: number; retryFile?: (file: string) => string };
}
export function testSlot(run: TestRun | undefined, command: string, project: Project): BuildOptions['tests'] {
  if (!run?.node || !run.files.length || project.checks_one_at_a_time) return;
  const { alone, concurrency } = run.node;
  // Baselines and reruns can select a subset. Reserve the configured concurrency and retain the original isolation scope.
  const cores = run.full || command !== run.command ? concurrency : Math.max(1, Math.min(concurrency, run.files.filter(file => !alone.includes(file)).length));
  return { cores, budget: availableParallelism() - 1, scope: project.repo, isolated: run.files.some(file => alone.includes(file)) };
}
export function serialTestOutput(slot: BuildRelease, output: (chunk: string) => void, enabled: boolean) {
  let tail = '', pending: Promise<void> | undefined;
  return {
    write(chunk: string) {
      output(chunk);
      if (!enabled || pending) return;
      const text = tail + chunk;
      if (text.includes('\n' + serialMarker + '\n') || text.startsWith(serialMarker + '\n')) {
        // If the queue cannot record the phase change, the check keeps its original slot.
        pending = enterSerialTestPhase(slot).catch(() => {});
      } else tail = text.slice(-serialMarker.length - 2);
    },
    settled: () => pending,
  };
}
export function parallelFiles(run?: TestRun) {
  if (!run?.node || run.node.concurrency <= 1) return [];
  const alone = new Set(run.node.alone);
  const batch = run.files.filter(file => !alone.has(file));
  return batch.length > 1 ? batch : [];
}
function expand(template: string, files: string[]) {
  const scope = gateScope(template);
  const args = files.map(file => scope ? relative(scope.dir, file) : file).map(file => quoteCommand(file.startsWith('-') ? './' + file : file));
  return template.replaceAll('{files}', () => args.join(' '));
}
export function nodeCommand(node: NonNullable<TestRun['node']>, files: string[], serial = false) {
  const group = (batch: string[], n: number) => expand(node.template.replace(/--test\b/, '--test ' + (node.template.includes('--test-reporter') ? '' : '--test-reporter=tap ') + '--test-concurrency=' + n), batch);
  if (serial || node.concurrency === 1) return serialCommand(group(files, 1));
  const parallel = files.filter(file => !node.alone.includes(file)), alone = files.filter(file => node.alone.includes(file));
  if (!parallel.length) return serialCommand(group(files, 1));
  if (!alone.length) return group(files, node.concurrency);
  return '(' + group(parallel, node.concurrency) + '); first=$?; ' + serialCommand(group(alone, 1)) + '; last=$?; test "$first" -eq 0 && test "$last" -eq 0';
}
async function testsThatRunAlone(project: Project, cwd: string, tests: string[], signal: AbortSignal, learned: boolean) {
  const list = 'test/fixtures/run-alone.json';
  const tracked = await git(cwd, ['ls-files', '-z', '--', list], signal);
  const defaults = tracked ? JSON.parse(await textFile(await safePath(cwd, list), '[]')) : [];
  if (!fileList(defaults)) throw new Error('The tracked run-alone list must contain project-relative test paths.');
  return [...new Set([...defaults, ...isolationFiles(project, learned)])].filter(file => tests.includes(file));
}
export async function planTests(store: ForemanStore, project: Project, cwd: string, changed: string[], signal: AbortSignal, landing = false, base = 'HEAD'): Promise<TestRun | undefined> {
  const full = fullSuite(project);
  if (!full) return;
  const template = project.gates!.tests!.trim();
  const scope = gateScope(template);
  if (!landing) {
    const untracked = await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z', '--', '.'], signal);
    changed = [...new Set([...changed, ...untracked.split('\0').filter(Boolean)])];
  }
  const paths = await inventory(cwd, signal);
  const fullScope = gateScope(full + ' {files}');
  const fullTool = fullScope ? fullScope.tool.slice(0, -' {files}'.length) : full;
  const prefix = fullScope ? full.slice(0, full.length - fullTool.length) : '';
  const folder = fullScope?.dir ?? '.';
  const npm = fullTool === 'npm test';
  let script = fullTool;
  if (npm) {
    try { script = JSON.parse(await readFile(await safePath(cwd, folder, 'package.json'), 'utf8')).scripts?.test ?? ''; }
    catch { script = ''; } // Let npm produce its usual manifest error when the full suite runs.
  }
  const simple = typeof script === 'string' ? script.match(plainNodeTests) : null;
  const operands = simple?.[1].trim() ?? '';
  const patterns = operands.split(' ').filter(Boolean);
  const suiteFiles = patterns.length ? paths.filter(file => patterns.some(pattern => matchesGlob(file, join(folder, pattern)))) : undefined;
  const tests = (suiteFiles ?? paths.filter(file => testFile(file) || project.gates?.tests_always?.includes(file)))
    .filter(file => !scope || scope.dir === '.' || file.startsWith(scope.dir + '/'));
  const native = /--findRelatedTests\b|\bvitest\s+related\b/.test(template);
  const concurrency = await testConcurrency(store, project);
  const withWorkers = (command: string) => {
    const scoped = gateScope(command + ' {files}');
    const tool = scoped ? scoped.tool.slice(0, -' {files}'.length) : command;
    if (tool === 'npm test' && /^(?:npx )?(?:jest|vitest (?:run|--run))(?: --config [\w./-]+)?$/.test(script))
      return command + ' -- --maxWorkers=' + concurrency;
    if (!/^(?:npx )?(?:jest|vitest)(?: |$)/.test(tool) || /(?:^|[ ;])(?:--runInBand|-i|--maxWorkers|-w|--no-file-parallelism)\b/.test(tool)
      || /[;&|]/.test(tool)) return command;
    const prefixLength = command.length - tool.length;
    return command.slice(0, prefixLength) + tool.replace(/^((?:npx )?(?:jest|vitest(?: (?:run|related))?))\b/, '$1 --maxWorkers=' + concurrency);
  };
  const explicitTemplate = native
    ? withWorkers(template.replace(/--findRelatedTests\b/, '--runTestsByPath').replace(/\bvitest\s+related\b/, 'vitest run').replace(/\brun\s+--run\b/, 'run'))
    : template;
  const forceFull = landing && project.gates?.tests_full_at_landing;
  const inputs = changed.filter(file => !documentFile(file));
  if (native && !forceFull && inputs.length) {
    const applicable = [...new Set([...inputs, ...(project.gates?.tests_always ?? [])])];
    if (applicable.every(file => !scope || scope.dir === '.' || file.startsWith(scope.dir + '/'))) {
      return { command: expand(withWorkers(template), applicable), native, runnerSelected: true,
        nativeTemplate: explicitTemplate, folder: scope?.dir, files: tests, skipped: 0, full: false,
        reason: 'The runner selected tests from changed files using its own import resolution.' };
    }
  }
  const nodeTemplate = template.replace(/\s+--test-concurrency(?:=|\s+)\d+\b/g, '');
  const policy = await store.getProject(project.id);
  const learned = await learnedRuleInEffect(store, runAloneRule);
  const isolation = isolationFiles(policy, learned).join('\n');
  const refreshIsolation = async () => {
    const latest = await store.getProject(project.id);
    if (isolationFiles(latest, await learnedRuleInEffect(store, runAloneRule)).join('\n') !== isolation)
      return planTests(store, project, cwd, changed, signal, landing, base);
  };
  const node = /^(?:[\w./-]*\/)?node\s+--test(?:\s+--[\w-]+(?:=[\w./@-]+)?)*\s+\{files\}$/.test(gateScope(nodeTemplate)?.tool ?? nodeTemplate) ? {
    template: nodeTemplate, alone: await testsThatRunAlone(policy, cwd, tests, signal, learned), concurrency,
  } : undefined;
  const selection = forceFull || native && inputs.length
    ? { full: true, files: tests, skipped: 0, reason: forceFull ? 'Full-suite checks are enabled at landing.' : 'Changed paths are outside the related-test command folder.' }
    : await selectTests(store, project, cwd, changed, signal, paths, base, tests, node?.alone);
  const scripts = 'scripts' in selection ? (selection.scripts as string[] ?? []) : [];
  const syntax = scripts.map(file => 'node --check ' + quoteCommand('./' + file)).join(' && ');
  if (!selection.full && !selection.files.length) return { ...selection, command: syntax };
  const runFull = selection.full || selection.files.some(file => !tests.includes(file));
  const result = runFull ? { ...selection, full: true, skipped: 0, files: tests, reason: selection.reason || 'A selected test is outside the configured full suite or command folder.', command: native ? withWorkers(full) : full }
    : { ...selection, command: [syntax, expand(explicitTemplate, selection.files)].filter(Boolean).join(' && ') };
  if (!node) return { ...result, native, nativeTemplate: explicitTemplate, folder: scope?.dir };
  if (!runFull) return { ...result, node, refreshIsolation, command: [syntax, nodeCommand(node, result.files)].filter(Boolean).join(' && ') };
  if (simple) {
    const concurrency = node.alone.length && (!patterns.length || patterns.some(pattern => paths.some(file => file.startsWith(join(folder, pattern) + '/')))) ? 1 : node.concurrency;
    const shell = quoteCommand(fileURLToPath(new URL('./test-script-shell.sh', import.meta.url)));
    const alone = node.alone.map(file => relative(folder, file));
    const env = 'FOREMAN_TEST_SCRIPT=' + quoteCommand(script) + ' FOREMAN_TEST_PATTERNS=' + quoteCommand(operands) +
      ' FOREMAN_TEST_CONCURRENCY=' + concurrency + ' FOREMAN_TEST_ALONE=' + quoteCommand('\n' + alone.join('\n') + '\n');
    const run = (only: string) => prefix + env + ' FOREMAN_TEST_FILE=' + quoteCommand(only) + ' ' +
      (npm ? 'npm_config_script_shell=' + shell + ' npm test' : shell + ' -c ' + quoteCommand(script));
    return { ...result, folder, refreshIsolation, files: suiteFiles ?? tests,
      node: { ...node, concurrency, template: prefix + 'node --test {files}', retryFile: file => run(relative(folder, file)) }, command: run('') };
  }
  if (/^(?:\S*\/)?node --test$/.test(fullTool)) {
    const concurrency = node.alone.length ? 1 : node.concurrency;
    return { ...result, refreshIsolation, node: { ...node, concurrency }, command: concurrency === 1 ? serialCommand(full + ' --test-reporter=tap --test-concurrency=1') : full + ' --test-reporter=tap --test-concurrency=' + concurrency };
  }
  return result;
}
export function nodeFailures(run: TestRun, output: string, cwd: string) {
  return [...stripVTControlCharacters(output).matchAll(/^ *not ok \d+ - ([^\n]*)\n([\s\S]*?)(?=^ *[.]{3}\s*$|^ *(?:#|(?:not )?ok \d+)|$(?![\s\S]))/gm)]
    .map(([, name, block]) => {
      const location = /^ *location: ['"]?(.+?):\d+:\d+['"]?\s*$/m.exec(block)?.[1];
      const path = location?.startsWith('file:///') ? fileURLToPath(location) : (location ?? name).replace(/^\.\//, '');
      const file = run.files.find(file => path === file || path === join(cwd, file) || path === relative(run.folder ?? '.', file));
      const error = /^ *error: +([^\n]+)(?:\n +([^\n]+))?/m.exec(block);
      const reason = error ? (/^[|>][-+]? *$/.test(error[1]) ? error[2] : error[1])
        : /^ *(?:failureType|code): +([^\n]+)/m.exec(block)?.[1];
      return { file, test: name.slice(0, 500), failure: (reason ?? 'The Node test runner reported a failure.').slice(0, 1000) };
    });
}

export function failedTestFiles(run: TestRun | undefined, output: string, cwd: string) {
  if (!run) return [];
  if (run.native) {
    const lines = stripVTControlCharacters(output).split('\n');
    return run.files.filter(file => lines.some(line => {
      const heading = /^\s*(?:FAIL|[❯×✖])\s+(.+)$/.exec(line)?.[1];
      const path = relative(run.folder ?? '.', file);
      return heading === path || heading?.startsWith(path + ' ');
    }));
  }
  if (!run.node) return [];
  const failures = nodeFailures(run, output, cwd);
  return failures.every(entry => entry.file) ? [...new Set(failures.map(entry => entry.file!))] : [];
}
export function baselineCommand(run: TestRun, files: string[], template: string) {
  if (run.node?.retryFile && files.length) return 'code=0; ' + files.map(file => '(' + run.node!.retryFile!(file) + ') || code=1').join('; ') + '; exit "$code"';
  if (run.full && !run.node && !run.nativeTemplate) return;
  return files.length ? run.node ? nodeCommand(run.node, files) : expand(run.nativeTemplate ?? template, files) : undefined;
}
export function testDetails(run: TestRun, output: string) {
  const clean = stripVTControlCharacters(output);
  const lines = clean.split('\n');
  const listed = lines.filter(line => line.startsWith('Foreman test file: ')).map(line => join(run.folder ?? '.', line.slice('Foreman test file: '.length)));
  const ran = run.full && listed.length ? listed : run.runnerSelected ? run.files.filter(file => lines.some(line =>
    /^\s*(?:PASS|FAIL|[✓✔❯×])\s/.test(line) && line.includes(relative(run.folder ?? '.', file)))) : run.files;
  const skipped = run.runnerSelected ? run.files.length - ran.length : run.skipped;
  const serialDurations = ('\n' + clean).split('\n' + serialMarker + '\n').slice(1)
    .flatMap(group => {
      const ms = /^# duration_ms (\d+(?:\.\d+)?)$/m.exec(group)?.[1];
      return ms === undefined ? [] : [Number(ms)];
    });
  const serialTime = serialDurations.length ? ' Serial tests took ' + (serialDurations.reduce((sum, ms) => sum + ms, 0) / 1000).toFixed(1) + ' s.' : '';
  return { tests_ran: ran, tests_skipped: skipped, tests_reason: run.reason,
    detail: 'Ran ' + ran.length + ' of ' + (ran.length + skipped) + ' test files.' + serialTime + ' ' + (run.reason ?? 'The runner selected tests related to the changed files.') };
}
export async function cleanTree(cwd: string, signal: AbortSignal) {
  if (await git(cwd, ['status', '--porcelain', '--untracked-files=all'], signal)) return;
  return git(cwd, ['rev-parse', 'HEAD^{tree}'], signal);
}
export async function passedTree(store: ForemanStore, project: Project, tree: string | undefined, record = false, task?: string) {
  if (!tree) return false;
  const path = await store.path('cache', 'passed-trees', project.id + '.json');
  const key = JSON.stringify([project.subdir, project.gates?.tests, fullSuite(project), project.gates?.tests_always, task, tree]);
  return withLock(path, async () => {
    const passed: string[] = JSON.parse(await textFile(path, '[]'));
    if (record) await atomicWrite(path, JSON.stringify([...passed.filter(entry => entry !== key), key].slice(-50)));
    return passed.includes(key);
  });
}
