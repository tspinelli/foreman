import { dirname, join, relative } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { Project, Task } from '../core/types.ts';
import { quoteCommand } from './build-errors.ts';
import { taskCategory } from '../core/task-kinds.ts';
import { fixtureFile, testFile } from './test-weakening.ts';
import { gateScope } from './config.ts';
import { git } from './git.ts';
import { readableTests, readTexts, testTexts } from './test-updates.ts';
import type { TestRun } from './related-tests.ts';

export const compileSkip = 'The changed tests cannot compile or load on the base.';
const noProof = 'The new tests pass without the fix, so they do not prove it. Make a test that reproduces the reported problem first.';
export function bugFix(task: Task) {
  for (const text of [task.owner_notes, task.request, task.plan]) {
    const override = [...(text ?? '').matchAll(/^bug fix:[ \t]*(yes|no)[ \t]*$/gim)].at(-1);
    if (override) return override[1].toLowerCase() === 'yes';
  }
  if (/^Systemic fix:/i.test(task.title) || task.attachments?.some(a => a.name.startsWith('failure-'))) return true;
  const { category } = taskCategory(task);
  if (category === 'research' || category === 'refactor') return false;
  const report = [task.title, task.request].join('\n');
  return /^(?:fix[:(]|bug:|(?:the )?(?:save|login|export|import|upload|download|build|tests?|checks?) (?:fails|failed|does not work)\b|fix (?:a |the )?(?:bug|issue|problem|error|regression)\b)/im.test(report)
    || /^(?:bug|defect|regression|systemic fix)\b|\b(?:is|was) (?:a )?(?:bug|defect|regression)\b/im.test(report)
    || /\b(?:bug fix|fix(?:es|ing)? (?:a |the )?(?:defect|bug|regression|broken|incorrect|wrong)|fixes? (?:an? |the )?.{1,50} (?:bug|defect|regression))\b/i.test(task.plan ?? '')
    || /\b(?:is (?:still )?(?:wrong|broken|incorrect|stuck)|wrong (?:value|result|page|answer)|crashes|hangs|freezes|stops working|no longer works|page jumps?|screen jumps?)\b/i.test(report)
    || /\b(?:clicking|pressing|tapping|opening|saving|the (?:app|page|button|form|worker|check|test))\b[^.\n]{0,70}\b(?:fails|failed|does(?: not|n't|n’t) work|loses|drops|disappears|jumps?|ignores|won't open)\b/i.test(report);
}

const pythonTest = /(?:^|\/)(?:test_[^/]+|[^/]+_test)\.py$/;
export function proofSkip(files: string[]) {
  const code = files.filter(f => !/\.(?:mdx?|markdown|rst|adoc|txt|css|scss|sass|less|styl|png|jpe?g|webp|gif|svg|jsonc?|ya?ml|toml|ini|plist|xcconfig)$|\.config\.[cm]?[jt]s$/i.test(f));
  if (!code.length) return 'Only documentation, styling, pictures or configuration changed.';
  if (code.every(f => testFile.test(f) || pythonTest.test(f) || fixtureFile.test(f))) return 'Only tests or fixtures changed. There is no source change to compare.';
}

export const selectionSkip = 'The runner could not identify the changed cases.';
export const unselectableTests = 'Foreman cannot run individual cases for the changed test files.';
export const unknownRunner = 'Foreman cannot run selected cases with the configured test command.';
export const unreadableManifest = 'Foreman could not read the test package manifest.';
const dynamic = '\u0000';
function cases(source: string, python: boolean) {
  if (python) {
    const blocks = ('\n' + source).split(/(?=^[ \t]*(?:async )?def test_\w+\s*\()/m);
    return new Map(blocks.slice(1).map(body => [body.match(/def (test_\w+)/)![1], body]));
  }
  const result = new Map<string, string>();
  // Keep the table in the case body so edits to its rows count as changes.
  const normalized = source.replace(/\b(test|it)\.each\(([^\n]*?)\)\(\s*(['"`])([^\n]+?)\3/g,
    (_, fn, rows, quote, label) => fn + '(' + quote + label.split(/%|\$/)[0] + quote + ' + ' + rows);
  for (const [name, body] of testTexts(normalized)) {
    const literal = /(?:test|it)\s*\(\s*(['"`])((?:\\.|(?!\1).)*)\1\s*(\+)?/.exec(body);
    if (!literal) { result.set(name, body); continue; }
    const value = literal[2].replace(/\\(['"`\\])/g, '$1');
    const prefix = literal[1] === '`' ? value.split('${')[0] : value;
    if (prefix) result.set(prefix + (literal[3] || prefix !== value ? dynamic : ''), body);
  }
  return result;
}

export type Overlay = { head: string; paths: string[]; names: string[]; blobs: string; wrapper?: boolean };

export function wrapperUnavailable(proof: Overlay | undefined, result: { exit: number; output: string }) {
  if (!proof?.wrapper || !result.exit) return false;
  if (proofFailures(result.output, proof.names).length || passedCases(result.output, proof.names, 'any')) return false;
  return [126, 127].includes(result.exit)
    || /^npm (?:err!|error) missing script:/im.test(result.output)
    || /^(?:\S*\/)?(?:sh|bash|zsh): .*?(?:not found|no such file or directory|permission denied)/im.test(result.output)
    || /^Error(?: \[ERR_MODULE_NOT_FOUND\])?: Cannot find (?:module|package) ['"](?:@playwright\/test|playwright|react-scripts|jest|vitest)['"]/im.test(result.output);
}

function packageFiles(root: string, path: string) {
  const files: string[] = [];
  const file = relative(root, path);
  if (file.startsWith('../')) return files;
  for (let folder = dirname(file); ; folder = dirname(folder)) {
    files.push(join(root, folder, 'package.json'));
    if (folder === '.') break;
  }
  return files;
}

function proofTool(configured: string) {
  const template = configured.includes('{files}') ? configured : configured + ' {files}';
  const scope = gateScope(template);
  const tool = scope?.tool ?? template;
  const node = /^(?:\S*\/)?node\s+--test\b/.test(tool);
  const direct = /^(?:npx )?(?:[\w./-]*\/)?(?:jest|vitest|playwright test|pytest|python3? -m pytest)\b/.test(tool);
  return { template, scope, tool, node, wrapper: !node && !direct };
}

export async function proofRun(task: Task, project: Project, files: string[], base: string, tests: TestRun | undefined, signal: AbortSignal) {
  const root = task.worktree!, dir = project.subdir || '.';
  const candidates = readableTests(project, files.filter(f => !f.startsWith('../')).map(f => join(dir, f)), pythonTest);
  if (!candidates.length) return files.some(f => testFile.test(f) || pythonTest.test(f)) ? selectionSkip : undefined;
  const head = await git(root, ['rev-parse', 'HEAD'], signal);
  const blobs = await git(root, ['ls-tree', '-r', '-z', head, '--', ...candidates.map(f => ':(literal)' + f)], signal);
  const paths = blobs.split('\0').filter(row => /^100(?:644|755) blob /.test(row)).map(row => row.slice(row.indexOf('\t') + 1));
  const scripts = paths.filter(f => !fixtureFile.test(f) && /\.(?:[cm]?[jt]sx?|py)$/.test(f));
  const configured = tests?.node?.template ?? tests?.nativeTemplate ?? project.gates!.tests!;
  const { wrapper, scope } = proofTool(configured);
  // Consult only ancestor manifests on the original revision. Never overlay them with the tests.
  const manifests = new Set(wrapper ? scripts.filter(f => !f.endsWith('.py')).flatMap(f => packageFiles(join(dir, scope?.dir ?? '.'), f)) : []);
  const [before, after] = await Promise.all([readTexts(task, base, [...scripts, ...manifests], signal), readTexts(task, head, scripts, signal)]);
  return selectProof(dir, configured, before, after, { head, blobs, paths });
}

export function selectProof(dir: string, configured: string, before: Map<string, string>, after: Map<string, string>, overlay: Omit<Overlay, 'names'>) {
  const { template, scope, tool, node, wrapper } = proofTool(configured);
  const commands: string[] = [], names: string[] = [], selected: string[] = [];
  const canSelect = !/[;&|]/.test(tool) && /\s\{files\}(?:\s|$)/.test(tool);
  let runnerMismatch = false;
  for (const [path, source] of after) {
    const python = path.endsWith('.py');
    const old = cases(before.get(path) ?? '', python);
    const changed = [...cases(source, python)].filter(([name, body]) => old.get(name) !== body).map(([name]) => name);
    if (!changed.length) continue;
    if (!canSelect) return unknownRunner;
    const file = relative(dir, path);
    const manifest = wrapper && !python && packageFiles(join(dir, scope?.dir ?? '.'), path).find(f => before.has(f));
    const folder = manifest ? relative(dir, dirname(manifest)) || '.' : scope?.dir ?? '.';
    const operand = relative(folder, file);
    if (operand.startsWith('../') || python && !wrapper && !/\bpytest\b/.test(tool)) {
      runnerMismatch = true;
      continue;
    }
    const alternatives = changed.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(dynamic, '.*'));
    const pattern = quoteCommand((node ? '^(?:' : '(?:^| )(?:') + alternatives.join('|') + ')$');
    const arg = quoteCommand(operand.startsWith('-') ? './' + operand : operand);
    let command: string;
    if (node) {
      const runner = configured.includes('{files}') ? template.replace(/ --test-reporter=\S+/g, '') : template.slice(0, -tool.length) + tool.split(' --test')[0] + ' --test {files}';
      command = runner.replace('{files}', () => '--test-reporter=tap --test-name-pattern=' + pattern + ' ' + arg);
    } else {
      let scripts: Record<string, string> = {};
      if (manifest) {
        try { scripts = JSON.parse(before.get(manifest)!).scripts ?? {}; } catch { return unreadableManifest; }
      }
      const browserScript = /^playwright test(?:\s|$)/.test(scripts.test) ? 'test'
        : Object.keys(scripts).find(key => /^test(?::[\w-]+)+$/.test(key) && /^playwright test(?:\s|$)/.test(scripts[key]));
      const playwright = wrapper ? !python && (browserScript === 'test' ||
        /\b(?:from\s*|import\s*|(?:import|require)\s*\(\s*)['"]@playwright\/test['"]/.test(source)) : /\bplaywright\b/.test(tool);
      let runner = python ? 'python3 -m pytest' : playwright ? './node_modules/.bin/playwright test'
        : /node:test/.test(source) ? 'node --test --test-reporter=tap' : /^npm test\b/.test(tool) ? 'npm test --'
        : /from ['"]vitest['"]/.test(source) ? './node_modules/.bin/vitest run' : './node_modules/.bin/jest';
      if (manifest && !runner.startsWith('node ')) {
        if (playwright) {
          if (browserScript) runner = 'npm run ' + browserScript + ' --';
        } else if (scripts.test === 'react-scripts test') runner = 'npm test -- --watchAll=false --runTestsByPath';
        else if (scripts.test === 'jest') runner = 'npm test -- --runTestsByPath';
      }
      const target = wrapper ? runner + ' {files}' : template.replace(/ --passWithNoTests\b/g, '');
      const flags = playwright ? '--reporter=list --grep ' + pattern
        : wrapper && runner.startsWith('node ') ? '--test-name-pattern=' + pattern
        : (/\bvitest\b/.test(target) ? '--reporter=verbose -t ' : '--verbose -t ') + pattern;
      command = target.replace('{files}', () => python ? '-v ' + changed.map(name => arg + '::' + name).join(' ') : flags + ' ' + arg);
      if (wrapper && folder !== '.') command = 'cd ' + quoteCommand(folder.startsWith('-') ? './' + folder : folder) + ' && ' + command;
    }
    commands.push(command);
    selected.push(file);
    names.push(...changed);
  }
  if (!commands.length) {
    if (runnerMismatch) return unknownRunner;
    if (overlay.paths.some(f => !fixtureFile.test(f) && !after.has(f))) return unselectableTests;
    return;
  }
  const command = commands.length === 1 ? commands[0] : 'code=0; ' + commands.map(c => '(' + c + ') || code=1').join('; ') + '; exit "$code"';
  return { command, files: selected, full: false, skipped: 0, node: node ? { template, concurrency: 1, alone: selected } : undefined, proof: { ...overlay, names, wrapper } } satisfies TestRun;
}

export function proofFailures(output: string, names: string[]) {
  const failures = stripVTControlCharacters(output).split(/\r?\n/).map(line => line.trim())
    .filter(line => /^(?:not ok \d+ |[✖✘×✕●] |FAIL(?:ED)?\s|\d+\) .*›)|::\w+.* FAILED\b/.test(line) && !/# (?:SKIP|TODO)/i.test(line))
    .map(line => line.replace(/\s+(?:─+|\([\d.]+\s*m?s\)|FAILED.*)$/, '').replace(/^.*(?:› | > |::)|^not ok \d+ - |^[✖✘×✕●] +/, '').replace(/\[.*\](?: - .*)?$/, ''));
  return [...new Set(failures.filter(line => names.some(name => matches(line, name))))];
}

function matches(line: string, name: string) {
  return name.endsWith(dynamic) ? line.startsWith(name.slice(0, -1)) : line === name;
}

export function passedCases(output: string, names: string[], mode: 'all' | 'any' = 'all') {
  const passed = stripVTControlCharacters(output).split(/\r?\n/).map(line => line.trim())
    .filter(line => /^(?:ok \d+ - |[✓✔√] +)|::\w+.* PASSED\b/.test(line) && !/# (?:SKIP|TODO)/i.test(line))
    .map(line => line.replace(/\s+(?:\([\d.]+\s*m?s\)|PASSED.*)$/, '').replace(/^.*(?:› | > |::)|^ok \d+ - |^[✓✔√] +/, '').replace(/\[.*\]$/, ''));
  return names[mode === 'all' ? 'every' : 'some'](name => passed.some(line => matches(line, name)));
}

export const proofUnavailable = (reason: string) => ({ detail: 'Proof: could not be established - ' + reason, failure: '' });

export function proofOutcome(task: Task, skip?: string, failed?: string[]) {
  const summary = task.worker?.result?.summary ?? '';
  if (skip) {
    const explain = /^Alternative proof:[ \t]*\S.+/im.exec(summary);
    return { detail: failed ? proofUnavailable(skip).detail : 'Proof: skipped. ' + skip, failure: failed && !explain ? skip + ' State how you proved the fix in your summary on a line starting “Alternative proof:”.' : '' };
  }
  if (!failed) {
    const missing = 'Add a new or changed test case that reproduces the reported problem on the base.';
    return { detail: missing, failure: missing };
  }
  if (!failed.length) return { detail: noProof, failure: noProof };
  const n = failed.length;
  return { detail: 'Proof: ' + n + (n === 1 ? ' new or changed test fails on the base and passes' : ' new or changed tests fail on the base and pass') + ' with the change.', failure: '' };
}
