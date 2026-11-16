import { ForemanError } from '../core/index.ts';
import { frontMatter } from '../core/files.ts';

const LIMIT = 200 * 1024;
async function boundedText(response: Response, limit = LIMIT) {
  if (Number(response.headers.get('content-length')) > limit) throw new ForemanError('That file exceeds 200 KB.');
  const reader = response.body?.getReader(); if (!reader) return '';
  const chunks: Uint8Array[] = []; let size = 0;
  try { for (;;) { const { value, done } = await reader.read(); if (done) break; size += value.length; if (size > limit) throw new ForemanError('That file exceeds 200 KB.'); chunks.push(value); } }
  finally { await reader.cancel().catch(() => {}); }
  return Buffer.concat(chunks).toString('utf8');
}
async function get(url: string, accept?: string): Promise<Response> {
  let response: Response;
  try { response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(15000), headers: { 'user-agent': 'foreman', ...(accept ? { accept } : {}) } }); }
  catch { throw new ForemanError("That link couldn't be reached.", 502); }
  return response;
}
/**
 * Fetch a skill the owner pasted a link to, for them to read before anything is installed.
 * GitHub only: a folder that holds a SKILL.md, or the SKILL.md itself. Nothing is written here.
 */
export async function fetchSkill(input: any): Promise<{ name: string; content: string; source: string; other_files: string[] }> {
  let url: URL; try { url = new URL(String(input?.url ?? '').trim()); } catch { throw new ForemanError('Paste the full link to a skill on GitHub.'); }
  if (url.protocol !== 'https:' || !['github.com', 'raw.githubusercontent.com'].includes(url.hostname)) throw new ForemanError('Only links to github.com are supported for now.');
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  let owner: string, repo: string, ref: string, path: string[];
  if (url.hostname === 'github.com') {
    if (parts.length < 4 || !['tree', 'blob'].includes(parts[2])) throw new ForemanError("Open the skill's folder or its SKILL.md on GitHub and paste that link.");
    [owner, repo, , ref, ...path] = parts;
  } else { if (parts.length < 4) throw new ForemanError('That raw link is missing its file path.'); [owner, repo, ref, ...path] = parts; }
  if (path.at(-1)?.toLowerCase() !== 'skill.md') path.push('SKILL.md');
  if (path.some(part => part === '..' || part === '.')) throw new ForemanError('That link is not a valid path.');
  const enc = (items: string[]) => items.map(encodeURIComponent).join('/');
  const source = `https://raw.githubusercontent.com/${enc([owner, repo, ref])}/${enc(path)}`;
  const response = await get(source);
  if (!response.ok) throw new ForemanError(response.status === 404 ? 'There is no SKILL.md at that link. Paste the link to the folder that holds it.' : `GitHub answered ${response.status} for that link.`, 502);
  const content = await boundedText(response);
  if (content.length > LIMIT || content.includes('\0')) throw new ForemanError('That file is too large or is not text.');
  const folder = path.at(-2) ?? repo;
  const name = (content.match(/^---[\s\S]*?^name:\s*["']?([^\n"']+)["']?\s*$/m)?.[1] ?? folder).trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new ForemanError('That skill has no usable name.');
  // Best effort: which other files ship with it (scripts, references). They are never installed from here.
  let other_files: string[] = [];
  try {
    const listing = await get(`https://api.github.com/repos/${enc([owner, repo])}/contents/${enc(path.slice(0, -1))}?ref=${encodeURIComponent(ref)}`, 'application/vnd.github+json');
    if (listing.ok) other_files = ((await listing.json()) as any[]).filter(item => item?.name && item.name.toLowerCase() !== 'skill.md').map(item => item.type === 'dir' ? item.name + '/' : item.name);
  } catch { /* the listing is optional */ }
  return { name, content, source, other_files };
}

export interface Candidate { id: string; kind: 'skill' | 'agent'; name: string; description: string; content: string; source: string; path: string; other_files: string[]; cautions: string[] }
export function candidateCautions(content: string): string[] {
  const checks: [RegExp, string][] = [
    [/\b(?:bash|sh|zsh|python[\d.]*|node|npm|npx|pnpm|yarn|chmod|sudo)\s+|\bscripts?\/|\b(?:run|execute)\b[^\n]{0,80}\b(?:command|script|shell)\b/i, 'Asks to run shell commands or scripts.'],
    [/\b(?:curl|wget|fetch\s*\(|requests\.|https?:\/\/|network|download|upload)\b/i, 'Includes network calls or external links.'],
    [/\b(?:secrets?|tokens?|api[_ -]?keys?|credentials?|passwords?)\b|\.env\b|process\.env|\$\{?[A-Z][A-Z_]+/i, 'References secrets, tokens or environment files.'],
    [/\b(?:skip|bypass|disable|ignore)\b[^\n]{0,60}\b(?:checks?|tests?|verification|hooks?|safety)\b|--no-verify/i, 'Suggests skipping checks or verification.'],
    [/\bgit\s+push\b|\bpush\b[^\n]{0,40}\b(?:branch|main|master|remote|origin)\b/i, 'Includes instructions about pushing repository changes.'],
  ];
  return checks.filter(([pattern]) => pattern.test(content)).map(([, message]) => message);
}
/** A single recursive tree listing bounds discovery; only candidate text is downloaded. */
export async function fetchCandidates(input: any): Promise<{ candidates: Candidate[]; skipped: string[] }> {
  let url: URL; try { url = new URL(String(input?.url ?? '').trim()); } catch { throw new ForemanError('Paste a GitHub link.'); }
  if (url.protocol !== 'https:' || !['github.com', 'raw.githubusercontent.com'].includes(url.hostname) || url.username || url.password || url.port) throw new ForemanError('Only links to github.com are supported for now.');
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const [owner, repository] = parts, repo = repository?.replace(/\.git$/, '');
  if (!owner || !repo || parts.some(p => !p || p === '..' || p === '.' || /[\x00-\x1f\\]/.test(p))) throw new ForemanError('That link is not a valid GitHub path.');
  let ref: string, path: string;
  const enc = (s: string) => s.split('/').map(encodeURIComponent).join('/');
  const api = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  if (url.hostname === 'raw.githubusercontent.com') { ref = parts[2]; path = parts.slice(3).join('/'); }
  else if (parts.length === 2) {
    const response = await get(api, 'application/vnd.github+json');
    if (!response.ok) throw new ForemanError(`GitHub answered ${response.status} for that repository.`, 502);
    ref = JSON.parse(await boundedText(response)).default_branch; path = '';
  } else {
    if (!['tree', 'blob'].includes(parts[2])) throw new ForemanError('Paste a repository, folder or markdown file link on GitHub.');
    ref = parts[3]; path = parts.slice(4).join('/');
  }
  if (!ref) throw new ForemanError('That link is missing its branch.');
  const response = await get(`${api}/git/trees/${encodeURIComponent(ref)}?recursive=1`, 'application/vnd.github+json');
  if (!response.ok) throw new ForemanError(`GitHub answered ${response.status} for that link.`, 502);
  const listing = JSON.parse(await boundedText(response, 8 * 1024 * 1024));
  if (!Array.isArray(listing.tree)) throw new ForemanError('GitHub did not return a file listing.', 502);
  const skipped: string[] = listing.truncated ? ['GitHub truncated the repository listing; some candidates may be missing.'] : [];
  const candidates: Candidate[] = [], seen = new Set<string>();
  let attempts = 0; const deadline = Date.now() + 90000;
  const tree = listing.tree.filter((f: any) => f.type === 'blob' && (!path || f.path === path || f.path.startsWith(path + '/')));
  for (const file of tree) {
    const kind = /(?:^|\/)SKILL\.md$/.test(file.path) ? 'skill' : /(?:^|\/)agents\/(?:[^/]+\/)*[^/]+\.md$/.test(file.path) ? 'agent' : null;
    if (!kind) continue;
    if (file.mode && !/^100[0-7]{3}$/.test(file.mode)) { skipped.push(`${file.path}: not a regular file.`); continue; }
    if (file.size > LIMIT) { skipped.push(`${file.path}: exceeds 200 KB.`); continue; }
    if (attempts >= 60) { skipped.push(`${file.path}: limit of 60 candidates inspected reached.`); continue; }
    if (Date.now() >= deadline) { skipped.push(`${file.path}: discovery time limit reached.`); continue; }
    attempts++;
    const source = `https://raw.githubusercontent.com/${enc(owner)}/${enc(repo)}/${enc(ref)}/${enc(file.path)}`;
    try {
      const response = await get(source);
      if (!response.ok) { skipped.push(`${file.path}: GitHub answered ${response.status}.`); continue; }
      const content = await boundedText(response);
      if (content.includes('\0')) throw new Error('not a text file');
      const { header } = frontMatter(content);
      if (typeof header.name !== 'string' || !header.name.trim() || typeof header.description !== 'string' || !header.description.trim()) throw new Error('needs name and description front matter');
      const name = header.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      if (!name || name.length > 64) throw new Error('no usable name');
      const key = `${kind}:${name}`;
      if (seen.has(key)) { skipped.push(`${file.path}: duplicate ${kind} name ${name}.`); continue; }
      seen.add(key);
      const folder = file.path.slice(0, file.path.lastIndexOf('/') + 1);
      const other_files = kind === 'skill' ? listing.tree.filter((f: any) => f.path.startsWith(folder) && f.path !== file.path).map((f: any) => f.path.slice(folder.length)) : [];
      const cautions = candidateCautions(content);
      if (other_files.length) cautions.push('Companion files are not installed; these instructions may depend on them.');
      candidates.push({ id: key, kind, name, description: header.description, content, source, path: file.path, other_files, cautions });
    } catch (error) { skipped.push(`${file.path}: ${(error as Error).message}`); }
  }
  return { candidates, skipped };
}
