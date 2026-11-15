import { ForemanError } from '../core/index.ts';

const LIMIT = 200 * 1024;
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
  const content = await response.text();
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
