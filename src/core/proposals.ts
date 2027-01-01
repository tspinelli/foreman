import { randomUUID } from 'node:crypto';
import { readdir, rm, open, lstat, readFile, chmod } from 'node:fs/promises';
import { join, relative, dirname, resolve } from 'node:path';
import { ForemanError } from './types.ts';
import type { ForemanStore } from './store.ts';
import { atomicWrite, textFile, withLock, missing, component, safePath } from './files.ts';
import { inspectSkill, inspectAgent, listSkills, managedEdit, managedRules, repoPath, skillName, passState, start, end } from './context.ts';
import { baseFile, rulesBase } from './context-files.ts';
import { constants } from 'node:fs';
import { importsAgents, projectRuleBytes, protectRuleLines, protectedRule, repositoryRules, sameRuleWording, sharedRules, sharedProjects, wholeRuleLines } from './rules.ts';
import { git } from './repositories.ts';
import { skillFiles, fileHash } from './skill-files.ts';
import type { SkillFile } from './skill-files.ts';
import type { EvidenceTask, PromptTokens, SuggestionMatch } from './suggestions.ts';
import { checkSuggestion, type ProposalInput, type TaskSummary } from './suggestions.ts';
import type { Project } from './types.ts';

export interface Proposal {
  id: string; project: string; kind: 'project-check' | 'rule-add' | 'rule-remove' | 'rules-file' | 'shared-rules-file' | 'agent-new' | 'agent-update' | 'agent-remove' | 'skill-new' | 'skill-update' | 'skill-remove' | 'skill-promote';
  title: string; why: string; path: string; before: string | null; after: string | null; created: string;
  status: 'open' | 'applying' | 'approved' | 'rejected' | 'closed'; task?: string; scope?: 'shared'; evidence?: string[]; files?: SkillFile[]; cautions?: string[];
  moved_rules?: string | { title: string; text: string }[];
  claude_link?: true;
  resolution?: string;
  refresh_of?: string;
  refreshed_by?: string;
  expected?: string; key?: string; evidence_tasks?: EvidenceTask[];
  match?: SuggestionMatch; prompt_tokens?: PromptTokens; decided?: string;
  reviewed_rules?: true;
}
type ProposalEvidence = Pick<Proposal, 'expected' | 'key' | 'evidence_tasks' | 'match' | 'prompt_tokens'>;
const proposalPath = (store: ForemanStore, p: Proposal) => store.path('projects', p.project, 'proposals', p.id + '.json');
async function ownProposals(store: ForemanStore, project: string): Promise<Proposal[]> {
  await store.getProject(project); const dir = await store.path('projects', project, 'proposals');
  let names: string[]; try { names = await readdir(dir); } catch (e) { if (missing(e)) return []; throw e; }
  const proposals = await Promise.all(names.filter(n => /^[a-f0-9-]+\.json$/.test(n)).map(async n => JSON.parse(await textFile(await store.path('projects', project, 'proposals', n))) as Proposal));
  return proposals.filter(p => (p.kind as string) !== 'context-list-off').sort((a, b) => Number(b.status === 'open') - Number(a.status === 'open') || b.created.localeCompare(a.created));
}
export async function listProposals(store: ForemanStore, project: string,
  readOwn = (id: string) => ownProposals(store, id)): Promise<Proposal[]> {
  const own = await readOwn(project), p = await store.getProject(project);
  let shared; try { shared = await sharedRules(p); } catch { return own; }
  if (!shared) return own;
  const combined = [...own];
  for (const other of await store.listProjects()) if (other.id !== project) {
    combined.push(...(await readOwn(other.id)).filter(p => p.kind === 'shared-rules-file' && p.path === shared.path));
  }
  return combined.sort((a, b) => Number(b.status === 'open') - Number(a.status === 'open') || b.created.localeCompare(a.created));
}
export function proposalReader(store: ForemanStore) {
  const reads = new Map<string, Promise<Proposal[]>>();
  return (project: string) => listProposals(store, project, id => {
    let pending = reads.get(id);
    if (!pending) reads.set(id, pending = ownProposals(store, id));
    return pending;
  });
}
export async function proposalFiles(store: ForemanStore, proposal: Proposal): Promise<SkillFile[]> {
  if (!proposal.files) return [];
  return JSON.parse(await textFile(await store.path('projects', proposal.project, 'proposals', proposal.id + '.files.json')));
}
export async function getProposal(store: ForemanStore, id: string): Promise<Proposal> {
  if (!/^[a-f0-9-]+$/.test(id)) throw new ForemanError('That proposal could not be found.', 404);
  for (const project of await store.listProjects()) { const p = (await ownProposals(store, project.id)).find(p => p.id === id); if (p) return p; }
  throw new ForemanError('That proposal could not be found.', 404);
}
export async function saveProposal(store: ForemanStore, proposal: Proposal) {
  proposal = { ...proposal, ...(proposal.files ? { files: proposal.files.map(({ base64, text, ...file }) => file) } : {}) };
  const path = await proposalPath(store, proposal); await atomicWrite(path, JSON.stringify(proposal, null, 2) + '\n');
  store.changes.emit('change', { path, project: proposal.project });
  store.changes.emit('proposal', proposal); return proposal;
}
export function protectMarkers(source: string, after: string) {
  const markers = (text: string) => text.match(/<!--\s*foreman:[\s\S]*?-->/g) ?? [];
  if (JSON.stringify(markers(source)) !== JSON.stringify(markers(after))) throw new ForemanError('Keep Foreman’s managed markers unchanged.');
  // Also refuse duplicates, reversed markers and partial marker text.
  if (after.includes('foreman:') && (markers(after).length !== 2 || markers(after)[0] !== start || markers(after)[1] !== end)) throw new ForemanError('Keep Foreman’s managed markers unchanged.');
}
function ownerOnlyRule(text: string) {
  return /must be observed|before acceptance|on a device|Try it[^.\n]*before|owner must approve/i.test(text);
}

function validateProjectCheck(command: string | null): asserts command is string {
  if (!command?.trim() || command.length > 2000 || /[\x00-\x1f\x7f\p{Cf}]/u.test(command)) {
    throw new ForemanError('Propose one project check command without control or invisible formatting characters.');
  }
}

/** The rules must fit the project budget once a new rule and its named cuts are in place. */
async function checkRuleBudget(project: Project, source: string, next: string, tree?: string) {
  const size = projectRuleBytes(project, await repositoryRules(project, tree, true));
  const growth = Buffer.byteLength(next) - Buffer.byteLength(source);
  // Applying a rule that is already there changes nothing.
  if (next !== source && size + growth > (project.rule_budget_kb?.project ?? 8) * 1024) {
    throw new ForemanError('The project rules do not have enough room for this rule.', 409);
  }
}

export async function proposeReviewedRule(store: ForemanStore, project: Project, item: ProposalInput & {
  check?: unknown; no_check?: unknown; make_room?: unknown;
}, summary: TaskSummary[], prior: Proposal[], reviewedSource: string, singleRulesChange = false) {
  if (typeof item.after !== 'string' || !item.after.trim() || /[\r\n]/.test(item.after.trim())) {
    throw new ForemanError('Send one new rule line.');
  }
  const path = join(project.subdir, 'AGENTS.md'), before = managedRules(reviewedSource);
  const revised = [before, item.after.trim()].filter(Boolean).join('\n');
  const verified = checkSuggestion({ ...item, after: revised }, summary, prior, before, path, project.rules);
  if (!verified || item.after.trim() !== verified.key) {
    throw new ForemanError('A new rule needs one instruction supported by three finished tasks.');
  }
  if (item.check != null) {
    const command = typeof item.check === 'string' ? item.check : null;
    return propose(store, project.id, { kind: 'project-check', title: item.title, why: item.why,
      after: command, evidence: verified.evidence, evidence_tasks: verified.evidence_tasks, expected: verified.expected });
  }
  if (typeof item.no_check !== 'string' || !item.no_check.trim()) {
    throw new ForemanError('Explain why an automatic check cannot enforce the rule.');
  }
  if (reviewedSource.split(/\r?\n/).includes(verified.key)) throw new ForemanError('That rule is already in the project rules.');
  let managed = before.split('\n');
  for (const edit of Array.isArray(item.make_room) ? item.make_room : []) {
    const line = edit?.line, replace = edit?.replace ?? '';
    if (typeof line !== 'string' || !line.trim() || typeof replace !== 'string' || /[\r\n]/.test(line + replace) ||
        /foreman:/i.test(line + replace) || protectedRule(line) || Buffer.byteLength(replace) >= Buffer.byteLength(line) ||
        replace && !sameRuleWording(line, replace) || managed.filter(row => row === line).length !== 1) {
      throw new ForemanError('Name an exact line in Foreman’s managed rules that can safely be removed or shortened.');
    }
    managed = managed.flatMap(row => row === line ? replace ? [replace] : [] : [row]);
  }
  const after = [managed.join('\n'), verified.key].filter(Boolean).join('\n');
  await checkRuleBudget(project, reviewedSource, managedEdit(reviewedSource, after));
  const retryRejected = prior.some(p => p.status === 'rejected' && p.kind === 'rule-add' && p.key === verified.key);
  return propose(store, project.id, { ...verified, kind: 'rule-add', title: item.title,
    why: item.why + ' No automatic check can enforce this. ' + item.no_check.trim().slice(0, 600), before, after, retryRejected,
    reviewed_rules: true, singleRulesChange });
}

export async function propose(store: ForemanStore, projectId: string, input: {
  kind: Proposal['kind']; name?: string; title: string; why: string; after: string | null; as_is?: boolean; project_only?: boolean;
  before?: string; evidence?: string[]; files?: SkillFile[]; cautions?: string[]; retryRejected?: boolean; singleRulesChange?: boolean;
} & ProposalEvidence & Pick<Proposal, 'reviewed_rules' | 'moved_rules'>): Promise<Proposal> {
  const project = await store.getProject(projectId);
  let path: string, before: string | null, scope: 'shared' | undefined;
  if (typeof input.title !== 'string' || typeof input.why !== 'string' || input.after !== null && typeof input.after !== 'string') throw new ForemanError('Send a title, reason and proposed content.');
  if (input.kind === 'project-check') {
    path = 'Project checks'; before = '';
    validateProjectCheck(input.after);
    if (project.checks.includes(input.after)) throw new ForemanError('Propose one new project check command.');
  } else if (input.kind === 'shared-rules-file') {
    const shared = await sharedRules(project);
    if (!shared) throw new ForemanError('This project has no shared rules file.');
    path = shared.path; before = shared.content;
    if (typeof input.after !== 'string' || Buffer.byteLength(input.after) > 200 * 1024) throw new ForemanError('Send shared rules as text of at most 200 KB.');
    protectMarkers(before, input.after);
  } else if (['rule-add', 'rule-remove'].includes(input.kind)) {
    path = join(project.subdir, 'AGENTS.md');
    const source = input.reviewed_rules ? await baseFile(project, 'AGENTS.md', undefined, await rulesBase(project)) ?? ''
      : await textFile(await repoPath(project, 'AGENTS.md'), '');
    before = managedRules(source);
    if (typeof input.after !== 'string') throw new ForemanError('Send managed rules as text.');
    managedEdit(source, input.after);
    if (input.kind === 'rule-add' && ownerOnlyRule(input.after)) input = { ...input,
      why: input.why + ' Flag: no agent step can satisfy this rule; it should be an owner check under "how to check it".' };
  } else if (input.kind === 'rules-file' || ['agent-new', 'agent-update', 'agent-remove'].includes(input.kind)) {
    if (input.kind === 'rules-file') {
      path = join(project.subdir, 'AGENTS.md'); before = await baseFile(project, 'AGENTS.md', undefined, await rulesBase(project));
      if (typeof input.after !== 'string') throw new ForemanError('Send the whole rules file as text.');
      protectMarkers(before ?? '', input.after);
    } else {
      component(input.name!, 'agent filename');
      const local = join('.claude/agents', input.name! + '.md'); path = join(project.subdir, local);
      before = await baseFile(project, local);
      if (input.kind === 'agent-new' ? before !== null : before === null) throw new ForemanError('The agent file changed; read it again.', 409);
      if (input.kind !== 'agent-remove') {
        if (typeof input.after !== 'string') throw new ForemanError('Send the agent file as text.');
        inspectAgent(input.after);
      }
    }
  } else {
    skillName(input.name!); path = join(project.subdir, '.claude/skills', input.name!, 'SKILL.md');
    const skills = await listSkills(store, project);
    const shared = !input.project_only && skills.find(s => s.name === input.name && s.scope === 'shared');
    if (shared) { scope = 'shared'; path = shared.path; }
    const localSkills = skills.filter(s => s.scope === 'project');
    const installed = localSkills.find(s => s.name === input.name);
    if (!shared) path = installed ? relative(project.repo, installed.path) : join(localSkills.length ? dirname(dirname(relative(project.repo, localSkills[0].path))) : join(project.subdir, '.claude/skills'), input.name!, 'SKILL.md');
    before = shared ? shared.content : await textFile(await repoPath(project, relative(resolve(project.repo, project.subdir), resolve(project.repo, path))), '\x00');
    if (before === '\x00') before = null;
    if (!['skill-new', 'skill-update', 'skill-remove', 'skill-promote'].includes(input.kind)) throw new ForemanError('Choose a valid proposal kind.');
    if (input.kind === 'skill-new' && before !== null || input.kind !== 'skill-new' && before === null) throw new ForemanError('The skill changed; read it again.', 409);
    if (input.after !== null) {
      const problems = input.as_is ? [] : inspectSkill(input.name!, input.after).problems; // the owner may add a skill written elsewhere as it is
      if (problems.length) throw new ForemanError(problems.join(' '));
    } else if (['skill-new', 'skill-update'].includes(input.kind)) throw new ForemanError('Send skill content.');
  }
  let files: SkillFile[] | undefined;
  if (input.files) {
    if (!['skill-new', 'skill-update'].includes(input.kind) || scope) throw new ForemanError('Companion files require a project skill proposal.');
    files = skillFiles(input.files.filter(f => !f.skipped));
    if (files.find(f => f.path === 'SKILL.md')?.text !== input.after) throw new ForemanError('The skill manifest does not match SKILL.md.');
    for (const file of files) {
      const full = await safePath(project.repo, dirname(path), file.path);
      try { const info = await lstat(full); if (!info.isFile()) throw new ForemanError('A companion target is not a regular file.'); file.before_sha256 = fileHash(await readFile(full)); file.before_mode = info.mode & 0o111 ? 0o755 : 0o644; }
      catch (error) { if (!missing(error)) throw error; file.before_sha256 = null; }
    }
  }
  if (input.moved_rules !== undefined) {
    const legacy = typeof input.moved_rules === 'string';
    const sections = legacy ? [{ text: input.moved_rules as string, title: input.title }] : input.moved_rules;
    const source = before ?? '';
    let boundary = source.length;
    if (!['rules-file', 'shared-rules-file'].includes(input.kind) || typeof input.after !== 'string' || !Array.isArray(sections) || !sections.length ||
        !sections.every(section => typeof section?.text === 'string' && typeof section.title === 'string' && section.title.trim())) {
      throw new ForemanError('Each move must preserve an exact rules section in its own note.');
    }
    for (const { text, at } of sections.map(({ text }) => ({ text, at: source.indexOf(text) })).sort((a, b) => b.at - a.at)) {
      if (!text.trim() || /foreman:/i.test(text) || text.split(/\r?\n/).some(protectedRule) || !wholeRuleLines(source, at, text) ||
          at + text.length > boundary || source.indexOf(text, at + 1) >= 0 || input.after.includes(text) ||
          legacy && input.after !== source.slice(0, at) + source.slice(at + text.length)) {
        throw new ForemanError('Each move must preserve an exact rules section in its own note.');
      }
      boundary = at;
    }
  }
  const after = ['skill-remove', 'skill-promote', 'agent-remove'].includes(input.kind) ? null : input.after;
  if (input.reviewed_rules) protectRuleLines(before ?? '', after ?? '');
  if (input.before !== undefined && input.before !== (before ?? '')) throw new ForemanError('The rules changed during the review; run it again.', 409);
  if (before === after && (!files || files.every(f => f.before_sha256 === f.sha256 && f.before_mode === f.mode))) throw new ForemanError('There is no change to propose.', 409);
  return withLock(input.kind === 'shared-rules-file' ? store.root + '/shared-rules/' + path : store.root + '/propose/' + projectId, async () => {
    // Including approved items avoids duplicates when the owner's local base has not fetched yet.
    const prior = await listProposals(store, projectId);
    if (input.singleRulesChange && prior.some(p => p.path === path && ['open', 'applying'].includes(p.status))) {
      throw new ForemanError('This rules file already has a change waiting or being applied.', 409);
    }
    const previous = prior.find(p => (!input.retryRejected || p.status !== 'rejected')
      && (!input.reviewed_rules || p.reviewed_rules && p.status !== 'closed')
      && (!input.singleRulesChange || (p.before ?? '') === (before ?? ''))
      && p.kind === input.kind && p.path === path && p.after === after && JSON.stringify(p.moved_rules) === JSON.stringify(input.moved_rules) && JSON.stringify(p.files?.map(({ path, sha256, mode }) => ({ path, sha256, mode })))
      === JSON.stringify(files?.map(({ path, sha256, mode }) => ({ path, sha256, mode }))));
    if (previous) return previous;
    const id = randomUUID();
    if (files) await atomicWrite(await store.path('projects', projectId, 'proposals', id + '.files.json'), JSON.stringify(files));
    const { expected, key, evidence_tasks, match, prompt_tokens } = input;
    return saveProposal(store, { id, project: projectId, kind: input.kind, title: input.title, why: input.why, path, before, after,
      created: new Date().toISOString(), status: 'open', moved_rules: input.moved_rules, expected, key, evidence_tasks, match, prompt_tokens,
      reviewed_rules: input.reviewed_rules,
      ...(files ? { files: files.map(({ base64, text, ...file }) => file) } : {}), ...(input.cautions ? { cautions: input.cautions } : {}),
      ...(input.evidence ? { evidence: input.evidence } : {}), ...(scope ? { scope } : {}) });
  });
}
export async function editSkill(store: ForemanStore, projectId: string, name: string, content: string, source?: string) {
  skillName(name); if (typeof content !== 'string') throw new ForemanError('Send skill content.');
  const problems = inspectSkill(name, content).problems; if (problems.length && !source) throw new ForemanError(problems.join(' '));
  const project = await store.getProject(projectId), skill = (await listSkills(store, project)).find(s => s.name === name);
  if (skill?.scope === 'shared' && !source) {
    await atomicWrite(await store.path('skills', name, 'SKILL.md'), content);
    store.changes.emit('change', { path: store.root + '/skills/' + name });
    return { skill: { name, scope: 'shared', content } };
  }
  return { proposal: await propose(store, projectId, { kind: skill ? 'skill-update' : 'skill-new', name, title: `${skill ? 'Update' : 'Add'} ${name}`, why: source ? `You added this from ${source}.${problems.length ? ` It does not follow Foreman's usual skill layout: ${problems.join(' ')}` : ''}` : 'Owner edit.', after: content, as_is: Boolean(source) }) };
}
export async function enableSkill(store: ForemanStore, id: string, name: string, enabled: boolean) {
  if (typeof enabled !== 'boolean') throw new ForemanError('Send enabled as true or false.');
  skillName(name);
  return withLock(store.root + '/project-input', async () => {
    const project = await store.getProject(id); if (!(await listSkills(store, project)).some(s => s.name === name)) throw new ForemanError('That skill could not be found.', 404);
    const disabled = new Set(project.disabled_skills ?? []); if (enabled) disabled.delete(name); else disabled.add(name);
    await store.writeProject({ ...project, disabled_skills: [...disabled] }); return { enabled };
  });
}
export async function requestImprovement(store: ForemanStore, id: string) {
  await store.getProject(id); const path = await store.path('projects', id, 'improvement.json');
  return withLock(path, async () => {
    const state = await passState(store, id); if (state.pending && !state.error) throw new ForemanError('An improvement pass is already queued or running.', 409);
    await atomicWrite(path, JSON.stringify({ ...state, pending: true, error: undefined, retry_after: undefined }, null, 2));
    store.changes.emit('change', { path, project: id }); return { started: true };
  });
}
async function saveMovedRules(store: ForemanStore, proposal: Proposal, users: string[]) {
  if (!proposal.moved_rules) return;
  const sections = typeof proposal.moved_rules === 'string' ? [{ title: proposal.title, text: proposal.moved_rules }] : proposal.moved_rules;
  for (const [index, section] of sections.entries()) {
    const file = `rules-${proposal.id}${sections.length > 1 ? '-' + (index + 1) : ''}.md`;
    const description = section.title.replace(/\s+/g, ' ').slice(0, 180);
    const content = `---\ndescription: ${JSON.stringify(description)}\n---\n\n${section.text}`;
    for (const project of users) {
      const existing = await textFile(await store.path('projects', project, 'notes', file), '');
      if (existing !== content) await store.writeNote(project, file, content, '');
    }
  }
}

export async function decideProposal(store: ForemanStore, id: string, approve: boolean) {
  return withLock(store.root + '/proposal/' + id, async () => {
    const proposal = await getProposal(store, id);
    if (proposal.status !== 'open') throw new ForemanError('That proposal has already been decided.', 409);
    if (!approve) return saveProposal(store, { ...proposal, status: 'rejected', decided: new Date().toISOString() });
    if (proposal.kind === 'project-check') {
      validateProjectCheck(proposal.after);
      await store.addProjectCheck(proposal.project, proposal.after);
      return saveProposal(store, { ...proposal, status: 'approved' });
    }
    if (proposal.kind === 'shared-rules-file') {
      return withLock(store.root + '/shared-rules/' + proposal.path, async () => {
        try { await applySharedRules(store, proposal); }
        catch (error) {
          if (error instanceof ForemanError) throw error;
          throw new ForemanError(`Shared rules could not be saved: ${String((error as any).stderr || (error as Error).message).trim()}`, 409);
        }
        return saveProposal(store, { ...proposal, status: 'approved' });
      });
    }
    if (proposal.scope === 'shared') {
      const name = proposal.path.split('/').at(-2)!; skillName(name);
      const path = await store.path('skills', name, 'SKILL.md');
      if (await textFile(path) !== proposal.before) throw new ForemanError('The shared skill changed since this proposal.', 409);
      if (proposal.after === null) await rm(path); else await atomicWrite(path, proposal.after);
      return saveProposal(store, { ...proposal, status: 'approved' });
    }
    if (proposal.kind === 'skill-promote') {
      const project = await store.getProject(proposal.project), local = proposal.path.slice(project.subdir ? project.subdir.length + 1 : 0);
      const content = await textFile(await repoPath(project, local));
      if (content !== proposal.before) throw new ForemanError('The skill changed since this proposal.', 409);
      const name = proposal.path.split('/').at(-2)!;
      const shared = await store.path('skills', name, 'SKILL.md'), existing = await textFile(shared, '\x00');
      if (existing !== '\x00' && existing !== content) throw new ForemanError('A different shared skill already uses that name.', 409);
      await atomicWrite(shared, content);
      return saveProposal(store, { ...proposal, status: 'approved' });
    }
    await saveMovedRules(store, proposal, [proposal.project]);
    const task = await store.createTask(proposal.project, { title: proposal.title, request: proposal.why, proposal_id: id });
    // Born in landing with its proposal metadata, so no coding run can race approval.
    return saveProposal(store, { ...proposal, status: 'applying', task: task.id, ...(proposal.kind.startsWith('rule-') ? { claude_link: true } : {}) });
  });
}
export async function approveProposals(store: ForemanStore, project: string, ids: string[]) {
  const visible = new Map((await listProposals(store, project)).map(p => [p.id, p]));
  const selected = [...new Set(ids)];
  if (selected.some(id => !visible.has(id))) throw new ForemanError('A selected change could not be found in this project.', 404);
  if (selected.some(id => visible.get(id)?.kind === 'project-check')) throw new ForemanError('Review and approve each project check on its own.');
  const proposals: Proposal[] = [], left_open: string[] = [], repo: string[] = [];
  const sharedPaths = new Set<string>();
  for (const id of selected) {
    const p = visible.get(id)!;
    if (p.status !== 'open') continue;
    if (p.kind === 'shared-rules-file' || p.scope === 'shared' || p.kind === 'skill-promote') {
      if (sharedPaths.has(p.path)) { left_open.push(p.title); continue; }
      proposals.push(await decideProposal(store, id, true));
      sharedPaths.add(p.path);
    } else repo.push(id);
  }
  const locks = [...repo].sort();
  async function queue(index: number): Promise<void> {
    if (index < locks.length) return withLock(store.root + '/proposal/' + locks[index], () => queue(index + 1));
    const batch: Proposal[] = [];
    for (const id of repo) {
      const p = await getProposal(store, id);
      if (p.status !== 'open') continue;
      batch.push(p);
    }
    if (!batch.length) return;
    for (const proposal of batch) await saveMovedRules(store, proposal, [project]);
    const task = await store.createTask(project, batch.length === 1
      ? { title: batch[0].title, request: batch[0].why, proposal_id: batch[0].id }
      : { title: `Apply ${batch.length} approved context changes`, request: batch.map(p => p.title + '\n' + p.why).join('\n\n'), proposal_ids: batch.map(p => p.id) });
    for (const p of batch) proposals.push(await saveProposal(store, { ...p, status: 'applying', task: task.id, ...(p.kind.startsWith('rule-') ? { claude_link: true } : {}) }));
  }
  if (repo.length === 1) proposals.push(await decideProposal(store, repo[0], true));
  else if (repo.length) await queue(0);
  return { proposals, left_open };
}
/** The sole external write: the selected shared file, with no checkout or network commands. */
async function applySharedRules(store: ForemanStore, proposal: Proposal) {
  const users = await sharedProjects(await store.listProjects(), proposal.path);
  if (!users.length) throw new ForemanError('No project uses this shared rules file now.', 409);
  const shared = await sharedRules(users[0]);
  if (!shared || shared.path !== proposal.path || shared.content !== proposal.before) throw new ForemanError('The shared rules file changed since this proposal.', 409);
  if (typeof proposal.after !== 'string' || Buffer.byteLength(proposal.after) > 200 * 1024) throw new ForemanError('Keep shared rules within 200 KB.');
  protectMarkers(shared.content, proposal.after);
  if (proposal.reviewed_rules) protectRuleLines(shared.content, proposal.after);
  const folder = dirname(shared.path);
  let repo: string | null = null;
  try { repo = await git(folder, 'rev-parse', '--show-toplevel'); }
  catch (error) { if (!/not a git repository/i.test(String((error as any).stderr))) throw new ForemanError(`Cannot check the shared rules repository: ${(error as any).stderr || (error as Error).message}`, 409); }
  const file = repo ? relative(repo, shared.path) : '';
  if (repo) {
    if (await git(repo, '--literal-pathspecs', 'status', '--porcelain', '--', file)) throw new ForemanError('The shared rules file has uncommitted changes. Commit or discard them yourself, then try again.', 409);
    try { await git(repo, '--literal-pathspecs', 'ls-files', '--error-unmatch', '--', file); }
    catch { throw new ForemanError('The shared rules file is not tracked by git. Add and commit it yourself first.', 409); }
  }
  const handle = await open(shared.path, constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat(), pathInfo = await lstat(shared.path);
    const bytes = Buffer.alloc(200 * 1024 + 1), { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (info.ino !== pathInfo.ino || info.dev !== pathInfo.dev || bytes.subarray(0, bytesRead).toString('utf8') !== proposal.before) throw new ForemanError('The shared rules file changed since this proposal.', 409);
    // Positional writes keep this operation confined to the already validated regular file.
    const replace = async (content: string) => {
      const bytes = Buffer.from(content); let offset = 0;
      while (offset < bytes.length) offset += (await handle.write(bytes, offset, bytes.length - offset, offset)).bytesWritten;
      await handle.truncate(bytes.length); await handle.sync();
    };
    await saveMovedRules(store, proposal, users.map(p => p.id));
    await replace(proposal.after);
    if (repo) {
      try { await git(repo, '-c', 'core.hooksPath=/dev/null', '--literal-pathspecs', 'commit', '--only', '-m', 'Update shared agent rules (via Foreman)', '--', file); }
      catch (error) {
        // Keep the proposal retryable after an identity, signing or index-lock refusal.
        if (await textFile(shared.path) === proposal.after) await replace(proposal.before!);
        throw new ForemanError(`Shared rules commit was refused: ${String((error as any).stderr || (error as Error).message).trim()}`, 409);
      }
    }
  } finally { await handle.close(); }
}
export function rebaseRules(before: string, after: string, now: string): string | null {
  const lines = (text: string) => text ? text.split('\n') : [];
  const original = lines(before), proposed = lines(after.replace(/\r\n/g, '\n').replace(/\n$/, '')), current = lines(now);
  const removed = original.filter(line => !proposed.includes(line));
  if (removed.some(line => !current.includes(line))) return null;
  const merged = current.filter(line => !removed.includes(line));
  for (const line of proposed) {
    if (!original.includes(line) && !merged.includes(line)) merged.push(line);
  }
  return merged.join('\n');
}
export function proposalText(proposal: Proposal, source: string | null) {
  return proposal.kind.startsWith('rule-') ? managedRules(source ?? '') : source;
}

export class StaleProposal extends ForemanError {
  readonly current: string | null;
  readonly changedPath: string;

  constructor(current: string | null, changedPath: string, message: string) {
    super(message, 409);
    this.current = current;
    this.changedPath = changedPath;
  }
}

/** Called by the landing worker after making its isolated branch. No agent edits are involved. */
export async function applyProposalFile(store: ForemanStore, proposal: Proposal, tree: string) {
  const project = await store.getProject(proposal.project);
  const local = proposal.path.slice(project.subdir ? project.subdir.length + 1 : 0);
  const path = await repoPath(project, local, tree);
  if (proposal.files) {
    const saved = await proposalFiles(store, proposal), files = skillFiles(saved);
    const identity = (files: SkillFile[]) => files.map(({ path, sha256, bytes, mode, before_sha256, before_mode }) => ({ path, sha256, bytes, mode, before_sha256, before_mode }));
    if (JSON.stringify(identity(saved)) !== JSON.stringify(identity(proposal.files))) throw new ForemanError('The approved companion manifest changed. Review a new proposal.', 409);
    if (files.find(f => f.path === 'SKILL.md')?.text !== proposal.after) throw new ForemanError('The approved skill manifest does not match SKILL.md.');
    const targets = [];
    for (const file of files) {
      const full = await safePath(tree, dirname(proposal.path), file.path), before = saved.find(f => f.path === file.path)!;
      let hash: string | null = null, mode = 0o644;
      try { const info = await lstat(full); if (!info.isFile()) throw new ForemanError('A companion target is not a regular file.'); hash = fileHash(await readFile(full)); mode = info.mode & 0o111 ? 0o755 : 0o644; }
      catch (error) { if (!missing(error)) throw error; }
      if (!(hash === before.before_sha256 && (hash === null || mode === before.before_mode)) && !(hash === file.sha256 && mode === file.mode)) throw new StaleProposal(null, join(dirname(proposal.path), file.path), 'A companion file changed since this proposal.');
      targets.push({ full, file });
    }
    for (const { full, file } of targets) { await atomicWrite(full, Buffer.from(file.base64!, 'base64')); await chmod(full, file.mode); }
    return;
  }
  const source = await textFile(path, '\x00');
  const current = source === '\x00' ? null : source;
  if (proposal.kind.startsWith('rule-')) {
    const claude = await repoPath(project, 'CLAUDE.md', tree);
    const claudeSource = await textFile(claude, '\x00');
    const needsLink = claudeSource !== '\x00' && !importsAgents(claudeSource);
    if (needsLink && !proposal.claude_link) throw new ForemanError('Existing CLAUDE.md does not reference AGENTS.md. Both files were left alone. Cancel this task, then approve the suggestion again so Foreman can add an @AGENTS.md line to CLAUDE.md, or add that line yourself and retry.', 409);
    const now = managedRules(current ?? '');
    const merged = now === proposal.before || now === proposal.after ? proposal.after : rebaseRules(proposal.before!, proposal.after!, now);
    if (merged === null) throw new StaleProposal(now, proposal.path, 'The managed rules changed since this proposal.');
    if (proposal.reviewed_rules) protectRuleLines(now, merged);
    const next = managedEdit(current ?? '', merged);
    if (proposal.reviewed_rules && proposal.kind === 'rule-add') await checkRuleBudget(project, current ?? '', next, tree);
    await atomicWrite(path, next);
    if (claudeSource === '\x00') await atomicWrite(claude, '@AGENTS.md\n');
    else if (needsLink) {
      const newline = claudeSource.endsWith('\r\n') ? '\r\n' : '\n';
      const separator = !claudeSource ? '' : claudeSource.endsWith(newline) ? newline : newline + newline;
      await atomicWrite(claude, claudeSource + separator + '@AGENTS.md' + newline);
    }
  } else {
    if (current !== proposal.before && current !== proposal.after) throw new StaleProposal(current, proposal.path, 'The file changed since this proposal.');
    if (proposal.kind === 'rules-file') protectMarkers(current ?? '', proposal.after!);
    if (proposal.reviewed_rules) protectRuleLines(current ?? '', proposal.after ?? '');
    if (proposal.after === null) await rm(path, { force: true }); else await atomicWrite(path, proposal.after);
  }
}
