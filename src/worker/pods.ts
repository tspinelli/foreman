import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, rm } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { parse } from 'yaml';

type Requirement = { name: string; range?: string };
type Spec = { name: string; owner: string; dependencies: Requirement[]; minimum?: string; minimumOnly?: boolean };
const rootPod = (name: string) => name.split('/')[0];
export const validPod = (name: string) => /^[A-Za-z0-9_+.-]+$/.test(name) && !name.startsWith('-');
export const lockDigest = (text: string) => createHash('sha256').update(text.trim()).digest('hex');
function requirement(text: string): Requirement {
  const match = /^([^ ]+)(?: \((.+)\))?$/.exec(text);
  return { name: match?.[1] ?? text, range: match ? match[2] ?? 'any' : undefined };
}
export function parseLock(text: string) {
  let data;
  try { data = parse(text, { maxAliasCount: 50 }); } catch {}
  const specs: Spec[] = [];
  const versions = new Map<string, string>();
  const entries: unknown[] = Array.isArray(data?.PODS) ? data.PODS : [];
  for (const entry of entries) {
    const [label, dependencies] = typeof entry === 'string' ? [entry, []] : Object.entries(entry ?? {})[0] ?? [];
    if (!label || !/^[A-Za-z0-9_+./-]+ \([^)]+\)$/.test(label)) continue;
    const { name, range } = requirement(label);
    if (!range) continue;
    versions.set(name, range);
    const path = data?.['EXTERNAL SOURCES']?.[rootPod(name)]?.[':path'];
    const pkg = typeof path === 'string' ? /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(path)?.[1] : undefined;
    specs.push({ name, owner: pkg ? `${pkg} (${name})` : name, dependencies: Array.isArray(dependencies) ? dependencies.filter((d): d is string => typeof d === 'string').map(requirement) : [] });
  }
  const direct = Array.isArray(data?.DEPENDENCIES) ? (data.DEPENDENCIES as unknown[]).filter((d): d is string => typeof d === 'string').map(requirement) : [];
  return { versions, specs, direct, sources: data?.['EXTERNAL SOURCES'] };
}

function literals(text: string) {
  const parts = text.split(/,\s*(?=['"])/);
  const matches = parts.map(part => /^\s*(['"])([^'"#]+)\1\s*$/.exec(part));
  return matches.every(Boolean) ? matches.map(match => match![2]).join(', ') : undefined;
}
export function parsePodfile(text: string, reactNative = '') {
  const direct = [...text.matchAll(/^\s*pod\s+(['"])([^'"]+)\1(?:\s*,\s*([^\n]+))?/gm)]
    .map(m => ({ name: m[2], range: m[3] ? literals(m[3]) : 'any' }));
  const platform = /^\s*platform\s+:ios\s*,\s*([^\n]+)/m.exec(text)?.[1]?.trim();
  const target = platform === 'min_ios_version_supported'
    ? /def (?:self\.)?min_ios_version_supported\s*\n\s*['"]([\d.]+)['"]/.exec(reactNative)?.[1]
    : platform && literals(platform);
  const unknown = /^\s*(?:use_native_modules!|pod\s+(?!['"]))/m.test(text) || !!platform && !target;
  return { direct, target, unknown };
}

/** Only read regular files beneath the supplied copy, without following symlinks. */
export async function podText(root: string, path: string) {
  const destination = resolve(root, path);
  const parts = relative(root, destination).split(sep);
  if (parts[0] === '..' || parts.some(part => /credentials.*\.json$|^api_key.*\.json$|^secrets$|^\.env/i.test(part))) return '';
  let cursor = root;
  try {
    for (const part of parts) {
      cursor = join(cursor, part);
      if ((await lstat(cursor)).isSymbolicLink()) return '';
    }
    return (await lstat(cursor)).isFile() ? await readFile(cursor, 'utf8') : '';
  } catch { return ''; }
}

async function directories(root: string) {
  if (!(await lstat(root).catch(() => undefined))?.isDirectory()) return [];
  return (await readdir(root, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name);
}
function parseSpec(text: string, file: string, pkg?: string): Spec | undefined {
  let name, minimum, dependencies: Requirement[];
  if (file.endsWith('.json')) {
    let data;
    try { data = JSON.parse(text, { maxAliasCount: 50 }); } catch { return; }
    name = data?.name;
    minimum = data?.platforms?.ios;
    dependencies = Object.entries(data?.dependencies ?? {}).map(([name, ranges]) => ({
      name, range: Array.isArray(ranges) && ranges.every(r => typeof r === 'string') ? ranges.join(', ') || 'any' : undefined,
    }));
  } else {
    name = /^\s*\w+\.name\s*=\s*['"]([^'"#]+)['"]/m.exec(text)?.[1];
    minimum = /^\s*\w+\.(?:ios\.deployment_target\s*=|platform\s*=\s*:ios\s*,)\s*['"]([\d.]+)['"]/m.exec(text)?.[1];
    dependencies = [...text.matchAll(/^\s*\w+\.dependency\s+(['"])([^'"]+)\1(?:\s*,\s*([^\n]+))?/gm)]
      .map(m => ({ name: m[2], range: m[3] ? literals(m[3]) : 'any' }));
  }
  if (typeof name !== 'string') return;
  return { name, owner: pkg ? `${pkg} (${name})` : name, minimum: typeof minimum === 'string' ? minimum : undefined, dependencies };
}

export async function readPodspecs(podRoot: string, packageRoot: string) {
  const modules = join(packageRoot, 'node_modules');
  const folders = await directories(modules);
  const specs: Spec[] = [];
  for (const top of folders) {
    const packages = top.startsWith('@') ? (await directories(join(modules, top))).map(name => join(top, name)) : [top];
    for (const folder of packages) {
      if (!(await lstat(join(modules, folder)).catch(() => undefined))?.isDirectory()) continue;
      const files = await readdir(join(modules, folder));
      const candidates = files.filter(name => /\.podspec(?:\.json)?$/.test(name));
      if (!candidates.length) continue;
      let pkg = folder;
      try {
        const name = JSON.parse(await podText(modules, join(folder, 'package.json'))).name;
        if (typeof name === 'string') pkg = name;
      } catch {}
      for (const file of candidates) {
        const spec = parseSpec(await podText(modules, join(folder, file)), file, pkg);
        if (spec) specs.push(spec);
      }
    }
  }
  if ((await lstat(join(podRoot, 'Pods')).catch(() => undefined))?.isDirectory()) {
    const local = join(podRoot, 'Pods/Local Podspecs');
    if ((await lstat(local).catch(() => undefined))?.isDirectory()) for (const file of await readdir(local)) {
      if (!file.endsWith('.podspec.json')) continue;
      const spec = parseSpec(await podText(local, file), file);
      if (spec?.minimum && !specs.some(other => other.name === spec.name && other.minimum)) specs.push({ ...spec, dependencies: [], minimumOnly: true });
    }
  }
  return specs;
}

const numeric = /^\d+(?:\.\d+)*$/;
function compare(a: string, b: string) {
  const left = a.split('.').map(Number), right = b.split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const delta = (left[i] ?? 0) - (right[i] ?? 0);
    if (delta) return Math.sign(delta);
  }
  return 0;
}
function constraints(range: string) {
  if (range === 'any') return [];
  const parts = range.split(',').map(part => /^\s*(~>|>=|<=|!=|=|>|<)?\s*(\d+(?:\.\d+)*)\s*$/.exec(part));
  if (parts.some(part => !part)) return undefined;
  return parts.flatMap(part => {
    const [, operator = '=', version] = part!;
    if (operator !== '~>') return [{ operator, version }];
    const ceiling = version.split('.').map(Number);
    if (ceiling.length > 1) ceiling.pop();
    ceiling[ceiling.length - 1]++;
    return [{ operator: '>=', version }, { operator: '<', version: ceiling.join('.') }];
  });
}
export function satisfies(version: string, range: string): boolean | undefined {
  if (!numeric.test(version)) return undefined;
  return constraints(range)?.every(({ operator, version: bound }) => {
    const order = compare(version, bound);
    return ({ '=': order === 0, '!=': order !== 0, '>': order > 0, '>=': order >= 0, '<': order < 0, '<=': order <= 0 })[operator];
  });
}
export function intersects(a: string, b: string): boolean | undefined {
  const left = constraints(a), right = constraints(b);
  if (!left || !right) return undefined;
  const all = [...left, ...right];
  for (const lower of all.filter(part => /^(?:=|>=?)$/.test(part.operator))) {
    for (const upper of all.filter(part => /^(?:=|<=?)$/.test(part.operator))) {
      const order = compare(lower.version, upper.version);
      if (order > 0 || order === 0 && (lower.operator === '>' || upper.operator === '<')) return false;
    }
  }
  return true;
}

export type PodRow = { name: string; version?: string; requiredBy: { owner: string; range: string }[]; unknown: string[]; lockOnly: boolean };
export function podModel({ lock, podfile, specs = [] }: { lock: ReturnType<typeof parseLock>; podfile?: ReturnType<typeof parsePodfile>; specs?: Spec[] }) {
  const rows = new Map<string, PodRow>();
  const row = (name: string) => {
    if (!rows.has(name)) rows.set(name, { name, version: lock.versions.get(name) ?? lock.versions.get(rootPod(name)) ?? [...lock.versions].find(([pod]) => rootPod(pod) === name)?.[1], requiredBy: [], unknown: [], lockOnly: false });
    return rows.get(name)!;
  };
  for (const name of lock.versions.keys()) row(name);
  const add = (owner: string, dependency: Requirement) => {
    const pod = row(dependency.name);
    if (dependency.range && constraints(dependency.range)) pod.requiredBy.push({ owner, range: dependency.range });
    else if (!pod.unknown.includes(owner)) pod.unknown.push(owner);
  };
  for (const dependency of podfile?.direct ?? lock.direct) add('Podfile', dependency);
  if (podfile?.unknown) for (const dependency of lock.direct) {
    if (!podfile.direct.some(current => current.name === dependency.name)) add('Podfile', { name: dependency.name });
  }
  for (const spec of [...lock.specs.filter(spec => !specs.some(current => !current.minimumOnly && (current.name === rootPod(spec.name) || current.name === spec.name))), ...specs]) {
    for (const dependency of spec.dependencies) add(spec.owner, dependency);
  }
  for (const pod of rows.values()) pod.lockOnly = !!pod.version && !pod.requiredBy.some(({ range }) => /^\s*=?\s*[\d.]+\s*$/.test(range) && satisfies(pod.version!, range));
  return [...rows.values()];
}
export function podsToMove(model: PodRow[]) {
  return [...new Set(model.filter(pod => pod.version && pod.requiredBy.some(({ range }) => satisfies(pod.version!, range) === false)).map(pod => rootPod(pod.name)).filter(validPod))];
}
export async function readPodFacts(podRoot: string, packageRoot: string) {
  const text = await podText(podRoot, 'Podfile.lock');
  const lock = parseLock(text);
  const rn = await podText(packageRoot, 'node_modules/react-native/scripts/react_native_pods.rb');
  const helpers = await podText(packageRoot, 'node_modules/react-native/scripts/cocoapods/helpers.rb');
  const podfile = parsePodfile(await podText(podRoot, 'Podfile'), rn + '\n' + helpers);
  const specs = await readPodspecs(podRoot, packageRoot);
  return { lock, model: podModel({ lock, podfile, specs }), target: podfile.target, unknown: podfile.unknown, specs, digest: lockDigest(text) };
}
export const podLine = (pod: PodRow) => [`${pod.name} ${pod.version ?? '(no locked version)'}`, ...pod.requiredBy.map(r => `${r.owner} requires ${r.range}`), ...pod.unknown.map(owner => `${owner} range unknown`), ...(pod.lockOnly ? ['pinned only by Podfile.lock'] : [])].join(' · ');

export type PodChange = { pod: string; from?: string; to?: string; why?: string; path?: string };
export function podChanges(oldText: string, newText: string): PodChange[] {
  const oldLock = parseLock(oldText), lock = parseLock(newText);
  const oldModel = podModel({ lock: oldLock }), model = podModel({ lock });
  const moved = new Set([...oldLock.versions.keys(), ...lock.versions.keys()].filter(name => oldLock.versions.get(name) !== lock.versions.get(name)));
  return [...moved].sort().map(pod => {
    const from = oldLock.versions.get(pod), to = lock.versions.get(pod);
    const row = model.find(r => r.name === pod) ?? model.find(r => r.name === rootPod(pod));
    const requirement = row?.requiredBy.find(r => !from || satisfies(from, r.range) === false);
    const owner = requirement?.owner ?? [...row?.requiredBy.map(r => r.owner) ?? [], ...row?.unknown ?? []].find(owner => moved.has(owner) || moved.has(/\(([^)]+)\)$/.exec(owner)?.[1] ?? ''));
    const removed = !to && oldModel.find(r => r.name === pod)?.requiredBy.find(r => moved.has(r.owner) && !lock.versions.has(r.owner));
    return { pod, from, to, why: requirement ? `${requirement.owner} requires ${requirement.range}` : owner ? `${owner} changed` : removed ? `${removed.owner} was removed` : undefined };
  });
}
export function podTable(changes: PodChange[]) {
  const cell = (value: string) => value.replaceAll('|', '&#124;').replace(/[\r\n]/g, ' ');
  return ['| Pod | Old version | New version | Why it changed |', '| --- | --- | --- | --- |', ...changes.map(c =>
    '| ' + [c.path ? `${c.pod} (${dirname(c.path)})` : c.pod, c.from ?? 'Added', c.to ?? 'Removed', c.why ?? 'No reason found'].map(cell).join(' | ') + ' |')].join('\n');
}
export function podReport(changes: PodChange[]) {
  if (!changes.length) return '';
  const unexplained = changes.filter(change => !change.why).map(change => change.pod);
  return '\n\n### Pods that changed\n\n' + podTable(changes) + (unexplained.length ? '\n\nFlag for the owner: no reason was found for ' + unexplained.join(', ') + '.' : '');
}

export const missingLocalSpecs = /None of your spec sources contain|Unable to find a specification|out-of-date source repos/i;
export const staleLocalSpecs = /differs from the version stored in `Pods\/Local Podspecs`/;
export async function clearStalePods(podRoot: string) {
  await rm(join(podRoot, 'Pods', 'Local Podspecs'), { recursive: true, force: true });
  await rm(join(podRoot, 'Pods', 'Manifest.lock'), { force: true });
}
const cdnFailure = /CDN: trunk Repo update failed|HTTP\/?2[^\n]*framing|couldn.t connect|could not resolve host|(?:HTTP|response code)\D{0,12}5\d\d\b/i;
export function podConflict(output: string, facts: Pick<Awaited<ReturnType<typeof readPodFacts>>, 'model' | 'target' | 'specs'>) {
  if (cdnFailure.test(output)) return { kind: 'cdn', message: 'CocoaPods CDN outage: The CocoaPods spec server could not be reached. Try again when the service is available.' };
  const name = /could not find compatible versions for pod "([A-Za-z0-9_+./-]+)"/i.exec(output)?.[1];
  if (!name && !/required a higher minimum deployment target|could not find compatible versions for pod/i.test(output)) return undefined;
  const rows = name ? facts.model.filter(row => rootPod(row.name) === rootPod(name)) : [];
  const minimum = name && facts.specs.find(spec => (spec.name === name || spec.name === rootPod(name)) && spec.minimum && facts.target && numeric.test(facts.target) && numeric.test(spec.minimum) && compare(spec.minimum, facts.target) > 0)?.minimum;
  if (minimum && /required a higher minimum deployment target/i.test(output)) return { kind: 'deployment', message: `CocoaPods deployment target: ${name} needs iOS ${minimum}, and the project targets iOS ${facts.target}. The owner needs to decide whether to raise the project target or use a compatible dependency version.` };
  const requirements = rows.flatMap(row => row.requiredBy).filter(req => output.includes((/\(([^)]+)\)$/.exec(req.owner)?.[1] ?? req.owner)) || req.owner === 'Podfile' && /In Podfile/.test(output));
  for (const [i, a] of requirements.entries()) for (const b of requirements.slice(i + 1)) {
    if (a.owner !== b.owner && intersects(a.range, b.range) === false) return { kind: 'ranges', message: `CocoaPods incompatible ranges: ${a.owner} requires ${name} ${a.range} and ${b.owner} requires ${b.range}. Choose package versions with overlapping requirements.` };
  }
  if (/In snapshot \(Podfile\.lock\)/.test(output) && podsToMove(rows).length && (facts.target || !/required a higher minimum deployment target/i.test(output))) return { kind: 'pinned', message: `CocoaPods lockfile pin: Podfile.lock pins ${name} outside a current requirement. Foreman updates this pod by name during preparation. See the full log for what stopped the update.` };
  return { kind: 'unclear', message: `CocoaPods conflict could not be verified${name ? ` for ${name}` : ''}. The available podspecs and project target did not establish the cause. Open the full log for the resolver output.` };
}
export const withoutGemNoise = (text: string) => text.replace(/^\s*Ignoring [^\n]+ because its extensions are not built[^\n]*(?:\n|$)/gm, '');

function packageDependencies(text: string): Record<string, unknown> {
  try {
    const pkg = JSON.parse(text);
    return { ...pkg.devDependencies, ...pkg.optionalDependencies, ...pkg.dependencies };
  } catch { return {}; }
}

export async function gitPodChanges(run: (args: string[]) => Promise<string>, from: string, to: string) {
  const files = (await run(['diff', '--name-only', '--no-ext-diff', '--no-textconv', '--no-renames', '-z', from, to, '--', ':(glob)**/Podfile.lock'])).split('\0').filter(Boolean);
  const read = (ref: string, path: string) => run(['show', '-z', `${ref}:${path}`]).catch(() => '');
  const locks = await Promise.all(files.map(async path => {
    const [before, after] = await Promise.all([read(from, path), read(to, path)]);
    return { path, after, changes: podChanges(before, after) };
  }));
  const hasAdditions = locks.some(({ changes }) => changes.some(change => !change.from));
  const changedFiles = hasAdditions ? (await run([
    'diff', '--name-only', '--no-ext-diff', '--no-textconv', '--no-renames', '-z', from, to,
    '--', ':(glob)**/package.json', ':(glob)**/*.podspec', ':(glob)**/*.podspec.json',
  ])).split('\0').filter(Boolean) : [];
  const podspecs = new Set<string>();
  const newRequirements = new Map<string, Set<string>>();
  const packagePaths: string[] = [];
  await Promise.all(changedFiles.map(async path => {
    const [before, after] = await Promise.all([read(from, path), read(to, path)]);
    if (path.endsWith('/package.json') || path === 'package.json') {
      const previous = packageDependencies(before);
      for (const [name, version] of Object.entries(packageDependencies(after))) {
        if (Object.hasOwn(previous, name) || typeof version !== 'string') continue;
        packagePaths.push(join(dirname(path), 'node_modules', name));
        if (version.startsWith('file:')) packagePaths.push(join(dirname(path), version.slice(5)));
      }
    } else {
      const spec = parseSpec(after, path);
      if (!spec) return;
      const previous = parseSpec(before, path);
      if (previous?.name !== spec.name) podspecs.add(spec.name);
      const dependencies = newRequirements.get(spec.name) ?? new Set<string>();
      for (const { name } of spec.dependencies) {
        if (!previous?.dependencies.some(dep => dep.name === name)) dependencies.add(rootPod(name));
      }
      newRequirements.set(spec.name, dependencies);
    }
  }));
  return locks.flatMap(({ path, after, changes }) => {
    const { sources, specs } = parseLock(after);
    return changes.map(change => {
      const name = rootPod(change.pod);
      const source = sources?.[name]?.[':path'] ?? sources?.[name]?.[':podspec'];
      const location = typeof source === 'string' ? join(dirname(path), source) : undefined;
      const fromPackage = location && packagePaths.some(pkg => location === pkg || location.startsWith(pkg + '/'));
      const fromPodspec = podspecs.has(name) || specs.some(spec =>
        newRequirements.get(rootPod(spec.name))?.has(name) && spec.dependencies.some(dep => rootPod(dep.name) === name));
      const why = !change.from && (fromPodspec || fromPackage) ? 'added by this task' : change.why;
      return { ...change, path, why };
    });
  });
}
