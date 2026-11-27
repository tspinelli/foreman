import { join } from 'node:path';
import { textFile } from '../core/files.ts';
import { mapAreas } from '../core/map-context.ts';
import { scanModule, sourceFile } from './related-tests.ts';

export async function layoutFacts(root: string, paths: string[], signal: AbortSignal) {
  const known = new Set(paths);
  const modules = new Map<string, ReturnType<typeof scanModule>>();
  const importers = new Map<string, Set<string>>();
  const areas = mapAreas(paths);
  const folders = new Map(areas.flatMap(({ folder, files }) => files.map(file => [file, folder] as const)));
  for (const file of paths.filter(sourceFile)) {
    signal.throwIfAborted();
    const module = scanModule(file, await textFile(join(root, file)), known);
    modules.set(file, module);
    for (const target of module.imports) {
      const folder = folders.get(target)!;
      const sources = importers.get(folder) ?? new Set<string>();
      sources.add(file);
      importers.set(folder, sources);
    }
  }
  const sections = areas.map(({ folder, files, entry }) => {
    const exports = files.flatMap(file => (modules.get(file)?.exports ?? []).map(name => name + ' (' + file + ')'));
    const callers = [...(importers.get(folder) ?? [])];
    const facts = [
      `## ${folder} — ${files.length} ${files.length === 1 ? 'file' : 'files'}${entry ? ', entry ' + entry : ', no conventional entry'}`,
      'Files: ' + sample(files),
      'Exports: ' + sample(exports),
      'Imported by: ' + sample(callers),
    ];
    return { folder, facts, surface: files.map(file => [file, modules.get(file)?.exports ?? []]) };
  });
  return { facts: sections.flatMap(section => section.facts), surface: sections.map(section => section.surface), sections };
}

const sample = (items: string[]) => items.length ? items.slice(0, 12).join(', ') + (items.length > 12 ? ` (+${items.length - 12} more)` : '') : 'None found.';
