import { withheldPaths } from '../core/secrets.ts';
import { repositoryRulesPrompt } from '../core/rules.ts';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { ForemanError } from '../core/index.ts';
import type { ForemanStore } from '../core/index.ts';
import { runAgent } from '../worker/runner.ts';
import { oneShotRule } from '../worker/providers.ts';

/** One read-only agent turn that drafts or revises a rule for a project's "Rules for agents". Nothing is saved here. */
export async function draftRule(store: ForemanStore, projectId: string, input: any): Promise<{ rule?: string; question?: string }> {
  const text = (value: unknown) => typeof value === 'string' ? value.trim().slice(0, 8000) : '';
  const ask = text(input?.ask), draft = text(input?.draft), rules = text(input?.rules);
  if (!ask) throw new ForemanError('Say what you want agents to do or avoid.');
  const project = await store.getProject(projectId), settings = await store.readSettings();
  const rule = await oneShotRule(store, settings, project, 'plan');
  const prompt = `You help the owner of a software project write standing rules for AI coding agents that work in this repository. Work READ ONLY: look at files only to get paths and names right; change nothing.

${await repositoryRulesPrompt(project, project.repo)}

What the owner said (most recent last):
${ask}

${draft ? `Current draft to revise:\n${draft}\n\n` : ''}Rules the project already has:
${rules || '(none)'}

Write the rule text only: one to four short, plain sentences an agent can follow without guessing, using real paths from this repository where they help. Say what to do, what to leave alone, and any exception. Do not repeat a rule the project already has. If the request is unclear or the repository contradicts it, answer with "QUESTION:" followed by one short question for the owner instead.

Return only the rule text (or the question). No preamble, no markdown fences.`;
  const dir = await mkdtemp(join(tmpdir(), 'foreman-rule-'));
  const started = new Date().toISOString();
  try {
    const { parser, exit } = await runAgent({ ...rule, costStore: store, costProject: projectId, withheld: withheldPaths(project), readonly: true, executable: settings.worker?.executables?.[rule.agent], cwd: resolve(project.repo, project.subdir), prompt, transcript: join(dir, 'transcript.jsonl'), signal: AbortSignal.timeout(240000), onEvent: () => {} });
    // Counted on the Usage page like any other agent run.
    await store.appendUsage({ run: 1, agent: rule.agent, model: rule.model ?? '', step: 'chat', started, ended: new Date().toISOString(), exit, tokens: { ...parser.tokens }, commits: [], session_id: parser.sessionId, project: projectId, task: `rules:${projectId}` }).catch(() => {});
    const answer = parser.final.trim();
    if (exit !== 0 || !answer) throw new ForemanError(parser.pause ? "The agent can't run right now: it is not signed in or its limit was reached." : 'The agent did not return a rule. Try again.', 502);
    return /^QUESTION:/i.test(answer) ? { question: answer.replace(/^QUESTION:\s*/i, '') } : { rule: answer };
  } finally { await rm(dir, { recursive: true, force: true }); }
}
