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

const documentFile = (file: string) => /\.(?:md|mdx|rst|adoc)$/i.test(file);
const extensions = ['.ts', '.js', '.mts', '.mjs', '.cts', '.cjs', '.tsx', '.jsx'];
const sourceFile = (file: string) => extensions.some(ext => file.endsWith(ext));
type Imports = { edges: string[]; unresolved: string[] };
type TestMap = { tests: string[]; imports: Record<string, Imports>; alias?: string; words?: Record<string, string[]>; sizes?: Record<string, number> };
type Selection = { files: string[]; skipped: number; reason?: string; scripts?: string[]; full: boolean; unresolved: string[] };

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
async function importMap(store: ForemanStore, project: Project, cwd: string, files: string[], changed: string[], signal: AbortSignal) {
  const run = (args: string[]) => git(cwd, args, signal);
  const dirty = new Set((await run(['diff', '--relative', '--name-only', '--no-renames', '-z', 'HEAD', '--', '.'])).split('\0')
    .concat((await run(['ls-files', '--others', '--exclude-standard', '-z', '--', '.'])).split('\0')).filter(Boolean));
  const readable = (file: string) => !file.endsWith('docs/agent-handoff.md') && !looksSecret(file) && agentsMayRead(project, file) && agentsMayRead(project, join(project.subdir, file));
  const known = new Set(files);
  const missing = changed.filter(file => !known.has(file)).sort();
  const hash = createHash('sha256').update(JSON.stringify([4, project.subdir, project.share_agents, files, missing]));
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

export async function selectTests(store: ForemanStore, project: Project, cwd: string, changed: string[], signal: AbortSignal, paths?: string[], base = 'HEAD', suite?: string[]): Promise<Selection> {
  cwd = await realpath(cwd);
  paths ??= await inventory(cwd, signal);
  if (changed.every(documentFile)) return { files: [], skipped: (suite ?? paths.filter(testFile)).length, full: false, reason: 'Only documentation changed.', unresolved: [] };
  try {
    const map = await importMap(store, project, cwd, paths, changed, signal);
    const always = project.gates?.tests_always ?? [];
    const tests = [...new Set([...map.tests, ...always.filter(file => paths.includes(file))])];
    return await selectMapped({ ...map, tests: suite ?? tests }, changed, always, cwd, base, signal);
  } catch {
    signal.throwIfAborted();
    const tests = suite ?? paths.filter(testFile);
    const files = smokeFiles(tests, project.gates?.tests_always ?? []);
    return { full: false, reason: 'The import map could not be read. Running smoke tests.', files, skipped: tests.length - files.length, unresolved: [] };
  }
}

function smokeFiles(tests: string[], always: string[], sizes: Record<string, number> = {}) {
  const configured = always.filter(file => tests.includes(file));
  if (configured.length) return configured;
  const named = tests.filter(file => /(?:^|[./_-])smoke(?:[./_-]|$)/i.test(file));
  return (named.length ? named : [...tests].sort((a, b) => (sizes[a] ?? Infinity) - (sizes[b] ?? Infinity))).slice(0, 2);
}

async function selectMapped(map: TestMap, changed: string[], always: string[], cwd: string, base: string, signal: AbortSignal): Promise<Selection> {
  const selected = new Set<string>(), scripts = new Set<string>(), reasons = new Set<string>(), unresolved = new Set<string>();
  const files = changed.filter(file => !documentFile(file));
  const smoke = () => smokeFiles(map.tests, always, map.sizes).forEach(test => selected.add(test));
  const dependents = new Map<string, string[]>();
  for (const [source, { edges }] of Object.entries(map.imports)) {
    for (const dependency of edges) {
      const parents = dependents.get(dependency);
      if (parents) parents.push(source);
      else dependents.set(dependency, [source]);
    }
  }
  if (map.alias) reasons.add('Project import aliases may hide links (' + map.alias + ').');
  for (const file of files) {
    if (map.tests.includes(file)) { always.filter(test => map.tests.includes(test)).forEach(test => selected.add(test)); selected.add(file); continue; }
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
      const patch = await git(cwd, ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--relative', '-U0', base, '--', file], signal);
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
      const lines = (await readFile(await safePath(cwd, file), 'utf8')).split('\n');
      const declaration = /\b(?:function|class|interface|type|const|let|enum)\s+([\w$]+)/;
      const method = /^\s+(?!(?:if|for|while|switch|catch|with)\b)(?:(?:public|private|protected|static|async|override|get|set)\s+)*(#?[\w$]+)\s*\([^)]*\)\s*(?::[^{}]+)?\s*\{$/;
      for (const hunk of hunks) {
        const [header, ...edits] = hunk.split('\n');
        const at = Number(/\+(\d+)/.exec(header)?.[1]);
        const indentation = lines[at - 1]?.match(/^\s*/)?.[0].length ?? 0;
        for (const line of [header, ...edits.filter(line => /^[+-]/.test(line))]) {
          const match = declaration.exec(line) ?? method.exec(line.slice(1));
          if (match) names.add(match[1]);
        }
        for (let i = at - 1; i >= 0; i--) {
          const line = lines[i];
          if (!line.trim() || (line.match(/^\s*/)?.[0].length ?? 0) > indentation) continue;
          const match = method.exec(line) ?? (!/^\s/.test(line) ? declaration.exec(line) : null);
          if (match) { names.add(match[1]); break; }
          if (!/^\s/.test(line)) break;
        }
      }
      map.tests.filter(test => map.words?.[test]?.some(word => names.has(word))).forEach(test => selected.add(test));
      smoke();
      reasons.add('Matched changed names in ' + file + ' and included smoke tests.');
    } else linked.forEach(test => selected.add(test));
    always.filter(test => map.tests.includes(test)).forEach(test => selected.add(test));
  }
  if (unresolved.size) reasons.add('Unresolved imports on linked test paths: ' + [...unresolved].join(', ') + '.');
  return { files: [...selected].sort(), scripts: [...scripts], skipped: map.tests.length - selected.size, full: false,
    reason: [...reasons].join(' ') || 'Selected tests linked to changed files.', unresolved: [...unresolved] };
}

export async function testConcurrency(store: ForemanStore, project: Project) {
  return project.gates?.test_files_at_once ?? (await store.readSettings()).test_files_at_once ?? 4;
}
export interface TestRun {
  command: string; full: boolean; files: string[]; skipped: number; reason?: string;
  native?: boolean; runnerSelected?: boolean; nativeTemplate?: string; folder?: string; node?: { template: string; alone: string[]; concurrency: number; retryFile?: (file: string) => string };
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
  const selection = forceFull || native && inputs.length
    ? { full: true, files: tests, skipped: 0, reason: forceFull ? 'Full-suite checks are enabled at landing.' : 'Changed paths are outside the related-test command folder.' }
    : await selectTests(store, project, cwd, changed, signal, paths, base, tests);
  const scripts = 'scripts' in selection ? (selection.scripts as string[] ?? []) : [];
  const syntax = scripts.map(file => 'node --check ' + quoteCommand('./' + file)).join(' && ');
  if (!selection.full && !selection.files.length) return { ...selection, command: syntax };
  const runFull = selection.full || selection.files.some(file => !tests.includes(file));
  const result = runFull ? { ...selection, full: true, skipped: 0, files: tests, reason: selection.reason || 'A selected test is outside the configured full suite or command folder.', command: native ? withWorkers(full) : full }
    : { ...selection, command: [syntax, expand(explicitTemplate, selection.files)].filter(Boolean).join(' && ') };
  const nodeTemplate = template.replace(/\s+--test-concurrency(?:=|\s+)\d+\b/g, '');
  if (!/^(?:[\w./-]*\/)?node\s+--test(?:\s+--[\w-]+(?:=[\w./@-]+)?)*\s+\{files\}$/.test(gateScope(nodeTemplate)?.tool ?? nodeTemplate)) return { ...result, native, nativeTemplate: explicitTemplate, folder: scope?.dir };

  const list = 'test/fixtures/run-alone.json';
  const tracked = await git(cwd, ['ls-files', '-z', '--', list], signal);
  const defaults = tracked ? JSON.parse(await textFile(await safePath(cwd, list), '[]')) : [];
  if (!fileList(defaults)) throw new Error('The tracked run-alone list must contain project-relative test paths.');
  const learned = (await store.getProject(project.id)).gates?.tests_alone ?? [];
  const node = { template: nodeTemplate, alone: [...new Set([...defaults, ...learned])], concurrency };
  if (!runFull) return { ...result, node, command: [syntax, nodeCommand(node, result.files)].filter(Boolean).join(' && ') };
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
  const failures = stripVTControlCharacters(output).split(/^\s*not ok \d+[^\n]*\n/gm).slice(1);
  const files = failures.map(block => {
    const location = /^\s*location: ['"]?(.+?):\d+:\d+['"]?\s*$/m.exec(block.split('...\n')[0])?.[1];
    const path = location?.startsWith('file:///') ? fileURLToPath(location) : location;
    return run.files.find(file => path === file || path === join(cwd, file));
  });
  return files.every(Boolean) ? [...new Set(files as string[])] : [];
}
export function baselineCommand(run: TestRun, files: string[], template: string) {
  if (run.node?.retryFile && files.length) return 'code=0; ' + files.map(file => '(' + run.node!.retryFile!(file) + ') || code=1').join('; ') + '; exit "$code"';
  if (run.full && !run.node && !run.nativeTemplate) return;
  return files.length ? run.node ? nodeCommand(run.node, files) : expand(run.nativeTemplate ?? template, files) : undefined;
}
export function testDetails(run: TestRun, output: string) {
  const lines = stripVTControlCharacters(output).split('\n');
  const listed = lines.filter(line => line.startsWith('Foreman test file: ')).map(line => join(run.folder ?? '.', line.slice('Foreman test file: '.length)));
  const ran = run.full && listed.length ? listed : run.runnerSelected ? run.files.filter(file => lines.some(line =>
    /^\s*(?:PASS|FAIL|[✓✔❯×])\s/.test(line) && line.includes(relative(run.folder ?? '.', file)))) : run.files;
  const skipped = run.runnerSelected ? run.files.length - ran.length : run.skipped;
  return { tests_ran: ran, tests_skipped: skipped, tests_reason: run.reason,
    detail: 'Ran ' + ran.length + ' of ' + (ran.length + skipped) + ' test files. ' + (run.reason ?? 'The runner selected tests related to the changed files.') };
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
