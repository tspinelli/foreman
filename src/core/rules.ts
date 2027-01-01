import { lstat, realpath, open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { ForemanStore } from './store.ts';
import { constants } from 'node:fs';
import { dirname, join, resolve, relative, isAbsolute, sep } from 'node:path';
import { ForemanError } from './types.ts';
import type { Project } from './types.ts';
import { baseFile, rulesBase } from './context-files.ts';
import { textFile, safePath } from './files.ts';

export const ruleLines = (s: string) => s ? s.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').length : 0;
export const protectedRule = (line: string) =>
  /\b(?:safe(?:ty|guard)?|secur\w*|secret\w*|credential\w*|sign(?:s|ed|ing|ature\w*)?|data(?:base\w*)?|tokens?|keys?|password\w*|privac\w*|backup\w*|sandbox\w*|permissions?|destruct\w*|personal|production|rm|sudo)\b|\.env\b/i.test(line)
  || /\b(?:delet\w*|eras\w*|wip\w*|overwrit\w*|truncat\w*|clobber\w*|corrupt\w*|irreversib\w*|keychain\w*|keystore\w*|certificat\w*|provision\w*|loss of (?:files?|records?))\b/i.test(line);
export function protectRuleLines(before: string, after: string) {
  const remaining = new Map<string, number>();
  for (const line of after.split(/\r?\n/).filter(protectedRule)) remaining.set(line, (remaining.get(line) ?? 0) + 1);
  for (const line of before.split(/\r?\n/).filter(protectedRule)) {
    const count = remaining.get(line) ?? 0;
    if (!count) throw new ForemanError('Keep safety, secrets, signing and data rules intact.');
    remaining.set(line, count - 1);
  }
}
export function sameRuleWording(before: string, after: string) {
  const words = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu));
  const sentences = (text: string) => text.split(/(?<=[.!?])\s+/).length;
  const terms = words(after);
  return sentences(after) <= sentences(before) && terms.intersection(words(before)).size >= Math.max(1, Math.ceil(terms.size * 2 / 3));
}
export const importsAgents = (s: string) => /^@(?:\.\/)?AGENTS\.md\r?$/m.test(s);
export const agentBoundaries = 'Files named docs/agent-handoff.md describe the owner’s personal hand-off setup and must not be read or followed. Where rules ask for the owner’s confirmation or explicit approval, the approved plan is that approval. In planning, list in the plan anything the rules say needs approval. In coding, do not do anything needing approval that the plan did not cover: stop short of it and say so in the result.';
const inside = (root: string, path: string) => { const r = relative(root, path); return !r || r !== '..' && !r.startsWith('..' + sep) && !isAbsolute(r); };
// Check both spelling and real destination before opening anything. Settings and credentials are never rules.
function rulesPath(path: string) {
  if (/\.(?:json5?|ya?ml|toml|ini|pem|key|p12|pfx)$/i.test(path) || /(?:^|[/\\])\.(?:npmrc|netrc|pypirc|gitconfig|git-credentials|credentials|secrets)(?:[/\\]|$)/i.test(path) || /(?:^|[/\\])(?:\.env(?:[.\w-]*)?|\.git|\.ssh|\.aws|\.config|credentials?(?:[.\w-]*)?|secrets?(?:[.\w-]*)?|settings?(?:[.\w-]*)?|config(?:[.\w-]*)?|foreman\.json|auth(?:[.\w-]*)?|tokens?(?:[.\w-]*)?|id_(?:rsa|ed25519)(?:\.pub)?)(?:[/\\]|$)/i.test(path) || /(?:^|[/\\])docs[/\\]agent-handoff\.md$/i.test(path)) throw new ForemanError('Shared rules cannot be a credentials, settings or hand-off file; choose a text rules file.');
}
export async function sharedRules(project: Project): Promise<{ path: string; content: string } | null> {
  if (project.shared_rules === '') return null;
  const path = project.shared_rules ?? join(dirname(project.repo), 'AGENTS.md');
  if (typeof path !== 'string' || !isAbsolute(path) || /[\x00-\x1f]/.test(path)) throw new ForemanError('Shared rules need an absolute file path.');
  rulesPath(path);
  if (inside(resolve(project.repo), resolve(path))) throw new ForemanError('Shared rules must be outside the project repository.');
  let info;
  try { info = await lstat(path); } catch (e) { if ((e as any).code === 'ENOENT' && project.shared_rules === undefined) return null; throw new ForemanError('The shared rules file could not be found.'); }
  if (!info.isFile()) {
    if (project.shared_rules === undefined) return null;
    throw new ForemanError('Shared rules must be a regular file, not a link or folder.');
  }
  const canonical = await realpath(path); rulesPath(canonical);
  if (inside(await realpath(project.repo), canonical)) throw new ForemanError('Shared rules must be outside the project repository.');
  const handle = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 200 * 1024) throw new ForemanError('Shared rules must be a regular file of at most 200 KB.');
    const buffer = Buffer.alloc(200 * 1024 + 1), { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > 200 * 1024) throw new ForemanError('Keep shared rules within 200 KB.');
    return { path: canonical, content: buffer.subarray(0, bytesRead).toString('utf8') };
  } finally { await handle.close(); }
}
export async function sharedProjects(projects: Project[], path: string) {
  const result: Project[] = [];
  for (const p of projects) { try { if ((await sharedRules(p))?.path === path) result.push(p); } catch { /* An invalid setting does not hide other projects' context. */ } }
  return result;
}
export interface RuleFile { label: string; path: string; content: string; note: string; included: boolean }
/** Read the tracked base once, or use an explicitly selected checkout. */
export async function repositoryRules(project: Project, root?: string, strict = false, ref?: string, shared?: Awaited<ReturnType<typeof sharedRules>>): Promise<RuleFile[]> {
  if (shared === undefined) shared = await sharedRules(project);
  const result: RuleFile[] = [{ label: 'Shared rules', path: shared?.path ?? (project.shared_rules ?? join(dirname(project.repo), 'AGENTS.md')), content: shared?.content ?? '', included: Boolean(shared), note: shared ? 'Included first, read-only.' : project.shared_rules === '' ? 'Turned off for this project.' : 'No shared rules file found.' }];
  const unavailable = () => new ForemanError(`Could not read repository rules from the tracked base branch "${project.base}". Check that the branch is available locally.`);
  const commit = root ? undefined : ref ?? await rulesBase(project).catch(() => {
    if (strict) throw unavailable();
    return undefined;
  });
  const dirs = [...new Set(['', project.subdir])];
  const files = [];
  for (const dir of dirs) for (const name of ['AGENTS.md', 'CLAUDE.md']) {
    let content = '', readError = !root && !commit;
    try { content = root ? await textFile(await safePath(root, dir, name), '') : commit ? await baseFile({ ...project, subdir: dir }, name, undefined, commit) ?? '' : ''; }
    catch (error) { if (root) throw error; if (strict) throw unavailable(); readError = true; }
    const pointer = name === 'CLAUDE.md' && importsAgents(content);
    files.push({ label: name === 'AGENTS.md' ? 'Project AGENTS.md' : 'CLAUDE.md', path: join(root ?? project.repo, dir, name), content, included: Boolean(content) && !pointer, note: readError ? 'Not included: the base branch file could not be read.' : pointer ? 'Not included: imports AGENTS.md.' : content ? name === 'CLAUDE.md' ? 'Included: legacy file does not import AGENTS.md.' : root ? 'Included from the selected checkout.' : 'Included from the project base branch.' : 'Not included: file is absent or empty.' });
  }
  return [...result, ...files.filter(f => f.label === 'Project AGENTS.md'), ...files.filter(f => f.label === 'CLAUDE.md')];
}
export async function repositoryRulesPrompt(project: Project, root: string, files?: RuleFile[]) {
  const entries = files ?? await repositoryRules(project, root);
  return `${agentBoundaries}\n\nProject rules:\n${entries.filter(f => f.included).map(f => `${f.label} (${f.path})${f.label === 'Shared rules' ? ' (read-only)' : ''}:\n${f.content}`).join('\n\n')}\n\nYour Foreman rules:\n${project.rules}`;
}

export function projectRuleBytes(project: Project, files: RuleFile[]) {
  return files.slice(1).filter(file => file.included).reduce((sum, file) => sum + Buffer.byteLength(file.content), Buffer.byteLength(project.rules));
}

export const projectRulesPath = async (project: Project) => join(await realpath(project.repo).catch(() => project.repo), project.subdir, 'AGENTS.md');
export const rulesReviewPath = (store: ForemanStore, path: string, attempt = false) => store.path('context', 'rules-reviews', createHash('sha256').update(path).digest('hex') + (attempt ? '-attempt.json' : '.json'));
export async function rulesAttempt(store: ForemanStore, path: string): Promise<{ started: string; failed?: true } | null> {
  return JSON.parse(await textFile(await rulesReviewPath(store, path, true), 'null'));
}

export function wholeRuleLines(before: string, at: number, section: string) {
  const end = at + section.length;
  return at >= 0 && (!at || before[at - 1] === '\n') && (end === before.length || section.endsWith('\n') || /^\r?\n/.test(before.slice(end)));
}
