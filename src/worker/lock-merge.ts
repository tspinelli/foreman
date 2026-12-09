import { basename } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { parse } from 'yaml';

const dependencyMaps = new Set(['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']);
export const isLandingLock = (path: string) => ['package-lock.json', 'Podfile.lock'].includes(basename(path));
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
  if (basename(path) === 'package-lock.json') {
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
  } else {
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
