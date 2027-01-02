import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative, resolve } from 'node:path';

const [, , folder, input] = process.argv;
const root = realpathSync(folder);
const { targets, files } = JSON.parse(input) as { targets: string[]; files: string[] };
const findings: Record<string, string[]> = Object.fromEntries(targets.map(file => [file, []]));
const sources = new Map(files.map(file => {
  const path = join(root, file);
  if (realpathSync(path) !== path) throw new Error('Source path changed');
  return [file, readFileSync(path, 'utf8')];
}));
const localTsc = fileURLToPath(new URL('../node_modules/.bin/tsc', import.meta.url));
let compiler = 'tsc';
try { realpathSync(localTsc); compiler = localTsc; } catch {}
const check = spawnSync(compiler, ['--noEmit', '--noUnusedLocals', '--noUnusedParameters',
  '--allowJs', '--checkJs', '--pretty', 'false'], { cwd: root, encoding: 'utf8', timeout: 25000, maxBuffer: 16 * 1024 * 1024 });
const diagnostics = check.stdout ?? '';
if (check.error || check.signal || check.status !== 0 && !/^[^(\n]+\(\d+,\d+\): error TS/m.test(diagnostics)) {
  throw new Error('TypeScript could not scan the project');
}
for (const match of diagnostics.matchAll(/^([^\n]+)\((\d+),\d+\): error TS(?:6133|6192|6196|6198|6199): (.+)$/gm)) {
  findings[relative(root, resolve(root, match[1]))]?.push(`Line ${match[2]}: ${match[3]}`);
}

const imports = new Map<string, Set<string>>();
for (const [file, source] of sources) {
  if (!/\.[jt]s$/.test(file)) continue;
  const record = (specifier: string, names: string[]) => {
    if (!specifier.startsWith('.')) return;
    const path = relative(root, resolve(root, dirname(file), specifier));
    const candidates = [path, path.replace(/\.js$/, '.ts'), path + '.ts', path + '.js', path + '/index.ts', path + '/index.js'];
    const target = candidates.find(candidate => sources.has(candidate));
    if (!target) return;
    const used = imports.get(target) ?? new Set<string>();
    for (const name of names) used.add(name);
    imports.set(target, used);
  };
  for (const [, clause, specifier] of source.matchAll(/\b(?:import|export)\s+((?:type\s+)?(?:[\w$]+\s*,\s*)?(?:\{[^{}]*\}|\*[^;\n]*?|[\w$]+))\s+from\s+['"]([^'"]+)['"]/g)) {
    const bindings = clause.replace(/^type\s+/, '').trim();
    const named = /\{([^}]*)\}/.exec(bindings);
    const names = bindings.includes('*') ? ['*'] : named
      ? named[1].split(',').map(name => /^\s*(?:type\s+)?([\w$]+)/.exec(name)?.[1] ?? '').filter(Boolean)
      : [];
    if (/^[\w$]/.test(bindings)) names.push('default');
    record(specifier, names);
  }
  for (const [, loader, specifier, name] of source.matchAll(/\b(import|require)\(\s*['"]([^'"]+)['"]\s*\)(?:\.([\w$]+))?/g)) {
    record(specifier, [loader === 'require' && name || '*']);
  }
}

for (const file of targets) {
  const source = sources.get(file)!;
  if (!/\.[jt]s$/.test(file) || imports.get(file)?.has('*')) continue;
  const names = new Set<string>();
  for (const [, name] of source.matchAll(/^\s*export\s+(?:(?:declare|async|abstract)\s+)*(?:function\*?|class|type|interface|enum|const|let|var)\s+([\w$]+)/gm)) names.add(name);
  if (/^\s*export\s+default\b/m.test(source)) names.add('default');
  for (const [, list] of source.matchAll(/^\s*export\s+(?:type\s+)?\{([^{}]*)\}/gm)) {
    for (const entry of list.split(',')) {
      const name = /^\s*(?:type\s+)?([\w$]+)(?:\s+as\s+([\w$]+))?/.exec(entry);
      if (name) names.add(name[2] ?? name[1]);
    }
  }
  for (const name of names) if (!imports.get(file)?.has(name)) findings[file].push(`No import found for export ${name}.`);
}

type Block = { file: string; lines: { value: string; line: number }[]; start: number };
const windows = new Map<string, Block[]>();
for (const file of files.filter(file => file.startsWith('src/') || targets.includes(file))) {
  const lines = sources.get(file)!.split(/\r?\n/)
    .map((value, index) => ({ value: value.trim(), line: index + 1 })).filter(row => row.value);
  for (let start = 0; start + 8 <= lines.length; start++) {
    const key = lines.slice(start, start + 8).map(row => row.value).join('\n');
    const prior = windows.get(key) ?? [];
    for (const other of prior) {
      if (!findings[file] && !findings[other.file]) continue;
      const same = file === other.file;
      const limit = same ? start - other.start : Infinity;
      if (limit < 8 || start && other.start && lines[start - 1].value === other.lines[other.start - 1].value) continue;
      let length = 8;
      while (length < limit && lines[start + length] && lines[start + length].value === other.lines[other.start + length]?.value) length++;
      const add = (here: string, line: number, there: string, match: number) =>
        findings[here]?.push(`Line ${line}: ${length} duplicate lines with ${there} at line ${match}.`);
      add(file, lines[start].line, other.file, other.lines[other.start].line);
      if (!same) add(other.file, other.lines[other.start].line, file, lines[start].line);
    }
    prior.push({ file, lines, start });
    windows.set(key, prior);
  }
}
process.stdout.write(JSON.stringify(findings));
