import { posix } from 'node:path';
import { planSection } from '../core/owner-checks.ts';
import type { Project, Task } from '../core/types.ts';
import { ownChange } from './acceptance.ts';
import { sensitivePath, testPath } from './config.ts';
import { taskForkPoint } from './feature-updates.ts';
import { git, taskHasChanges } from './git.ts';

type Change = Awaited<ReturnType<typeof ownChange>>['files'][number];
type Risk = NonNullable<Task['review_risk']>;
const rank = { low: 0, normal: 1, high: 2 };
const style = /\.(?:css|scss|sass|less|styl)$/i;
const picture = /\.(?:png|jpe?g|webp|gif|avif|ico|snap)$/i;
const docs = /\.(?:md|markdown|rst|adoc)$/i;
const instructions = /(?:^|\/)(?:(?:AGENTS(?:\.override)?|CLAUDE(?:\.local)?|GEMINI|SKILL)\.md$|\.(?:cursor|windsurf)rules$|(?:skills|rules|prompts|\.claude|\.agents|\.cursor)\/|prompt[^/]*$)|\.prompt(?:\.md)?$/i;
const protectedDirectories = /(?:^|\/)(?:data|migrations?|auth|permissions?|signing|fastlane|build|release|releases|\.github|\.circleci)(?:\/|$)/i;
const protectedName = /(?:^|[\/._-])(?:auth|authentication|authorization|permissions?|signing|release|migration)(?:[\/._-]|$)/i;
const buildConfig = /(?:^|\/)(?:Dockerfile[^/]*|Makefile|CMakeLists\.txt|Jenkinsfile|\.gitlab-ci\.yml|azure-pipelines\.ya?ml|Podfile[^/]*|Package\.swift|app\.config\.[^/]+|Gemfile(?:\.lock)?|Cargo\.(?:toml|lock)|go\.(?:mod|sum)|requirements[^/]*\.txt|pyproject\.toml|pom\.xml|gradle\.properties)$|\.(?:gradle(?:\.kts)?|pbxproj|xcconfig|entitlements|plist|keystore|mobileprovision|p12|p8|pem)$/i;
const nativeConfigDirectory = /(?:^|\/)(?:patches|[^/]+\.(?:xcodeproj|xcworkspace))(?:\/|$)/i;
const foremanCritical = /^(?:src\/worker\/(?:index|cleanup|build-queue|xcode-cache|landing(?:-[^/]+)?|merge-state|local-base|stage-command|ship|git|process-cleanup|machine-processes|busy-port|command|runner)\.ts|src\/server\/(?:self-update|login-item)\.ts)$/;
const dependency = /(?:^|\/)(?:package(?:-lock)?\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Package\.resolved|app\.json|eas\.json|AndroidManifest\.xml|pubspec\.(?:yaml|lock)|npm-shrinkwrap\.json|composer\.(?:json|lock)|setup\.py|setup\.cfg|Pipfile(?:\.lock)?|uv\.lock|poetry\.lock|mix\.(?:exs|lock)|deno\.(?:jsonc?|lock)|deps\.edn|Brewfile)$/i;
const config = /(?:^|[./-])(?:config|settings)(?:[./-]|$)|(?:^|\/)(?:tsconfig|jsconfig|jest|vite|webpack|eslint|babel)[^/]*\.|\.(?:jsonc?|ya?ml|toml|ini|xml|sh)$/i;
const destructive = /\b(?:DROP\s+(?:TABLE|DATABASE|SCHEMA)|TRUNCATE\s+TABLE|DELETE\s+FROM)\b|\b(?:rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync|deleteMany|deleteAll|removeAll|dropTable|dropDatabase|destroyAll)\s*\(/i;

export function reviewRisk(project: Project, files: Change[], comments = new Set<string>()): Risk {
  const dangerous = files.find(file => [file.file, file.oldPath].some(path => path &&
    (protectedDirectories.test(path) || protectedName.test(path.replace(/([a-z0-9])([A-Z])/g, '$1-$2')) || buildConfig.test(path) ||
      dependency.test(path) || foremanCritical.test(path) || nativeConfigDirectory.test(path) ||
      sensitivePath(project, path) || sensitivePath(project, posix.relative(project.subdir || '.', path)))) ||
    !docs.test(file.file) && !testPath(file.file) &&
      file.hunks.some(hunk => hunk.lines.some(line => line.startsWith('+') && destructive.test(line))));
  if (dangerous) return { level: 'high', reason: 'Protected or destructive change in ' + dangerous.file };
  const shared = project.shared_rules && posix.relative(project.repo, project.shared_rules);
  const instruction = files.flatMap(file => [file.file, file.oldPath]).find(path => path && (instructions.test(path) || path === shared));
  if (instruction) return { level: 'normal', reason: 'Agent instruction or rule files changed: ' + instruction };
  const styleChanged = files.some(file => style.test(file.file));
  const categories = files.map(file => {
    if (!['M', 'A', 'D'].includes(file.status) || !['000000', '100644'].includes(file.oldMode) ||
      !['000000', '100644'].includes(file.newMode)) return;
    if (style.test(file.file) && !file.binary) return 'style files';
    if (picture.test(file.file)) return 'pictures or snapshots';
    if (docs.test(file.file) && !file.binary) return 'documentation';
    if (testPath(file.file) && !config.test(file.file)) return 'tests';
    if (comments.has(file.file)) return 'comments';
  });
  if (categories.length && categories.every(Boolean)) {
    const reason = [...new Set(categories)].join(', ') + ' only';
    return { level: 'low', reason, ...(styleChanged && { style: true }) };
  }
  return { level: 'normal', reason: 'The diff includes changes outside the low-risk categories' };
}

type Plan = {
  files?: string[]; areas?: Record<string, string[]>; lockfiles?: string[]; category?: string;
  plan_markdown: string; done_when: string; approval_concerns?: string[]; sensitive_operations?: string[]; size: string;
};

function approvalItems(section: string) {
  return section.split('\n').map(line => line.trim().replace(/^(?:[-*+]|\d+[.)])[ \t]+/, '')
    .replace(/^#{1,6}(?=[ \t]|$)(.*?)(?:[ \t]+#+)?$/, '$1').trim().replace(/\s+/g, ' '))
    .filter(line => line && !/^(?:\*{1,2}|_{1,2})?none\.?(?:\*{1,2}|_{1,2})?\.?$/i.test(line));
}

export function planHasApprovalConcerns(plan: Plan): boolean {
  return Boolean(plan.approval_concerns?.length || approvalItems(planSection(plan.plan_markdown, 'Before you approve')).length);
}

export function planMustWait(plan: Plan, approvedPlan = ''): boolean {
  const approvedOperations = approvalItems(planSection(approvedPlan, 'Sensitive operations'));
  const approvedConcerns = [...approvalItems(planSection(approvedPlan, 'Before you approve')), ...approvedOperations];
  return Boolean(plan.approval_concerns?.some(item => !approvedConcerns.includes(item.trim().replace(/\s+/g, ' '))) ||
    approvalItems(planSection(plan.plan_markdown, 'Before you approve')).some(item => !approvedConcerns.includes(item)) ||
    plan.sensitive_operations?.some(item => !approvedOperations.includes(item.trim().replace(/\s+/g, ' '))));
}

export function estimatePlanRisk(project: Project, plan: Plan, concerns: boolean): Risk {
  if (plan.sensitive_operations?.length) return { level: 'high', reason: 'The plan includes sensitive operations' };
  if (concerns || plan.size === 'large')
    return { level: 'high', reason: 'The plan needs a scope or safety decision' };
  if (['native', 'deps', 'data'].includes(plan.category ?? ''))
    return { level: 'high', reason: 'The plan touches ' + plan.category };
  const paths = [...new Set([...(plan.files ?? []), ...(plan.lockfiles ?? []), ...Object.keys(plan.areas ?? {})])];
  if (!paths.length) return { level: 'high', reason: 'The plan does not name the files it will change' };
  return reviewRisk(project, paths.map(path => ({ file: posix.join(project.subdir || '.', path), status: 'M', oldMode: '100644', newMode: '100644', hunks: [] })));
}

export function riskIncreased(estimated: Risk['level'], actual: Risk['level']): boolean {
  return rank[actual] > rank[estimated];
}

export async function planRiskForDiff(project: Project, task: Task, estimate: Risk['level'], signal: AbortSignal): Promise<Risk['level']> {
  const prior = task.plan_risk_approved;
  if (task.started_at && prior && riskIncreased(estimate, prior) && await taskHasChanges(task, project, signal)) return prior;
  return estimate;
}

export function planCheckNeeded(task: Task): boolean {
  if (task.review_risk?.level === 'low') return false;
  if (task.review_risk?.level !== 'normal') return true;
  return task.gates?.some(gate => gate.key === 'review' && gate.status === 'failed' && gate.rounds >= 2) ?? false;
}

function commentCandidate(file: Change) {
  return file.status === 'M' && !config.test(file.file) && !file.binary && /\.[cm]?[jt]sx?$/.test(file.file) && file.hunks.length > 0 &&
    file.hunks.every(hunk => hunk.lines.every(line => /^[+-]\s*\/\/(?!\s*[#@/])/.test(line) &&
      !/\b(?:eslint|biome|deno|prettier|istanbul|c8|webpack|vite|ts-ignore|ts-expect-error|ts-check|ts-nocheck)\b/i.test(line)));
}

export async function taskDiffRisk(project: Project, task: Task, signal: AbortSignal): Promise<Risk> {
  try {
    const base = await taskForkPoint(project, task, signal);
    const { files, head } = await ownChange(task.worktree!, base, signal);
    const comments = new Set<string>();
    for (const file of files.filter(commentCandidate)) {
      const read = (commit: string) => git(task.worktree!, ['show', '-z', commit + ':' + file.file], signal);
      const sources = await Promise.all([read(base), read(head)]);
      // A diff line can contain a JavaScript line ending or appear inside multiline syntax.
      const javascript = /\.[cm]?js$/.test(file.file);
      if (!/\.[jt]sx$/.test(file.file) && sources.every(source =>
        !/[`\uFFFD\u2028\u2029]|\r(?!\n)|\\\r?\n|\/\*/.test(source) &&
        !(javascript && /<\/|\/>/.test(source)))) comments.add(file.file);
    }
    return reviewRisk(project, files, comments);
  } catch {
    signal.throwIfAborted();
    return { level: 'high', reason: 'Foreman could not verify the complete diff' };
  }
}

export function reviewRiskWithMinimum(task: Task, risk: Risk): Risk {
  if (task.review_risk_min && rank[task.review_risk_min] > rank[risk.level])
    risk = { level: task.review_risk_min, reason: 'Raised by the owner' };
  const prior = task.review_risk;
  if (prior && rank[prior.level] > rank[risk.level] && (task.review_risk_blocked || task.worker?.review_fix)) return prior;
  return risk;
}

export async function taskReviewRisk(project: Project, task: Task, signal: AbortSignal): Promise<Risk> {
  return reviewRiskWithMinimum(task, await taskDiffRisk(project, task, signal));
}
