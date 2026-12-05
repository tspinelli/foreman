import { readFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, matchesGlob, relative, resolve } from 'node:path';
import { safePath } from '../core/files.ts';
import type { Project, Task } from '../core/types.ts';

export const unrunKind = 'Test file not run by any check';
export const unrunAdvice = "No configured check or test script runs this file. It only ran if someone ran it by hand. Add it to a check script or to the test runner's file list.";

const quoted = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g;
const unquote = (word: string) => word.slice(1, -1).replace(/\\([\\'"])/g, '$1');
const inside = (folder: string, file: string) => {
  const path = relative(folder, file);
  return path !== '..' && !path.startsWith('../') && !isAbsolute(path);
};

// An absent property uses the runner defaults. A computed value is unknown.
function configList(config: string, key: string): string[] | null | undefined {
  const field = new RegExp("(?:^|[^\\w$])(?:['\"])?" + key + "(?:['\"])?\\s*:\\s*").exec(config);
  if (!field) return new RegExp('(?:[,{])\\s*' + key + '\\s*[,}]').test(config) ? null : undefined;
  const value = config.slice(field.index + field[0].length);
  const list = /^\[((?:\s|,|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')*)\]\s*(?:as const\s*)?(?=[,}]|$)/.exec(value);
  return list ? (list[1].match(quoted) ?? []).map(unquote) : null;
}

function inSuite(runner: string, config: string, root: string) {
  const jest = runner === 'jest';
  const include = configList(config, jest ? 'testMatch' : 'include');
  const exclude = configList(config, jest ? 'testPathIgnorePatterns' : 'exclude');
  const roots = jest ? configList(config, 'roots') : undefined;
  const computed = include === null || jest && /\btestRegex['"]?\s*:/.test(config);
  const patternPath = (pattern: string) => resolve(root, pattern.replace(/^<rootDir>\//, ''));
  return (file: string) => {
    if (roots && !roots.some(dir => inside(patternPath(dir), file))) return false;
    if (exclude?.some(pattern => {
      if (!jest) return matchesGlob(file, patternPath(pattern));
      try { return new RegExp(pattern.replaceAll('<rootDir>', () => RegExp.escape(root))).test(file); }
      catch { return false; }
    })) return false;
    if (computed) return true;
    if (include) return include.some(pattern => matchesGlob(file, patternPath(pattern)));
    return jest
      ? /(?:^|\/)__tests__\/.*\.[jt]sx?$|\.(?:test|spec)\.[jt]sx?$/.test(relative(root, file))
      : matchesGlob(file, join(root, '**/*.{test,spec}.?(c|m)[jt]s?(x)'));
  };
}

export async function unrunTests(worktree: string, project: Project, commands: string[], files: string[], readable: (file: string) => boolean) {
  const unrun = new Set(files);
  const read = async (file: string) => {
    if (!readable(file)) return;
    return safePath(worktree, file).then(path => readFile(path, 'utf8')).catch(() => undefined);
  };
  const manifests = new Map<string, { scripts?: Record<string, string>; jest?: object }>();
  const manifest = async (dir: string) => {
    if (!manifests.has(dir)) {
      const source = await read(join(dir, 'package.json'));
      try { manifests.set(dir, JSON.parse(source ?? '{}') ?? {}); }
      catch { manifests.set(dir, {}); }
    }
    return manifests.get(dir)!;
  };
  const seen = new Set<string>();
  const check = async (command: string, dir: string, functionArgs?: string[]) => {
    const key = JSON.stringify([dir, command, functionArgs]);
    if (seen.has(key)) return;
    seen.add(key);
    const functions = new Map<string, string>();
    const parts = /[ \t]*(?:function[ \t]+([a-zA-Z_]\w*)(?:[ \t]*\(\))?|([a-zA-Z_]\w*)[ \t]*\(\))\s*\{((?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^"'])*?)[;\n]\s*\}|(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^"';&|\n])+/g;
    for (const [part, named, declared, body] of command.matchAll(parts)) {
      if (body !== undefined) { functions.set(named ?? declared, body); continue; }
      const [tool, ...args] = (part.match(/(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s'"])+/g) ?? [])
        .flatMap(word => functionArgs && /^(?:\$[@*]|"\$[@*]")$/.test(word) ? functionArgs : [word.replace(quoted, unquote)]);
      const functionBody = functionArgs ? undefined : functions.get(tool);
      if (functionBody !== undefined) { await check(functionBody, dir, args); continue; }
      if (tool === 'cd' && args[0]) { dir = join(dir, args[0]); continue; }
      const runner = tool === 'npx' || tool === 'npm' && args[0] === 'exec';
      if (/^(?:npm|pnpm|yarn|bun)$/.test(tool) && !runner) {
        const name = args[0] === 'run' ? args[1] : args[0];
        const script = name && (await manifest(dir)).scripts?.[name];
        if (typeof script === 'string') await check(script, dir);
        continue;
      }
      if (runner && tool === 'npm') args.shift();
      while (runner && args[0]?.startsWith('-')) {
        if (['-p', '--package'].includes(args.shift()!)) args.shift();
      }
      const name = basename((runner ? args.shift() : tool) ?? '');
      if (!/^(?:node|jest|vitest|mocha)$/.test(name)) continue;
      if (name === 'vitest' && /^(?:run|watch|dev|related)$/.test(args[0])) args.shift();
      let directNode = name === 'node';
      let config: string | undefined;
      const targets: string[] = [];
      for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg === '--test') directNode = false;
        else if (arg === '--config' || arg === '-c') config = args[++i];
        else if (arg.startsWith('--config=') || arg.startsWith('-c=')) config = arg.slice(arg.indexOf('=') + 1);
        else if (/^(?:--(?:maxWorkers|testNamePattern|test-name-pattern|test-concurrency|timeout|grep|reporter|test-reporter|require|import)|-[wtrg])$/.test(arg)) i++;
        else if (!arg.startsWith('-')) {
          if (arg !== '{files}') targets.push(resolve(worktree, dir, arg));
          if (directNode) break;
        }
      }
      const root = resolve(worktree, dir);
      let covered: (file: string) => boolean;
      if (directNode) {
        covered = file => file === targets[0];
      } else if (targets.length) {
        covered = file => targets.some(target => file === target || matchesGlob(file, target)
          || (name === 'node' || name === 'mocha') && inside(target, file));
      } else if (name === 'jest' || name === 'vitest') {
        let configFile = config && relative(worktree, resolve(root, config));
        let source = configFile ? await read(configFile) : undefined;
        if (!configFile) {
          for (const ext of ['js', 'ts', 'mjs', 'mts', 'cjs', 'cts', 'json']) {
            const file = join(dir, name + '.config.' + ext);
            source = await read(file);
            if (source !== undefined) { configFile = file; break; }
          }
        }
        if (configFile && source === undefined) continue;
        source ??= name === 'jest' ? JSON.stringify((await manifest(dir)).jest ?? {}) : '';
        const configRoot = name === 'jest' && configFile ? resolve(worktree, dirname(configFile)) : root;
        const uncommented = source.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
          token => token.startsWith('/') ? '' : token);
        const matches = inSuite(name, uncommented, configRoot);
        covered = file => inside(configRoot, file) && matches(file);
      } else continue;
      for (const file of unrun) if (covered(resolve(worktree, file))) unrun.delete(file);
    }
  };
  for (const file of [...project.gates?.tests_always ?? [], ...project.gates?.tests_alone ?? []]) unrun.delete(join(project.subdir, file));
  for (const command of commands) {
    if (!unrun.size) break;
    await check(command, project.subdir);
  }
  return unrun;
}

export function unrunNote(task: Pick<Task, 'test_weakening'>) {
  const files = task.test_weakening?.filter(finding => finding.kind === unrunKind).map(finding => finding.file);
  return files?.length ? '\n\nNot run by any check:\n\n' + files.map(file => '- `' + file + '`').join('\n') + '\n\n' + unrunAdvice : '';
}
