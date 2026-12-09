import { basename } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { parse, stringify } from 'yaml';

const dependencyMaps = new Set(['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']);
const pnpmEntryMaps = new Set(['importers', 'packages', 'snapshots', 'dependencies', 'devDependencies', 'optionalDependencies', 'specifiers']);
export const isLandingLock = (path: string) => ['package-lock.json', 'Podfile.lock', 'yarn.lock', 'pnpm-lock.yaml'].includes(basename(path));
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('Expected a mapping');
  return value;
}

function orderedKeys(ours: Record<string, unknown>, theirs: Record<string, unknown>) {
  const keys = Object.keys(theirs);
  let previous: string | undefined;
  for (const key of Object.keys(ours)) {
    if (!Object.hasOwn(theirs, key)) keys.splice(previous === undefined ? 0 : keys.indexOf(previous) + 1, 0, key);
    previous = key;
  }
  return keys;
}

export function mergePackageJson(base: string | undefined, ours: string, theirs: string): { text: string } | { conflict: string } {
  function merge(b: Record<string, unknown>, o: Record<string, unknown>, t: Record<string, unknown>, prefix = '') {
    const result: Record<string, unknown> = Object.create(null);
    for (const key of orderedKeys(o, t)) {
      const [before, task, incoming] = [b, o, t].map(side => Object.hasOwn(side, key) ? side[key] : undefined);
      if (same(task, incoming) || same(task, before)) result[key] = incoming;
      else if (same(incoming, before)) result[key] = task;
      else if (!prefix && dependencyMaps.has(key) && [before, task, incoming].every(value => value === undefined || isRecord(value))) {
        result[key] = merge(record(before ?? {}), record(task ?? {}), record(incoming ?? {}), key + '.');
      } else {
        const field = isRecord(task) && isRecord(incoming) && Object.keys(task).find(name => Object.hasOwn(incoming, name) &&
          !same(task[name], incoming[name]) && !same(task[name], isRecord(before) ? before[name] : undefined) &&
          !same(incoming[name], isRecord(before) ? before[name] : undefined));
        throw new Error(prefix + key + (field ? '.' + field : ''));
      }
      // Order dependency keys even when only the task changed the map.
      if (!prefix && dependencyMaps.has(key) && isRecord(result[key]) && isRecord(incoming)) {
        const map = result[key];
        result[key] = Object.fromEntries(orderedKeys(map, incoming).filter(name => Object.hasOwn(map, name)).map(name => [name, map[name]]));
      }
    }
    return result;
  }

  let sides: Record<string, unknown>[];
  try { sides = [base ?? '{}', ours, theirs].map(text => record(JSON.parse(text))); }
  catch { return { conflict: 'invalid JSON' }; }
  try {
    const indent = /\n([ \t]+)"/.exec(theirs)?.[1];
    const text = JSON.stringify(merge(sides[0], sides[1], sides[2]), null, indent);
    return { text: (theirs.includes('\r\n') ? text.replaceAll('\n', '\r\n') : text) + (theirs.match(/(?:\r?\n)+$/)?.[0] ?? '') };
  } catch (error) { return { conflict: (error as Error).message }; }
}

function seedEntries(before: Map<string, unknown>, task: Map<string, unknown>, incoming: Map<string, unknown>, skip?: string) {
  for (const key of new Set([...before.keys(), ...task.keys()])) {
    if (key === skip || same(task.get(key), before.get(key)) || !same(incoming.get(key), before.get(key))) continue;
    if (task.has(key)) incoming.set(key, task.get(key));
    else incoming.delete(key);
  }
  return incoming;
}

export function seedPackageLock(base: string | undefined, ours: string | undefined, theirs: string | undefined) {
  if (base === undefined || ours === undefined || theirs === undefined) return;
  try {
    const locks = [base, ours, theirs].map(text => record(JSON.parse(text)));
    const [before, task, incoming] = locks.map(lock => new Map(Object.entries(record(lock.packages))));
    return JSON.stringify({ ...locks[2], packages: Object.fromEntries(seedEntries(before, task, incoming, '')) }, null, 2) + '\n';
  } catch { return; }
}

function yarnBlocks(text: string | undefined) {
  const blocks = new Map<string, string>();
  let header: string | undefined, lines: string[] = [];
  for (const line of (text ?? '').split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('#')) continue;
    if (/^[ \t]/.test(line)) lines.push(line);
    else {
      if (header !== undefined) blocks.set(header, lines.join('\n'));
      if (blocks.has(line)) throw new Error(`Duplicate entry ${line}`);
      header = line;
      lines = [];
    }
  }
  if (header !== undefined) blocks.set(header, lines.join('\n'));
  return blocks;
}

export function seedYarnOrPnpmLock(path: string, base: string | undefined, ours: string | undefined, theirs: string | undefined) {
  if (ours === undefined || theirs === undefined) return;
  try {
    if (basename(path) === 'yarn.lock') {
      const [before, task, incoming] = [base, ours, theirs].map(yarnBlocks);
      const berry = incoming.has('__metadata:');
      if (task.has('__metadata:') !== berry || (base !== undefined && before.has('__metadata:') !== berry)) return;
      const header = /^(?:#[^\n]*\n|\r?\n)*/.exec(theirs)?.[0] ?? '';
      const blocks = [...seedEntries(before, task, incoming)].map(([key, value]) => value ? `${key}\n${value}` : key);
      return blocks.length ? header + blocks.join('\n\n') + '\n' : header;
    }
    const [before, task, incoming] = [base, ours, theirs].map(text => text === undefined ? {} : record(parse(text, { maxAliasCount: 50 })));
    if (!same(task.lockfileVersion, incoming.lockfileVersion) || (base !== undefined && !same(before.lockfileVersion, incoming.lockfileVersion))) return;
    const fields = (value: unknown) => new Map(Object.entries(record(value ?? {})));
    const result = seedEntries(fields(before), fields(task), fields(incoming));
    for (const section of pnpmEntryMaps) {
      const [baseSection, taskSection, incomingSection] = [before[section], task[section], incoming[section]];
      // When both sides changed the section, preserve independent changes to its entries.
      if (same(taskSection, baseSection) || same(incomingSection, baseSection) || same(taskSection, incomingSection)) continue;
      result.set(section, Object.fromEntries(seedEntries(fields(baseSection), fields(taskSection), fields(incomingSection))));
    }
    return stringify(Object.fromEntries(result));
  } catch { return; }
}

export function lockEntries(path: string, text: string | undefined) {
  const entries = new Map<string, unknown>();
  if (text === undefined) return entries;
  const add = (name: string, value: unknown) => {
    if (entries.has(name)) throw new Error(`Duplicate entry ${name}`);
    entries.set(name, value);
  };
  const fields = (prefix: string, values: unknown) => {
    for (const [name, value] of Object.entries(record(values))) add(prefix + name, value);
  };
  const workspace = (key: string, value: unknown) => {
    const metadata = { ...record(value) };
    for (const [field, dependencies] of Object.entries(metadata)) {
      if (dependencyMaps.has(field) || field === 'dependenciesMeta' || field === 'peerDependenciesMeta') {
        fields(`${key}.${field}.`, dependencies);
        delete metadata[field];
      }
    }
    add(key, metadata);
  };
  const name = basename(path);
  if (name === 'package-lock.json') {
    for (const [section, value] of Object.entries(record(JSON.parse(text)))) {
      if (section === 'packages') {
        for (const [location, entry] of Object.entries(record(value))) {
          const name = `packages[${JSON.stringify(location)}]`;
          if (location) add(name, entry);
          else for (const [field, data] of Object.entries(record(entry))) {
            if (dependencyMaps.has(field) || field === 'peerDependenciesMeta') fields(`${name}.${field}.`, data);
            else add(`${name}.${field}`, data);
          }
        }
      } else if (section === 'dependencies') fields('dependencies.', value);
      else add(section, value);
    }
  } else if (name === 'pnpm-lock.yaml') {
    for (const [section, value] of Object.entries(record(parse(text, { maxAliasCount: 50 })))) {
      if (section === 'importers') {
        for (const [path, importer] of Object.entries(record(value))) workspace(`importers[${JSON.stringify(path)}]`, importer);
      } else if (pnpmEntryMaps.has(section)) fields(section + '.', value);
      else add(section, value);
    }
  } else if (name === 'yarn.lock') {
    const blocks = yarnBlocks(text);
    for (const [header, body] of blocks) {
      if (blocks.has('__metadata:') && header.includes('@workspace:')) workspace(header, parse(body, { maxAliasCount: 50 }));
      else add(header, body);
    }
  } else if (name === 'Podfile.lock') {
    const podName = (label: string) => label.replace(/ \(.*\)$/, '');
    for (const [section, value] of Object.entries(record(parse(text, { maxAliasCount: 50 })))) {
      if (section === 'PODS' || section === 'DEPENDENCIES') {
        if (!Array.isArray(value)) throw new Error(`Expected a list in ${section}`);
        for (const pod of value) {
          if (typeof pod === 'string') add(`${section} ${podName(pod)}`, pod);
          else for (const label of Object.keys(record(pod))) add(`${section} ${podName(label)}`, pod);
        }
      } else if (section === 'SPEC REPOS') {
        for (const [repo, pods] of Object.entries(record(value))) {
          if (!Array.isArray(pods) || pods.some(pod => typeof pod !== 'string')) throw new Error(`Expected a pod list in ${section}`);
          for (const pod of pods) add(`${section} ${pod}`, repo);
        }
      } else if (['EXTERNAL SOURCES', 'CHECKOUT OPTIONS', 'SPEC CHECKSUMS'].includes(section)) fields(section + ' ', value);
      else add(section, value);
    }
  }
  return entries;
}

export function compareLock(base: Map<string, unknown>, ours: Map<string, unknown>, theirs: Map<string, unknown>, result: Map<string, unknown>, podfileChecksum?: string) {
  const review: string[] = [], unexplained: string[] = [];
  for (const entry of new Set([...base.keys(), ...ours.keys(), ...theirs.keys(), ...result.keys()])) {
    const [before, task, incoming, actual] = [base, ours, theirs, result].map(side => side.get(entry));
    const taskUnchanged = same(task, before), incomingUnchanged = same(incoming, before);
    if ((taskUnchanged && same(actual, incoming)) || ((incomingUnchanged || same(task, incoming)) && same(actual, task))) continue;
    if ([before, task, incoming].some(value => same(actual, value)) ||
        (entry === 'PODFILE CHECKSUM' && podfileChecksum !== undefined && actual === podfileChecksum)) review.push(entry);
    else unexplained.push(entry);
  }
  return unexplained.length ? { kind: 'unexplained', entries: unexplained } : review.length ? { kind: 'review', entries: review } : { kind: 'clean', entries: [] };
}
