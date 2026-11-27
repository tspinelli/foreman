import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, posix } from 'node:path';
import { promisify } from 'node:util';
import { contextBase } from './context-files.ts';
import { frontMatter, markdown } from './files.ts';
import { agentsMayRead } from './secrets.ts';
import { mapOn, type Note, type Project } from './types.ts';

export const mapIndexHeading = 'Project map index (at the task base):';
const mapIndexBytes = 1400;
const run = promisify(execFile);
export const isMapNote = (note: Note) => note.file.startsWith('map/');
const areaLabels: Record<string, string> = {
  core: 'Core logic', ui: 'User interface', worker: 'Background work',
  server: 'Server code', integrations: 'Integrations', test: 'Tests', tests: 'Tests',
  scripts: 'Scripts', docs: 'Documentation', assets: 'Assets', '.': 'Root files',
};
const entryNames = ['index', 'main', 'app', 'server', 'mod', '__init__'];

export async function observedMapBase(project: Project) {
  const git = async (...args: string[]) => (await run('git', ['-C', project.repo, ...args], { timeout: 5000 })).stdout.trim();
  const local = await contextBase(project);
  const branch = project.base || await git('symbolic-ref', '--short', 'refs/remotes/origin/HEAD').then(ref => ref.replace(/^origin\//, '')).catch(async () =>
    await git('rev-parse', '--verify', 'refs/heads/main').then(() => 'main').catch(() => 'master'));
  const remote = await git('config', '--get', `branch.${branch}.remote`).catch(() => 'origin');
  const tracked = await git('rev-parse', '--verify', `refs/remotes/${remote}/${branch}^{commit}`).catch(() => '');
  if (tracked && tracked !== local && await git('merge-base', local, tracked).catch(() => '') === local) return tracked;
  return local;
}

async function committedPaths(project: Project, root?: string, commit?: string) {
  const base = commit ?? (root ? await contextBase(project, root) : await observedMapBase(project));
  const dir = await mkdtemp(join(tmpdir(), 'foreman-map-index-'));
  const git = (...args: string[]) => run('git', ['-C', root ?? project.repo, ...args], {
    env: { ...process.env, GIT_INDEX_FILE: join(dir, 'index') },
    timeout: 10000, maxBuffer: 8 * 1024 * 1024,
  });
  try {
    // Use a private index so staged files and task commits cannot change the map.
    await git('read-tree', base);
    const subdir = posix.normalize(project.subdir || '.').replace(/\/$/, '');
    const prefix = subdir === '.' ? '' : subdir + '/';
    const { stdout } = await git('ls-files', '--stage', '-z');
    return stdout.split('\0').flatMap(record => {
      const match = /^100[0-7]{3} [a-f0-9]+ 0\t([^\r\n]+)$/.exec(record);
      if (!match || !match[1].startsWith(prefix)) return [];
      const path = match[1].slice(prefix.length);
      return agentsMayRead(project, path) ? [path] : [];
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function cleanReferences(line: string, exists: (ref: string) => boolean) {
  const references = /(?:https?:\/\/|mailto:)\S+|`([^`]+)`|\[([^\]]*)\]\(([^)]+)\)|(^|[\s('"<|])(\/?(?:[\w@.+-]+\/)+[\w@.+-]*)(?=$|[\s`'"\])>:,;!?|])/g;
  const heading = /^(\s*(?:[-*]\s+|#+\s+)?)([\w.-]+)(?=:\s*\d+ files?\b)/;
  return line.replace(heading, (text, prefix, folder) => exists(folder) ? text : prefix)
    .replace(references, (text, code, label, link, prefix, path) => {
      if (code) return /^[\w.@/+#:-]+$/.test(code) && code.includes('/') && !exists(code) ? '' : text;
      if (link) return /^(?:#|[a-z][\w+.-]*:)/i.test(link) || exists(link.replace(/^<|>$/g, '')) ? text : label;
      return path && !exists(path) ? prefix : text;
    });
}

export async function lintMap(project: Project, notes: Note[], root?: string, commit?: string) {
  const stale: { file: string; reason: string }[] = [];
  let paths: string[] = [];
  if (!mapOn(project) || !notes.some(isMapNote)) return { paths, notes: notes.filter(n => !isMapNote(n)), stale };
  try { paths = await committedPaths(project, root, commit); }
  catch {
    return { paths, notes: notes.filter(n => !isMapNote(n)), stale: notes.filter(isMapNote)
      .map(note => ({ file: note.file, reason: 'Foreman could not check this note against the base commit.' })) };
  }
  const present = new Set(paths);
  const names = new Set(paths.map(path => basename(path)));
  for (const path of paths) {
    for (let dir = posix.dirname(path); dir !== '.'; dir = posix.dirname(dir)) present.add(dir);
  }
  const keep = (note: Note) => {
    if (!isMapNote(note)) return note;
    let parsed: ReturnType<typeof frontMatter> | undefined;
    try { parsed = frontMatter(note.content); } catch { /* Older notes can be plain Markdown. */ }
    const missing = new Set<string>();
    const exists = (ref: string) => {
      const path = posix.normalize(ref.replace(/#.*$/, '').replace(/\.$/, '')).replace(/\/$/, '');
      const file = path.replace(/:\d+(?::\d+)?$/, '');
      if (path === '.' || present.has(file) || !ref.includes('/') && names.has(file)) return true;
      missing.add(ref);
      return false;
    };
    const clean = (line: string) => cleanReferences(line, exists);
    const body = (parsed?.body ?? note.content).split(/\r?\n/).map(clean).join('\n');
    if (parsed) {
      for (const [key, value] of Object.entries(parsed.header)) {
        if (key === 'sources' && Array.isArray(value)) {
          parsed.header.sources = value.filter(source => typeof source === 'string' && (/[?*]/.test(source) || source === 'project settings' || exists(source)));
        } else if (typeof value === 'string' && key !== 'refreshed') parsed.header[key] = clean(value);
      }
    }
    if (!missing.size) return note;
    stale.push({ file: note.file, reason: 'These paths are unavailable at the base commit: ' + [...missing].join(', ') + '.' });
    return { ...note, content: parsed ? markdown(parsed.header, body) : body };
  };
  return { paths, notes: notes.map(keep), stale };
}

export function renderMapIndex(paths: string[], notes: Note[], notesDir: string) {
  const more = notes.find(n => n.file === 'map/layout.md') ?? notes.find(isMapNote);
  if (!more || !paths.length) return '';
  const lines = [mapIndexHeading, 'More in ' + join(notesDir, more.file)];
  for (const { folder, label, files, entry } of mapAreas(paths)) {
    const line = `${folder} — ${label}, ${files.length} ${files.length === 1 ? 'file' : 'files'}${entry ? ', entry ' + entry : ', no conventional entry'}`;
    if (Buffer.byteLength([...lines, line].join('\n')) <= mapIndexBytes) lines.push(line);
  }
  return lines.length > 2 ? lines.join('\n') : '';
}

export function mapAreas(paths: string[]) {
  const areas = new Map<string, string[]>();
  for (const path of paths) {
    const parts = path.split('/');
    const depth = ['src', 'app', 'lib'].includes(parts[0]) && parts.length > 2 ? 2 : 1;
    const folder = parts.length === 1 ? '.' : parts.slice(0, depth).join('/');
    const files = areas.get(folder) ?? [];
    files.push(path);
    areas.set(folder, files);
  }
  return [...areas].sort(([a], [b]) => a.localeCompare(b)).map(([folder, files]) => {
    const label = Object.hasOwn(areaLabels, basename(folder)) ? areaLabels[basename(folder)] : basename(folder).replace(/[-_]/g, ' ');
    const entry = entryNames.flatMap(name => files.filter(path => posix.dirname(path) === folder && basename(path, posix.extname(path)) === name))[0];
    return { folder, files, label, entry };
  });
}
