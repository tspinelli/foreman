import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, join, relative, matchesGlob } from 'node:path';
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

const extensions = ['.ts', '.js', '.mts', '.mjs', '.cts', '.cjs', '.tsx', '.jsx'];
const sourceFile = (file: string) => extensions.some(ext => file.endsWith(ext));
type Imports = { edges: string[]; unresolved: string[] };
type TestMap = { tests: string[]; imports: Record<string, Imports>; alias?: string };
type Selection = { files: string[]; skipped: number; reason?: string; full: boolean; unresolved: string[] };

function importsOf(file: string, source: string, known: Set<string>, map: TestMap): Imports {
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
async function importMap(store: ForemanStore, project: Project, cwd: string, files: string[], signal: AbortSignal) {
  const run = (args: string[]) => git(cwd, args, signal);
  const dirty = new Set((await run(['diff', '--relative', '--name-only', '--no-renames', '-z', 'HEAD', '--', '.'])).split('\0')
    .concat((await run(['ls-files', '--others', '--exclude-standard', '-z', '--', '.'])).split('\0')).filter(Boolean));
  const readable = (file: string) => !file.endsWith('docs/agent-handoff.md') && !looksSecret(file) && agentsMayRead(project, file) && agentsMayRead(project, join(project.subdir, file));
  const hash = createHash('sha256').update(JSON.stringify([project.subdir, project.share_agents, files]));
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
  const known = new Set(files);
  const map: TestMap = { tests: files.filter(testFile), imports: Object.create(null) };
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
    else map.imports[file] = importsOf(file, source, known, map);
  }
  await atomicWrite(cache, JSON.stringify(map));
  return map;
}

export async function selectTests(store: ForemanStore, project: Project, cwd: string, changed: string[], signal: AbortSignal, paths?: string[]): Promise<Selection> {
  cwd = await realpath(cwd);
  paths ??= await inventory(cwd, signal);
  try {
    const map = await importMap(store, project, cwd, paths, signal);
    const always = project.gates?.tests_always ?? [];
    const tests = [...new Set([...map.tests, ...always.filter(file => paths.includes(file))])];
    return selectMapped({ ...map, tests }, changed, always);
  } catch {
    signal.throwIfAborted();
    return { full: true, reason: 'The import map could not be read.', files: paths.filter(testFile), skipped: 0, unresolved: [] };
  }
}
function selectMapped(map: TestMap, changed: string[], always?: string[]): Selection {
  const full = (reason: string, unresolved: string[] = []): Selection => ({ files: map.tests, skipped: 0, full: true, reason, unresolved });
  if (map.alias) return full('Project import aliases prevent a complete match (' + map.alias + ').', [map.alias]);
  const selected = new Set(always);
  for (const path of selected) if (!map.tests.includes(path)) return full('The always-run file ' + path + ' is missing from the test inventory.');
  for (const file of changed) {
    if (map.tests.includes(file)) selected.add(file);
    let reached = 0;
    for (const test of map.tests) {
      const direct = map.imports[test]?.edges ?? [];
      const via = direct.filter(dep => map.imports[dep]?.edges.includes(file));
      if (test !== file && !direct.includes(file) && !via.length) continue;
      const unresolved = [test, ...via, file].flatMap(dep => map.imports[dep]?.unresolved ?? []);
      if (unresolved.length) return full('An import on the test path for ' + file + ' could not be resolved.', unresolved);
      reached++; selected.add(test);
    }
    if (!reached) return full('No test could be linked to ' + file + '.');
    if (!map.tests.includes(file) && reached > map.tests.length / 2) return full(file + ' is used by more than half the tests.');
  }
  if (!selected.size || selected.size === map.tests.length) return full(selected.size ? 'All test files were selected.' : 'No test files could be selected.');
  return { files: [...selected].sort(), skipped: map.tests.length - selected.size, full: false, unresolved: [] };
}

export async function testConcurrency(store: ForemanStore, project: Project) {
  return project.gates?.test_files_at_once ?? (await store.readSettings()).test_files_at_once ?? 4;
}
export interface TestRun {
  command: string; full: boolean; files: string[]; skipped: number; reason?: string;
  // Native related modes consume changed source paths and report their test files after execution.
  native?: boolean; nativeTemplate?: string; folder?: string; inputs?: string[]; node?: { template: string; alone: string[]; concurrency: number; retryFile?: (file: string) => string };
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
  if (serial || node.concurrency === 1) return group(files, 1);
  const parallel = files.filter(file => !node.alone.includes(file)), alone = files.filter(file => node.alone.includes(file));
  if (!parallel.length || !alone.length) return group(files, parallel.length ? node.concurrency : 1);
  return '(' + group(parallel, node.concurrency) + '); first=$?; (' + group(alone, 1) + '); last=$?; test "$first" -eq 0 && test "$last" -eq 0';
}
export async function planTests(store: ForemanStore, project: Project, cwd: string, changed: string[], signal: AbortSignal, landing = false): Promise<TestRun | undefined> {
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
  if (native && !landing) {
    const inputs = [...new Set([...changed, ...(project.gates?.tests_always ?? [])])];
    const applicable = inputs.filter(file => /\.(?:[cm]?[jt]s|[jt]sx|vue|svelte)$/i.test(file) && (!scope || scope.dir === '.' || file.startsWith(scope.dir + '/')));
    if (changed.length && applicable.length === inputs.length) {
      const nativeTemplate = withWorkers(template);
      return { command: expand(nativeTemplate, applicable), native, nativeTemplate, folder: scope?.dir, inputs: applicable, files: tests, skipped: 0, full: false };
    }
  }
  const selection = landing || native ? { full: true, files: tests, skipped: 0, reason: landing ? 'Checking the complete result at landing.' : 'The runner cannot match every changed file.' }
    : await selectTests(store, project, cwd, changed, signal, paths);
  const runFull = selection.full || selection.files.some(file => !tests.includes(file));
  const result = runFull ? { ...selection, full: true, skipped: 0, files: tests, reason: selection.reason || 'A selected test is outside the configured full suite or command folder.', command: native ? withWorkers(full) : full }
    : { ...selection, command: expand(template, selection.files) };
  const nodeTemplate = template.replace(/\s+--test-concurrency(?:=|\s+)\d+\b/g, '');
  if (!/^(?:[\w./-]*\/)?node\s+--test(?:\s+--[\w-]+(?:=[\w./@-]+)?)*\s+\{files\}$/.test(gateScope(nodeTemplate)?.tool ?? nodeTemplate)) return { ...result, native, folder: scope?.dir };

  const list = 'test/fixtures/run-alone.json';
  const tracked = await git(cwd, ['ls-files', '-z', '--', list], signal);
  const defaults = tracked ? JSON.parse(await textFile(await safePath(cwd, list), '[]')) : [];
  if (!fileList(defaults)) throw new Error('The tracked run-alone list must contain project-relative test paths.');
  const learned = (await store.getProject(project.id)).gates?.tests_alone ?? [];
  const node = { template: nodeTemplate, alone: [...new Set([...defaults, ...learned])], concurrency };
  if (!runFull) return { ...result, node, command: nodeCommand(node, result.files) };
  if (simple) {
    const concurrency = node.alone.length && (!patterns.length || patterns.some(pattern => paths.some(file => file.startsWith(join(folder, pattern) + '/')))) ? 1 : node.concurrency;
    const shell = quoteCommand(fileURLToPath(new URL('./test-script-shell.sh', import.meta.url)));
    const alone = node.alone.map(file => relative(folder, file));
    const env = 'FOREMAN_TEST_SCRIPT=' + quoteCommand(script) + ' FOREMAN_TEST_PATTERNS=' + quoteCommand(operands) +
      ' FOREMAN_TEST_CONCURRENCY=' + concurrency + ' FOREMAN_TEST_ALONE=' + quoteCommand('\n' + alone.join('\n') + '\n');
    const run = (only: string) => prefix + env + ' FOREMAN_TEST_FILE=' + quoteCommand(only) + ' ' +
      (npm ? 'npm_config_script_shell=' + shell + ' npm test' : shell + ' -c ' + quoteCommand(script));
    return { ...result, folder, files: suiteFiles ?? tests,
      node: { ...node, concurrency, template: prefix + 'node --test {files}', retryFile: file => run(relative(folder, file)) }, command: run('') };
  }
  if (/^(?:\S*\/)?node --test$/.test(fullTool)) {
    const concurrency = node.alone.length ? 1 : node.concurrency;
    return { ...result, node: { ...node, concurrency }, command: full + ' --test-reporter=tap --test-concurrency=' + concurrency };
  }
  return result;
}
export function baselineCommand(run: TestRun, files: string[], template: string) {
  if (run.full) return run.command;
  return files.length ? run.node ? nodeCommand(run.node, files) : expand(run.nativeTemplate ?? template, files) : undefined;
}
export function testDetails(run: TestRun, output: string) {
  const lines = stripVTControlCharacters(output).split('\n');
  const listed = lines.filter(line => line.startsWith('Foreman test file: ')).map(line => join(run.folder ?? '.', line.slice('Foreman test file: '.length)));
  const ran = run.full && listed.length ? listed : run.native ? run.files.filter(file => lines.some(line =>
    /^\s*(?:PASS|FAIL|[✓✔❯×])\s/.test(line) && line.includes(relative(run.folder ?? '.', file)))) : run.files;
  const skipped = run.full ? 0 : run.native ? run.files.length - ran.length : run.skipped;
  return { tests_ran: ran, tests_skipped: skipped, tests_reason: run.reason,
    detail: run.full ? 'Ran the full suite (0 skipped). ' + run.reason : 'Ran ' + ran.length + ' of ' + (ran.length + skipped) + ' test files (' + skipped + ' skipped).' };
}
export async function cleanTree(cwd: string, signal: AbortSignal) {
  if (await git(cwd, ['status', '--porcelain', '--untracked-files=all'], signal)) return;
  return git(cwd, ['rev-parse', 'HEAD^{tree}'], signal);
}
export async function passedTree(store: ForemanStore, project: Project, tree: string | undefined, record = false) {
  if (!tree) return false;
  const path = await store.path('cache', 'passed-trees', project.id + '.json');
  const key = JSON.stringify([project.subdir, fullSuite(project), tree]);
  return withLock(path, async () => {
    const passed: string[] = JSON.parse(await textFile(path, '[]'));
    if (record) await atomicWrite(path, JSON.stringify([...passed.filter(entry => entry !== key), key].slice(-50)));
    return passed.includes(key);
  });
}
