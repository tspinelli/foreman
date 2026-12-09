import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { npmSpec } from '../core/validation.ts';

const outputLimit = 200 * 1024;
const githubLimit = 2 * 1024 * 1024;
const numberPart = '(?:0|[1-9][0-9]*)';
const prerelease = `(?:${numberPart}|[0-9]*[A-Za-z-][0-9A-Za-z-]*)`;
const versionPattern = `${numberPart}\\.${numberPart}\\.${numberPart}(?:-${prerelease}(?:\\.${prerelease})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?`;
const versionOnly = new RegExp(`^${versionPattern}$`);
const versionParts = /^(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?/;
const numeric = /^\d+$/;

type Request = (url: string, init: { signal?: AbortSignal; redirect: 'error'; headers?: Record<string, string> }) => Promise<Response>;
export type NotesEntry = { installed: string | null; target: string } & (
  { unavailable: string } |
  { source: 'tarball' | 'github'; coverage?: 'range' | 'partial' | 'whole file'; versions: string[]; path: string; limitation?: string; incomplete?: string }
);

function version(value: unknown): string | undefined {
  return typeof value === 'string' && versionOnly.test(value) ? value : undefined;
}

const compareNumber = (a: string, b: string) => a.length - b.length || (a < b ? -1 : Number(a !== b));

function compare(a: string, b: string): number {
  const [, ...left] = versionParts.exec(a)!;
  const [, ...right] = versionParts.exec(b)!;
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return compareNumber(left[i], right[i]);
  }
  if (!left[3] || !right[3]) return Number(!left[3]) - Number(!right[3]);
  const pre = left[3].split('.'), other = right[3].split('.');
  for (const [i, x] of pre.entries()) {
    const y = other[i];
    if (y === undefined) return 1;
    if (x === y) continue;
    const xn = numeric.test(x), yn = numeric.test(y);
    if (xn && yn) return compareNumber(x, y);
    if (xn !== yn) return xn ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return pre.length - other.length;
}

export async function installedVersions(packages: string[], directory?: string | Promise<string>) {
  const cwd = await Promise.resolve(directory).catch(() => undefined);
  if (!cwd || !npmSpec({ packages })) return {};
  async function json(path: string) {
    try { return JSON.parse(await readFile(join(cwd!, path), 'utf8')); } catch { return undefined; }
  }
  const lock = await json('package-lock.json');
  const names = new Set(packages.map(id => id.slice(0, id.lastIndexOf('@'))));
  const installed: Record<string, string> = Object.create(null);
  for (const name of names) {
    const path = 'node_modules/' + name;
    const found = version(lock?.packages?.[path]?.version) ?? version((await json(path + '/package.json'))?.version);
    if (found) installed[name] = found;
  }
  return installed;
}

export async function readCapped(response: Response, budget: number, signal: AbortSignal) {
  const reader = response.body?.getReader();
  if (!reader) return { bytes: Buffer.alloc(0), timedOut: signal.aborted };
  const chunks: Uint8Array[] = [];
  let length = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done || signal.aborted) break;
      length += value.byteLength;
      if (length > budget) {
        cancel();
        return { bytes: Buffer.concat(chunks), over: true };
      }
      chunks.push(value);
    }
    if (signal.aborted) cancel();
    return { bytes: Buffer.concat(chunks), timedOut: signal.aborted };
  } catch (error) {
    if (signal.aborted) return { bytes: Buffer.concat(chunks), timedOut: true };
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

function githubRepo(repository: unknown) {
  const value = repository && typeof repository === 'object' && 'url' in repository ? repository.url : repository;
  if (typeof value !== 'string' || !value.trim()) return { reason: 'npm record has no repository URL' };
  let path = value.trim().replace(/^github:/i, '');
  if (path === value.trim() && /^[a-z][a-z+.-]*:/i.test(path)) {
    try {
      const url = new URL(path);
      if (url.hostname.toLowerCase() !== 'github.com') return { reason: 'repository is not on github.com' };
      if (!['https:', 'git+https:', 'git:', 'git+ssh:'].includes(url.protocol) || url.port || url.password ||
          url.username !== (url.protocol === 'git+ssh:' ? 'git' : '')) return { reason: 'repository has an unsupported GitHub URL' };
      path = url.pathname.slice(1);
    } catch { return { reason: 'repository has an invalid URL' }; }
  }
  path = path.replace(/\.git$/i, '');
  if (!/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i.test(path) || /\/\.{1,2}$/.test(path)) return { reason: 'repository is not on github.com' };
  return { path };
}

function capSections(sections: { version: string; text: string }[]) {
  const kept: typeof sections = [], leftOut: string[] = [];
  let size = 0;
  for (const section of sections.sort((a, b) => compare(b.version, a.version))) {
    const bytes = Buffer.byteLength(section.text) + (kept.length ? 2 : 0);
    if (size + bytes > outputLimit) leftOut.push(section.version);
    else {
      kept.push(section);
      size += bytes;
    }
  }
  return {
    text: kept.map(item => item.text).join('\n\n'),
    versions: kept.map(item => item.version),
    incomplete: leftOut.length ? `range larger than 200 KB; left out ${leftOut.join(', ')}` : undefined,
  };
}

type NoteOptions = {
  name: string; installed?: string; target: string; path: string; changelog?: Buffer; tarballProblem?: string; tarballIncomplete?: boolean;
  repository: unknown; github?: string; fetch?: Request; signal: AbortSignal;
};

export async function releaseNotes(options: NoteOptions): Promise<{ text?: string; entry: NotesEntry }> {
  const { name, target, path, changelog, tarballProblem, tarballIncomplete, repository, signal } = options;
  const installed = version(options.installed) ?? null;
  const base = { installed, target };
  const lower = installed && compare(installed, target) < 0 ? installed : null;
  const inRange = (v: string) => (!versionParts.exec(v)![4] || Boolean(versionParts.exec(target)![4])) &&
    (lower ? compare(lower, v) < 0 && compare(v, target) <= 0 : compare(v, target) === 0);
  if (changelog) {
    const file = changelog.toString('utf8');
    const headingVersion = new RegExp(`(?<![0-9A-Za-z.])v?(${versionPattern})(?![0-9A-Za-z.+-])`);
    const headings = [...file.matchAll(/^#{1,4}[ \t]+[^\r\n]+/gm)].flatMap(heading => {
      if (heading[0].length > 200) return [];
      const v = headingVersion.exec(heading[0])?.[1];
      return v ? [{ version: v, start: heading.index }] : [];
    });
    const sections = headings.flatMap(({ version, start }, i) => inRange(version)
      ? [{ version, text: file.slice(start, headings[i + 1]?.start).trimEnd() }] : []);
    const entry = { ...base, source: 'tarball' as const, path };
    if (!sections.length) {
      const start = Buffer.from(file.slice(0, outputLimit));
      let end = Math.min(start.length, outputLimit);
      while ((start[end] & 0xc0) === 0x80) end--;
      return { text: start.toString('utf8', 0, end), entry: { ...entry, versions: [], coverage: 'whole file',
        limitation: `could not find sections for ${lower ? `${lower}–${target}` : target} in CHANGELOG.md; saved the start of the file`,
        incomplete: end < start.length || file.length > outputLimit ? 'CHANGELOG.md larger than 200 KB; saved only the start' : undefined } };
    }
    const targetFound = sections.some(item => compare(item.version, target) === 0);
    const bottomFound = lower !== null && headings.some(item => compare(item.version, lower) <= 0);
    const limitation = [
      !targetFound && `CHANGELOG.md has no section for ${target}`,
      lower && !bottomFound && `CHANGELOG.md does not go back to ${lower}, so it may not cover every version in ${lower}–${target}`,
      !installed && `installed version unknown; saved only the ${target} section`,
      installed && !lower && `installed version ${installed} is at or above the target. Saved only the ${target} section`,
    ].filter(Boolean).join('. ') || undefined;
    const { text, versions, incomplete } = capSections(sections);
    return { text, entry: { ...entry, versions, coverage: targetFound && bottomFound ? 'range' : 'partial', limitation, incomplete } };
  }

  const unavailable = (reason: string) => ({ entry: { ...base, unavailable: [tarballProblem, reason].filter(Boolean).join('. ') } });
  const repo = githubRepo(repository);
  if (!repo.path) return unavailable(repo.reason!);
  const url = `${options.github ?? 'https://api.github.com'}/repos/${repo.path}/releases?per_page=100`;
  const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'Foreman' };
  const unscoped = name.split('/').at(-1)!;
  const prefixes = [`${name}@v`, `${name}@`, `${unscoped}@`, `${unscoped}-v`, 'v'];
  const sections: { version: string; text: string }[] = [];
  let budget = githubLimit, incomplete: string | undefined;
  for (let page = 1; page <= 3; page++) {
    const timeout = `timed out while reading page ${page}`;
    try {
      signal.throwIfAborted();
      const response = await (options.fetch ?? fetch)(page === 1 ? url : `${url}&page=${page}`, { signal, redirect: 'error', headers });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        incomplete = `GitHub returned HTTP ${response.status}`;
        break;
      }
      const body = await readCapped(response, budget, signal);
      if (body.timedOut || body.over) {
        incomplete = body.timedOut ? timeout : 'GitHub response over the 2 MB limit';
        break;
      }
      budget -= body.bytes.length;
      const releases = JSON.parse(body.bytes.toString('utf8'));
      if (!Array.isArray(releases)) { incomplete = 'GitHub did not return a releases list'; break; }
      for (const release of releases) {
        const tag = release?.tag_name;
        if (release?.draft || typeof tag !== 'string') continue;
        const prefix = prefixes.find(prefix => tag.startsWith(prefix));
        const v = version(tag.slice(prefix?.length ?? 0));
        if (!v || !inRange(v)) continue;
        const date = typeof release.published_at === 'string' ? `\n\n${release.published_at}` : '';
        const body = typeof release.body === 'string' && release.body ? `\n\n${release.body}` : '';
        sections.push({ version: v, text: `## ${tag}${date}${body}` });
      }
      if (!/;\s*rel="next"/i.test(response.headers.get('link') ?? '')) break;
      if (page === 3) incomplete = 'stopped after 3 GitHub release pages';
    } catch {
      incomplete = signal.aborted ? timeout : `could not read GitHub release page ${page}`;
      break;
    }
  }
  const missingTarget = sections.some(item => compare(item.version, target) === 0) ? undefined : `no GitHub release tagged for ${target}`;
  if (!sections.length) return unavailable(incomplete ?? missingTarget!);
  const saved = capSections(sections);
  return { text: saved.text, entry: { ...base, source: 'github', path, versions: saved.versions,
    limitation: [tarballIncomplete ? undefined : tarballProblem, missingTarget].filter(Boolean).join('. ') || undefined,
    incomplete: [tarballIncomplete ? tarballProblem : undefined, incomplete, saved.incomplete].filter(Boolean).join('. ') || undefined } };
}
