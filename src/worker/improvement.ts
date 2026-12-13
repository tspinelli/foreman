import { taskNote } from '../core/topic-notes.ts';
import { recordMapUsage } from '../core/map-usage.ts';
import type { BuildRelease } from './build-queue.ts';
import { withHeavy, weight } from './machine.ts';
import { withheldPaths } from '../core/secrets.ts';
import { removeCopy, temporaryCopy } from './cleanup.ts';
import { sharedRules, agentBoundaries } from '../core/rules.ts';
import { fileURLToPath } from 'node:url';
import { proposeStuckFixes, proposeLaneTightening } from '../server/rework.ts';
import { mkdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ForemanStore } from '../core/store.ts';
import type { Project, RunReceipt } from '../core/types.ts';
import { atomicWrite, textFile, jsonLines, withLock } from '../core/files.ts';
import { lastJson } from './index.ts';
import { contextSizes, contextIndex, listSkills, listAgents, managedRules, passState, projectContext, prepareSkills, repoPath } from '../core/context.ts';
import { propose, listProposals } from '../core/proposals.ts';
import { checkSuggestion, flaggedRemoval, flaggedRemovals, suggestionHistory, suggestionImpact, suggestionKinds } from '../core/suggestions.ts';
import { oneShotRule } from './providers.ts';
import { runAgent } from './runner.ts';
import { detectSkillsUsed } from '../core/skill-usage.ts';
import { baseHead, git, workdir } from './git.ts';
import { proposeSizeTidies } from './size-tidy.ts';

/** One ordinary plan-model run per project; the repository is read-only to the agent. */
export class ImprovementRunner {
  store: ForemanStore;
  active = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  #next = 0;
  #stuckNext = 0;
  constructor(store: ForemanStore) { this.store = store; }
  wake() { this.#next = 0; }
  async stop() { for (const job of this.active.values()) job.controller.abort(); await Promise.allSettled([...this.active.values()].map(j => j.promise)); }
  async pump(capacity: number) {
    if (Date.now() < this.#next || capacity <= this.active.size) return;
    this.#next = Date.now() + 60000;
    const projects = await this.store.listProjects();
    if (Date.now() >= this.#stuckNext) {
      this.#stuckNext = Date.now() + 3600000;
      const root = await realpath(fileURLToPath(new URL('../../', import.meta.url)));
      for (const project of projects) {
        if (await realpath(project.repo).catch(() => undefined) === root) {
          await proposeStuckFixes(this.store, project.id);
          await proposeLaneTightening(this.store, project.id);
          await proposeSizeTidies(this.store, project).catch(error => {
            this.store.changes.emit('warning', `File size upkeep for ${project.name} will retry: ${String(error.message).slice(0, 200)}`);
          });
          break;
        }
      }
    }
    for (const project of projects) {
      if (capacity <= this.active.size) break;
      if (this.active.has(project.id)) continue;
      const state = await passState(this.store, project.id);
      if (state.retry_after > Date.now()) continue;
      const context = await projectContext(this.store, project.id);
      if (!state.pending && !context.next_pass_reason) continue;
      const controller = new AbortController();
      const job = { controller, promise: Promise.resolve() };
      this.active.set(project.id, job);
      job.promise = withHeavy(this.store, 'improvement', 'improvement pass for ' + project.name, controller.signal, slot => this.#run(project, controller.signal, slot)).catch(async error => {
        const path = await this.store.path('projects', project.id, 'improvement.json');
        await withLock(path, async () => {
          const latest = await passState(this.store, project.id);
          await atomicWrite(path, JSON.stringify({ ...latest, pending: true, running: false, last_finished: new Date().toISOString(), last_result: `Review stopped: ${String(error.message).slice(0, 300)}`, retry_after: Date.now() + 3600000, error: String(error.message).slice(0, 300) }, null, 2));
        });
        this.store.changes.emit('warning', `Improvement for ${project.name} will retry: ${String(error.message).slice(0, 200)}`);
      }).finally(() => { this.active.delete(project.id); });
    }
  }
  async #run(project: Project, parentSignal: AbortSignal, slot: BuildRelease) {
    const store = this.store, settings = await store.readSettings(), rule = await oneShotRule(store, settings, project, 'plan');
    const signal = AbortSignal.any([parentSignal, AbortSignal.timeout(Math.min(settings.budget.minutes, 10) * 60000)]);
    const path = await store.path('projects', project.id, 'improvement.json'), state = await passState(store, project.id), started = new Date().toISOString();
    await withLock(path, async () => { await atomicWrite(path, JSON.stringify({ ...state, pending: true, running: true, last_started: started, error: undefined, retry_after: undefined }, null, 2)); });
    const lessons = jsonLines<any>(await textFile(await store.path('projects', project.id, 'lessons.jsonl'), ''));
    const since = lessons.slice(state.lesson_count ?? 0);
    const notes = await store.listNotes(project.id, false), skills = await listSkills(store, project), agents = await listAgents(project);
    const prior = await listProposals(store, project.id);
    const history = await suggestionHistory(store, project.id, lessons, prior);
    const impact = await suggestionImpact(store, project.id, prior, history);
    const removals = flaggedRemovals(prior, impact);
    const managedBefore = managedRules(await textFile(await repoPath(project, 'AGENTS.md'), ''));
    const ownerRules = 'rules' in project && typeof project.rules === 'string' ? project.rules : '';
    const runDir = await store.path('projects', project.id, 'improvements', randomUUID()); await mkdir(runDir, { recursive: true });
    const tree = await temporaryCopy(store, project, 'improvement');
    // A clean, detached tree also protects against agents accidentally changing the owner's checkout.
    try {
      await git(project.repo, ['worktree', 'add', '--detach', tree, await baseHead(project.repo, signal, project.base)], signal);
      await prepareSkills(store, project, tree);
      const shared = await sharedRules(project);
      const index = await contextIndex(store, project, tree, true, undefined, false, []);
      const managed = index.slice(index.indexOf('\n') + 1).split(/\n\n(?:Notes|Skills) index/)[0];
      const prompt = `FOREMAN_STEP: improve
Use the plan model to review project context READ ONLY. Smallest change that works: surgical edits, no rewrites or unrelated work. Never push, merge, deploy, install dependencies, read credentials or edit files. Use the Skills index and read relevant notes in ${join(store.root, 'projects', project.id, 'notes')}. Return STRICT JSON only:
{"notes":[{"file":"existing-or-new.md","content":"full revised note or null to delete"}],
"proposals":[{"kind":"rule-add|rule-remove|skill-new|skill-update|skill-remove|skill-promote|agent-new|agent-update|agent-remove",
"name":"skill name or agent filename without .md, when applicable","title":"plain title","why":"which lessons, in plain words","tasks":["task-id"],"after":"complete managed rules, SKILL.md or agent file, or null for skill/agent removal or promotion",
"expected":"what should change","procedure":"short procedure name for skill-new","defect_class":"one sentence for agent-new","look_at":["file, folder or symbol for agent-new"]}]}
Deduplicate, correct, merge or remove notes. Keep note bodies out of rules. Propose at most five items. Prefer no proposal when evidence is weak.
For each new rule, skill or reviewer, cite finished tasks from the summary below that back its exact subject. Fill expected. Repeat a rejected suggestion only with newer supporting finished work. Omit role or expertise claims, including language and seniority personas.
For rule-add, cite at least two tasks with a correction or blocking review signal about the same project convention. Give an actionable instruction. Send the entire revised managed block without markers, preserving existing lines. The block including markers has a 60-line limit.
${!managedBefore && ownerRules ? 'The managed block is empty. Project rules below are owner instructions. Do not copy them into the block.' : ''}
Put rules that need the owner's eyes, a device, a release or approval under owner checks. Write other rules an agent step can satisfy.
For skill-new, cite at least two tasks that repeat the same named procedure. Give at least three numbered steps including an exact command, path or symbol. The skill needs a third-person description of when to use it (at most 1024 chars), a goal, steps with a default, gotchas and verification (at most 200 lines).
For agent-new, cite at least three tasks with a blocking finding, fix round, Fix again or send-back about the named defect or a look_at location. Repeat the defect class verbatim in the brief, name a look_at location and give two concrete checks starting with action verbs.
Give the agent a description and use its filename without .md as the front matter name.
Use new lessons, including overruled findings, for upkeep. A skill quality fix needs no recurrence. Promote only if a second project needs the skill. Do not repeat rejected upkeep. For flagged removals below, propose removing the named skill/agent or only the listed rule lines, without needing new lessons.

${agentBoundaries}

Shared rules (read-only; do not propose rules this file already covers):
${shared?.content ?? '(none)'}

${index}

Skill checks: ${JSON.stringify(skills.map(s => ({ name: s.name, scope: s.scope, problems: s.problems })))}
Agents: ${JSON.stringify(agents.map(({ id, name, description, path }) => ({ id, name, description, path })))}. You may propose editing or removing an agent file when repeated lessons support it. Preserve valid name and description front matter when editing.
Lessons since last pass:
${since.map(l => JSON.stringify(l)).join('\n')}
Recent finished tasks from this project (evidence for new suggestions only):
${JSON.stringify(history.summary)}
Adopted suggestion outcomes (fix rounds, send-backs and reopened tasks per matching task):
${JSON.stringify(impact.map(row => ({ ...row, title: prior.find(p => p.id === row.id)?.title })))}
Flagged removals:
${JSON.stringify(removals)}
Previous proposals (including rejections): ${JSON.stringify(prior.map(({ id, kind, title, why, path, status }) => ({ id, kind, title, why, path, status, file: join(store.root, 'projects', project.id, 'proposals', id + '.json') })))}
Other projects' skill needs: ${JSON.stringify(await Promise.all((await store.listProjects()).filter(p => p.id !== project.id).map(async p => ({ project: p.id, skills: (await listSkills(store, p)).map(s => ({ name: s.name, description: s.description })) }))))}
`;
      await atomicWrite(join(runDir, 'prompt.md'), prompt);
      const budgetController = new AbortController();
      const result = await runAgent({ ...rule, costStore: store, costProject: project.id, background: weight('improvement').background, slot, withheld: withheldPaths(project), readonly: true, readDirectories: [join(store.root, 'projects', project.id, 'notes')], executable: settings.worker?.executables?.[rule.agent], cwd: await workdir(tree, project.subdir), prompt, transcript: join(runDir, 'transcript.jsonl'), signal: AbortSignal.any([signal, budgetController.signal]), onEvent: parser => { if (parser.tokens.input + parser.tokens.output >= settings.budget.tokens) budgetController.abort(new Error('Improvement reached its token budget.')); } });
      const transcript = await textFile(join(runDir, 'transcript.jsonl'), '');
      const receipt: RunReceipt = { ...recordMapUsage({ prompt, transcript }), context_bytes: contextSizes(shared?.content ?? '', [managed], index), run: 1, ...rule, step: 'plan', started, ended: new Date().toISOString(), exit: result.exit, tokens: result.parser.tokens, commits: [], session_id: result.parser.sessionId, skills_used: detectSkillsUsed(transcript) };
      await atomicWrite(join(runDir, 'receipt.json'), JSON.stringify(receipt, null, 2));
      await store.appendUsage({ ...receipt, project: project.id, task: 'improvement-' + runDir.split('/').at(-1) });
      if (signal.aborted || budgetController.signal.aborted) throw new Error('Improvement pass reached its budget or was stopped.');
      if (result.exit || result.parser.error || result.parser.pause) throw new Error(result.parser.error || 'The plan model could not finish the improvement pass.');
      const value = lastJson(result.parser.final);
      if (!value) throw new Error('The improvement agent did not return JSON.');
      if (!Array.isArray(value.notes) || !Array.isArray(value.proposals)) throw new Error('The improvement agent did not return notes and proposals.');
      const latestProposals = value.proposals.length ? await listProposals(store, project.id) : prior;
      let count = 0, proposed = 0, changedNotes = 0;
      for (const item of value.proposals) {
        if (count >= 5) break;
        if (!item || typeof item.kind !== 'string' || !Array.isArray(item.tasks) || typeof item.title !== 'string' || typeof item.why !== 'string' || !item.why.trim()) continue;
        const { kind, name, title, why, after } = item;
        const input = { kind, name, title, why, after };
        const newSuggestion = suggestionKinds.some(k => k === kind);
        const target = kind === 'rule-add' ? join(project.subdir, 'AGENTS.md') : kind === 'agent-new'
          ? join(project.subdir, '.claude/agents', String(name) + '.md') : join(project.subdir, '.claude/skills', String(name), 'SKILL.md');
        const verified = newSuggestion && checkSuggestion(item, history.summary, latestProposals, managedBefore, target, ownerRules);
        if (newSuggestion && !verified) continue;
        if (!newSuggestion && !['rule-remove', 'skill-update', 'skill-remove', 'skill-promote', 'agent-update', 'agent-remove'].includes(kind)) continue;
        const removal = !newSuggestion && flaggedRemoval(item, managedBefore, removals);
        const evidence = since.filter(l => item.tasks?.includes(l.task));
        const tasks = new Set(evidence.map(l => l.task));
        const existing = skills.find(s => s.name === item.name);
        const qualityFix = item.kind === 'skill-update' && existing?.problems.length;
        if (!verified && !removal) {
          if (kind === 'rule-remove') {
            if (new Set(evidence.filter(l => ['request-changes', 'change-plan', 'retry', 'review-overruled'].includes(l.kind)).map(l => l.task)).size < 2) continue;
          } else if (!qualityFix && tasks.size < 2) continue;
        }
        if (item.kind === 'skill-promote') {
          let second = false;
          for (const other of await store.listProjects()) if (other.id !== project.id && (await listSkills(store, other)).some(s => s.name === item.name)) second = true;
          if (!second) continue;
        }
        try {
          const rulesGuard = kind === 'rule-add' || removal && kind === 'rule-remove' ? { before: managedBefore } : {};
          const retryRejected = verified && latestProposals.some(p => p.status === 'rejected' && p.kind === kind && p.after === verified.after);
          const proposal = await propose(store, project.id, { ...input, ...rulesGuard,
            ...(verified ? { ...verified, retryRejected } : removal ? { evidence: removal.evidence } : {}) });
          count++; if (proposal.status === 'open' && !latestProposals.some(p => p.id === proposal.id)) {
            proposed++; latestProposals.push(proposal);
          }
        } catch (e) { if ((e as any).status !== 400 && (e as any).status !== 409) throw e; }
      }
      for (const note of value.notes) {
        if (!note || typeof note.file !== 'string' || taskNote(note.file) || /^(map|sources)\//.test(note.file) || note.content !== null && typeof note.content !== 'string') continue;
        const original = notes.find(n => n.file === note.file)?.content ?? '';
        if (note.content !== original && (note.content !== null || original)) changedNotes++;
        if (note.content === null) await store.deleteNote(project.id, note.file, original);
        else await store.writeNote(project.id, note.file, note.content, original);
      }
      const finished = new Date().toISOString();
      await withLock(path, async () => { await atomicWrite(path, JSON.stringify({ last_started: started, last_finished: finished, last_result: `${changedNotes} ${changedNotes === 1 ? 'note updated' : 'notes updated'}. ${proposed} ${proposed === 1 ? 'change waiting' : 'changes waiting'} for your approval.`, last_pass: finished, lesson_count: lessons.length, pending: false, running: false }, null, 2)); });
      store.changes.emit('change', { path, project: project.id });
    } finally { await removeCopy(store, project, { worktree: tree, force: true }); }
  }
}
