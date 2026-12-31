import { spawn } from 'node:child_process';
import { mkdtemp, readdir, lstat, readFile, rm } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { tmpdir } from 'node:os';
import { ForemanError } from '../core/types.ts';
import { frontMatter } from '../core/files.ts';
import { fileHash, fileText } from '../core/skill-files.ts';
import type { SkillFile } from '../core/skill-files.ts';

const LIMIT = 200 * 1024, CHECKOUT_LIMIT = 50 * 1024 * 1024;
export interface GitLink { repo: string; host: string; tail: string[]; raw?: boolean }
export interface Origin { repo: string; ref: string; commit: string; path: string }
export interface Candidate { id: string; kind: 'skill' | 'agent'; name: string; description: string; content: string; source: string; path: string; other_files: string[]; cautions: string[]; files?: SkillFile[]; installable?: boolean; origin?: Origin; needs_clone?: boolean }
interface GitOptions { env: NodeJS.ProcessEnv; signal: AbortSignal; onOutput?: (chunk: string) => void }
interface FetchOptions { allowLocal?: boolean; tempRoot?: string; git?: typeof runLinkGit }
export function parseGitLink(input: string, allowLocal = false): GitLink {
  const value = String(input ?? '').trim();
  if (allowLocal && value.startsWith('file://')) return { repo: value, host: 'local repository', tail: [] };
  if (/^[^/@:\s]+@[^/:\s]+:[^\s]+$/.test(value)) {
    if (/[\x00-\x20\x7f?#]/.test(value) || value.split(':')[1].split('/').some(p => p === '..')) throw new ForemanError('Choose a valid SSH git link.');
    return { repo: value, host: value.split('@')[1].split(':')[0], tail: [] };
  }
  let url: URL; try { url = new URL(value); } catch { throw new ForemanError('Paste an HTTPS or SSH git link.'); }
  if (url.password || url.protocol !== 'ssh:' && url.username) throw new ForemanError('Links with embedded credentials are not allowed. Use this Mac’s git sign-in.');
  if (!['https:', 'ssh:'].includes(url.protocol) || !url.hostname || url.search || url.hash) throw new ForemanError('Paste an HTTPS or SSH git link without credentials or query parameters.');
  let parts: string[]; try { parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); } catch { throw new ForemanError('Choose a valid git path.'); }
  if (!parts.length || parts.some(p => p === '.' || p === '..' || /[\x00-\x1f\x7f\\/]/.test(p))) throw new ForemanError('Choose a valid git path.');
  if (url.protocol === 'ssh:') return { repo: url.href, host: url.hostname, tail: [] };
  let split = -1, skip = 1;
  if (url.hostname === 'raw.githubusercontent.com') { split = 2; skip = 0; url.hostname = 'github.com'; }
  else if (['tree', 'blob', 'src'].includes(parts[2])) split = 2;
  else { const marker = parts.indexOf('-'); if (marker > 0 && ['tree', 'blob'].includes(parts[marker + 1])) { split = marker; skip = 2; } }
  if (split >= 0) {
    const repo = url.origin + '/' + parts.slice(0, split).map(encodeURIComponent).join('/').replace(/\.git$/, '') + '.git';
    const tail = parts.slice(split + skip); if (!tail.length) throw new ForemanError('That link is missing its git ref.');
    return { repo, host: url.hostname, tail };
  }
  return { repo: url.href.replace(/\/$/, ''), host: url.hostname, tail: [], ...(/\.md$/i.test(parts.at(-1)!) ? { raw: true } : {}) };
}
export function linkEnvironment(source: NodeJS.ProcessEnv, trust: 'yes' | 'accept-new'): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...source, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '/usr/bin/true', SSH_ASKPASS: '/usr/bin/true',
    GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o StrictHostKeyChecking=' + trust };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_TRACE') || key === 'GIT_CURL_VERBOSE') delete env[key];
  return env;
}
/** Keep output private: git stderr may include credential-helper details. */
export async function runLinkGit(args: string[], options: GitOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { env: options.env, signal: options.signal, stdio: ['ignore', 'pipe', options.onOutput ? 'pipe' : 'ignore'], detached: process.platform !== 'win32' });
    child.stderr?.on('data', chunk => options.onOutput?.(chunk.toString()));
    let output = '', settled = false, failure: Error | undefined;
    const stop = () => { try { if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch {} };
    const abort = () => stop(); options.signal.addEventListener('abort', abort, { once: true });
    child.stdout!.on('data', chunk => { if (options.onOutput) return options.onOutput(chunk.toString()); output += chunk; if (output.length > 4 * 1024 * 1024) { failure = new Error('git output limit'); stop(); } });
    const finish = (error?: Error) => { if (settled) return; settled = true; options.signal.removeEventListener('abort', abort); error ? reject(error) : resolve(output.trim()); };
    child.on('error', () => { failure = new Error('git failed'); stop(); }); child.on('close', code => finish(failure ?? (code !== 0 ? new Error('git failed') : undefined)));
  });
}
const checks: [RegExp, string][] = [
  [/\b(?:bash|sh|zsh|python[\d.]*|node|npm|npx|pnpm|yarn|chmod|sudo)\s+|\bscripts?\/|\b(?:run|execute)\b[^\n]{0,80}\b(?:command|script|shell)\b|^#!/i, 'Asks to run shell commands or scripts.'],
  [/\b(?:curl|wget|fetch\s*\(|requests\.|https?:\/\/|network|download|upload)/i, 'Includes network calls or external links.'],
  [/\b(?:secrets?|tokens?|api[_ -]?keys?|credentials?|passwords?)\b|\.env\b|process\.env|\$\{?[A-Z][A-Z_]+/i, 'References secrets, tokens or environment files.'],
  [/\b(?:skip|bypass|disable|ignore)\b[^\n]{0,60}\b(?:checks?|tests?|verification|hooks?|safety)\b|--no-verify/i, 'Suggests skipping checks or verification.'],
  [/\bgit\s+push\b|\bpush\b[^\n]{0,40}\b(?:branch|main|master|remote|origin)\b/i, 'Includes instructions about pushing repository changes.'],
];
export function candidateCautions(content: string, path = 'SKILL.md'): string[] {
  const result: string[] = [];
  for (const [index, line] of content.split('\n').entries()) for (const [pattern, message] of checks) if (pattern.test(line)) result.push(`${path}:${index + 1}: ${message}`);
  return result;
}
const excluded = new Set(['.git', 'node_modules', '__pycache__', '.cache', '.pytest_cache', '.mypy_cache', '.next', '.DS_Store']);
interface Entry { path: string; bytes: number; mode: number; skipped?: string }
async function walk(root: string, skipCaches = true): Promise<Entry[]> {
  const result: Entry[] = []; let total = 0;
  async function visit(folder: string) {
    for (const name of (await readdir(join(root, folder))).sort()) {
      if (skipCaches && excluded.has(name)) { if (name !== '.git') result.push({ path: posix.join(folder, name), bytes: 0, mode: 0o644, skipped: 'cache or dependency folder skipped' }); continue; }
      const path = posix.join(folder, name), info = await lstat(join(root, path)); total += info.size;
      if (total > CHECKOUT_LIMIT) throw new ForemanError('The checkout exceeds 50 MB. Choose a smaller folder.');
      if (result.length >= 20000) throw new ForemanError('The checkout contains too many files to inspect here (20,000). Choose a smaller folder.');
      if (info.isDirectory()) await visit(path);
      else result.push({ path, bytes: info.size, mode: info.mode & 0o111 ? 0o755 : 0o644, ...(!info.isFile() ? { skipped: info.isSymbolicLink() ? 'symbolic link skipped' : 'not a regular file' } : {}) });
    }
  }
  await visit(''); return result;
}
function candidate(content: string, kind: Candidate['kind'], path: string, source: string): Candidate {
  const { header } = frontMatter(content);
  if (typeof header.name !== 'string' || !header.name.trim() || typeof header.description !== 'string' || !header.description.trim() || content.includes('\0')) throw new ForemanError('Needs text with name and description front matter.');
  const name = header.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (!name || name.length > 64) throw new ForemanError('No usable name.');
  return { id: `${kind}:${name}`, kind, name, description: header.description.slice(0, 4000), content, source, path, other_files: [], cautions: candidateCautions(content, posix.basename(path)), installable: true };
}
async function rawCandidate(link: GitLink) {
  let response: Response;
  try { response = await fetch(link.repo, { redirect: 'error', signal: AbortSignal.timeout(15000) }); } catch { throw new ForemanError('That file could not be reached.', 502); }
  if (!response.ok) throw new ForemanError('That file could not be read.', 502);
  const reader = response.body?.getReader(), chunks: Uint8Array[] = []; let size = 0;
  try { if (reader) for (;;) { const { done, value } = await reader.read(); if (done) break; size += value.length; if (size > LIMIT) throw new ForemanError('That file exceeds 200 KB.'); chunks.push(value); } }
  finally { await reader?.cancel().catch(() => {}); }
  const bytes = Buffer.concat(chunks), path = decodeURIComponent(new URL(link.repo).pathname.split('/').at(-1)!);
  const item = candidate(bytes.toString('utf8'), /^SKILL\.md$/i.test(path) ? 'skill' : 'agent', path, link.repo);
  if (item.kind === 'skill') item.files = [{ path: 'SKILL.md', bytes: size, base64: bytes.toString('base64'), mode: 0o644, sha256: fileHash(bytes), text: item.content }];
  return { candidates: [item], skipped: [] as string[] };
}
export async function fetchCandidates(input: any, options: FetchOptions = {}): Promise<{ candidates: Candidate[]; skipped: string[] }> {
  const link = parseGitLink(input?.url, options.allowLocal);
  if (link.raw) return rawCandidate(link);
  const dir = await mkdtemp(join(options.tempRoot ?? tmpdir(), 'foreman-link-')), tree = join(dir, 'repo');
  const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 60000);
  const env = { ...linkEnvironment(process.env, 'accept-new'), GIT_LFS_SKIP_SMUDGE: '1' };
  const config = ['-c', 'credential.interactive=never', '-c', 'core.hooksPath=/dev/null', ...(options.allowLocal ? ['-c', 'protocol.file.allow=user'] : [])];
  const git = (...args: string[]) => (options.git ?? runLinkGit)([...config, ...args], { env, signal: controller.signal });
  let monitor: ReturnType<typeof setInterval> | undefined, monitoring: Promise<void> | undefined, capError: unknown;
  try {
    const advertised = await git('ls-remote', '--symref', '--', link.repo);
    const refs = new Map<string, string>(), heads = new Set<string>();
    for (const line of advertised.split('\n')) {
      const match = line.match(/^([a-f0-9]{40,64})\s+(?:(refs\/(heads|tags)\/))?(.+)$/);
      if (!match) continue;
      const name = match[4].replace(/\^\{\}$/, '');
      if (match[3] === 'heads') heads.add(name);
      if (match[3] !== 'tags' || !heads.has(name)) refs.set(name, match[1]);
    }
    let ref = typeof input?.ref === 'string' ? input.ref : 'HEAD', path = typeof input?.path === 'string' ? input.path : '';
    if (path.split('/').some((p: string) => p === '..' || p === '.') || /[\\\x00-\x1f]/.test(path) || ref.startsWith('-') || /[\x00-\x20]/.test(ref)) throw new ForemanError('Invalid saved git ref or path.');
    if (link.tail.length) {
      let found = false;
      for (let n = link.tail.length; n > 0; n--) {
        const name = link.tail.slice(0, n).join('/');
        if (refs.has(name) || n === 1 && /^[a-f0-9]{40,64}$/.test(name)) { ref = name; path = link.tail.slice(n).join('/'); found = true; break; }
      }
      if (!found) throw new ForemanError('That git ref could not be found. Check the branch or tag in the link.');
    }
    const expected = input?.commit;
    if (expected && refs.get(ref) !== expected && ref !== expected) throw new ForemanError('The repository moved since this evaluation. Re-evaluate the link before proposing.', 409);
    monitor = setInterval(() => {
      if (monitoring || capError) return;
      monitoring = walk(dir, false).then(() => {}, error => { if (error instanceof ForemanError) { capError = error; controller.abort(); } }).finally(() => { monitoring = undefined; });
    }, 200);
    const shaRef = /^[a-f0-9]{40,64}$/.test(ref), folder = /\.md$/i.test(path) ? posix.dirname(path) : path;
    await git('clone', '--depth', '1', '--single-branch', '--no-tags', ...(ref !== 'HEAD' && !shaRef ? ['--branch', ref] : []), ...(folder && folder !== '.' ? ['--filter=blob:none', '--sparse', '--no-checkout'] : []), '--', link.repo, tree);
    if (folder && folder !== '.') { await git('-C', tree, 'sparse-checkout', 'set', '--cone', '--', folder); await git('-C', tree, 'checkout'); }
    if (shaRef) { await git('-C', tree, 'fetch', '--depth', '1', '--no-tags', 'origin', ref); await git('-C', tree, 'checkout', '--detach', ref); }
    const commit = await git('-C', tree, 'rev-parse', 'HEAD');
    if (expected && commit !== expected) throw new ForemanError('The repository moved since this evaluation. Re-evaluate the link before proposing.', 409);
    await walk(dir, false);
    const entries = await walk(tree), skipped: string[] = [], candidates: Candidate[] = [], seen = new Set<string>(); let attempts = 0;
    for (const entry of entries) {
      if (controller.signal.aborted) throw new ForemanError('Reading the repository exceeded 60 seconds. Try a smaller folder.', 502);
      if (entry.skipped) { skipped.push(`${entry.path}: ${entry.skipped}.`); continue; }
      if (path && entry.path !== path && !entry.path.startsWith(path + '/')) continue;
      const kind = /(?:^|\/)SKILL\.md$/.test(entry.path) ? 'skill' : /(?:^|\/)agents\/.*\.md$/.test(entry.path) || entry.path === path && /\.md$/.test(path) ? 'agent' : null;
      if (!kind) continue;
      if (attempts++ >= 60) { skipped.push(`${entry.path}: limit of 60 candidates inspected reached.`); continue; }
      if (kind === 'agent' && entry.bytes > LIMIT) { skipped.push(`${entry.path}: exceeds 200 KB.`); continue; }
      try {
        const instruction = await readFile(join(tree, entry.path));
        const item = candidate(instruction.subarray(0, kind === 'skill' ? 512 * 1024 : LIMIT).toString('utf8'), kind, entry.path, link.repo);
        if (seen.has(item.id)) { skipped.push(`${entry.path}: duplicate ${kind} name ${item.name}.`); continue; } seen.add(item.id);
        item.origin = { repo: link.repo, ref, path: entry.path, commit };
        if (kind === 'skill') {
          const prefix = posix.dirname(entry.path) === '.' ? '' : posix.dirname(entry.path) + '/';
          const own = entries.filter(e => e.path.startsWith(prefix));
          item.files = []; item.cautions = instruction.length > 512 * 1024 ? ['SKILL.md exceeds 512 KB; its preview is truncated.'] : []; let bytes = 0, count = 0;
          for (const file of own) {
            const relative = file.path.slice(prefix.length); if (relative !== 'SKILL.md') item.other_files.push(relative);
            let reason = file.skipped;
            if (!reason) { count++; bytes += file.bytes; if (file.bytes > 512 * 1024) reason = 'exceeds 512 KB'; }
            if (reason) { skipped.push(`${file.path}: ${reason}.`); if (!file.skipped) item.installable = false; item.files.push({ path: relative, bytes: file.bytes, mode: file.mode, skipped: reason }); continue; }
            const data = await readFile(join(tree, file.path)), text = fileText(data);
            if (text !== undefined) item.cautions.push(...candidateCautions(text, relative));
            item.files.push({ path: relative, bytes: data.length, mode: file.mode, sha256: fileHash(data), ...(count <= 40 && bytes <= 2 * 1024 * 1024 ? { base64: data.toString('base64'), ...(text === undefined ? {} : { text }) } : {}), can_run: file.mode === 0o755 || /\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|rb|pl|ps1)$/i.test(relative) || Boolean(text?.startsWith('#!')) });
          }
          if (count > 40 || bytes > 2 * 1024 * 1024) { item.installable = false; skipped.push(`${entry.path}: exceeds 40 files or 2 MB per skill.`); }
          if (!item.installable) { item.cautions.push('Too large to install here.'); item.files = item.files.map(({ base64, text, ...file }) => file); }
        }
        candidates.push(item);
      } catch (error) { skipped.push(`${entry.path}: ${(error as Error).message}`); }
    }
    return { candidates, skipped };
  } catch (error) {
    if (capError) throw capError;
    if (error instanceof ForemanError) throw error;
    if (controller.signal.aborted) throw new ForemanError('Reading the repository exceeded 60 seconds. Try a smaller folder.', 502);
    throw new ForemanError(`This Mac isn't signed in to ${link.host} for that repository. Sign in with gh auth login or add your SSH key, then try again.`, 502);
  } finally {
    clearTimeout(timeout); if (monitor) clearInterval(monitor); await monitoring;
    await rm(dir, { recursive: true, force: true });
  }
}
/** Legacy single-skill fetch uses the same folder acquisition, without an evaluation run. */
export async function fetchSkill(input: any) {
  const result = await fetchCandidates(input), skills = result.candidates.filter(c => c.kind === 'skill');
  if (skills.length !== 1) throw new ForemanError('Link to one skill folder or SKILL.md.');
  return { ...skills[0], url: String(input.url).trim(), skipped: result.skipped };
}
