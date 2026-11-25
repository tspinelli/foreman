import { managedRules, repoPath } from '../core/context.ts';
import { textFile } from '../core/files.ts';
import { listProposals, propose } from '../core/proposals.ts';
import type { ForemanStore } from '../core/store.ts';
import { ForemanError, type Project, type Task } from '../core/types.ts';

const kinds = [
  { key: 'scope', title: 'Unrelated changes in the diff', match: /\b(?:unrelated|out[- ]of[- ]scope|unrequested|unapproved)\b.{0,35}\b(?:edits?|changes?|files?|refactor\w*|diff)\b/i,
    rule: 'Before handing off, check the diff and remove edits outside the approved task scope.' },
  { key: 'tests', title: 'Missing tests for changed behaviour', match: /\b(?:missing|no|lacks?|without|needs?|add)\b.{0,28}\b(?:tests?|test coverage|regression coverage)\b/i,
    rule: 'Add or update a focused test for changed behaviour before handing off the task.' },
  { key: 'plan', title: 'Approved plan items left unfinished', match: /\b(?:plan|acceptance criteri\w*)\b.{0,65}\b(?:missing|omits?|not (?:done|implemented|completed|met)|unfinished|skipped|never implemented)\b|\b(?:missing|unfinished|skipped)\b.{0,45}\b(?:plan item|acceptance criteri\w*)\b/i,
    rule: 'Check every item in the approved plan against the diff and complete any missing item before handing off.' },
];

const rulesSource = async (project: Project) => textFile(await repoPath(project, 'AGENTS.md'), '');

type Evidence = { total: number; review: number; findings: { task: Pick<Task, 'id' | 'title'>; text: string }[] };

export async function reviewSuggestions(store: ForemanStore, project: Project, evidence: Evidence) {
  if (evidence.review < 2 || evidence.review <= evidence.total / 2) return [];
  const groups = kinds.map(kind => {
    const findings = evidence.findings.filter(f => kind.match.test(f.text));
    const examples = [...new Map(findings.map(f => [f.task.id, f.task])).values()].slice(0, 2);
    return { kind, count: findings.length, examples };
  }).filter(group => group.examples.length === 2).sort((a, b) => b.count - a.count);
  if (!groups.length) return [];

  const source = groups.some(g => g.kind.key !== 'plan' || project.plan_critic !== false)
    ? await rulesSource(project).catch(() => null) : null;
  const proposals = source === null ? [] : await listProposals(store, project.id);
  return groups.flatMap(({ kind, count, examples }) => {
    const planCheck = kind.key === 'plan' && project.plan_critic === false;
    const line = '- ' + kind.rule;
    const proposal = planCheck ? undefined : proposals.find(p =>
      p.kind === 'rule-add' && p.status !== 'rejected' && p.after?.split('\n').includes(line) && !p.before?.split('\n').includes(line));
    if (!planCheck && (source === null || source.includes(kind.rule) || project.rules.includes(kind.rule) || proposal && proposal.status !== 'open')) return [];
    return [{
      title: kind.title,
      why: `The review flagged this ${count} times in fix rounds.`,
      project: project.id,
      project_name: project.name,
      review: { rounds: evidence.review, total: evidence.total, examples },
      apply: { project: project.id, key: kind.key, planCheck, proposalId: proposal?.id,
        description: planCheck ? 'Turn on “Check plans before approval” for this project.' : `Propose this coder rule in Context: ${kind.rule}` },
    }];
  });
}

export async function proposeReviewRule(store: ForemanStore, id: string, key: unknown) {
  const kind = kinds.find(item => item.key === key);
  if (!kind) throw new ForemanError('Choose a rule from Usage suggestions.');
  const project = await store.getProject(id);
  const source = await rulesSource(project);
  if (source.includes(kind.rule) || project.rules.includes(kind.rule)) throw new ForemanError('This rule is already in the project’s rules.', 409);
  const before = managedRules(source);
  const proposal = await propose(store, id, { kind: 'rule-add', title: kind.title, why: 'Suggested in Usage based on blocking review findings.', before,
    after: [before, '- ' + kind.rule].filter(Boolean).join('\n'), retryRejected: true });
  if (proposal.status !== 'open') throw new ForemanError('This rule proposal has already been decided. Open Context to see its status.', 409);
  return { proposal };
}
