import { blocks } from './test-weakening.ts';
import { posix } from 'node:path';
import { buildGatePatterns, isNative } from './build-copy.ts';
import { taskCategory, type Category } from '../core/task-kinds.ts';
import { circling, stuckReason } from '../core/stuck-reasons.ts';
import type { ForemanStore } from '../core/store.ts';
import { withLock } from '../core/files.ts';
import { supportedRule } from '../core/validation.ts';
import { modelCatalog, type ModelCatalog } from '../core/models.ts';
import type { Agent, Independence, Effort, Gate, ModelRule, Project, RunReceipt, Settings, Step, Task, TaskEvent } from '../core/index.ts';

export function modelRule(settings: Settings, project: Project, step: Step, size?: Task['size'], category?: Category): ModelRule {
  const key = step === 'code' || step === 'check' ? 'execute' : step === 'security' ? 'review' : step === 'research' ? 'plan' : step;
  const override = category && (project.model_rules_by_category?.[category]?.[key] ?? settings.model_rules_by_category?.[category]?.[key]);
  if (override) return override;
  if (step === 'research') return project.model_rules?.research ?? (Array.isArray(settings.model_rules) ? settings.model_rules.find(r => r.step === 'research') : settings.model_rules.research) ?? modelRule(settings, project, 'plan', size, category);
  const name = step === 'plan' ? 'plan' : step === 'review' || step === 'security' ? 'review' : 'execute';
  const defaults: ModelRule = name === 'execute' ? { agent: 'codex', model: 'gpt-6.1-sol' } : { agent: 'claude', model: 'opus' };
  const configured = Array.isArray(settings.model_rules) ? settings.model_rules.find(rule => rule.step === (name === 'execute' ? 'code' : name)) : settings.model_rules[name];
  if (size === 'small') return project.model_rules_small?.[name] ?? project.model_rules?.[name] ?? settings.model_rules_small?.[name] ?? configured ?? defaults;
  return project.model_rules?.[name] ?? configured ?? defaults;
}

type ReviewProviders = Record<Agent, { on: boolean; problem?: string }>;
type IndependentRule = ModelRule & { independence: Independence };

function alternateRule(rule: ModelRule, author: Agent): ModelRule {
  if (rule.agent !== author) return rule;
  return author === 'codex' ? { ...rule, agent: 'claude', model: 'opus' } : { ...rule, agent: 'codex', model: 'gpt-6.1-sol' };
}

export function reviewRule(rule: ModelRule, author: Agent): ModelRule;
export function reviewRule(rule: ModelRule, author: ModelRule, state: ReviewProviders, catalog: ModelCatalog): IndependentRule;
export function reviewRule(rule: ModelRule, ...inputs: [Agent] | [ModelRule, ReviewProviders, ModelCatalog]): ModelRule | IndependentRule {
  if (inputs.length === 1) return alternateRule(rule, inputs[0]);
  const [author, state, catalog] = inputs;
  const alternate = alternateRule(rule, author.agent);
  if (state[alternate.agent].on && !state[alternate.agent].problem) {
    return { ...alternate, independence: 'other-provider' };
  }
  const model = author.model ? retryModels(catalog, author.agent).findLast(id => id !== author.model) : undefined;
  return { ...rule, agent: author.agent, model: model ?? author.model, independence: model ? 'other-model' : 'fresh-session' };
}

export function arbiterRule(settings: Settings, project: Project, size: Task['size'], coder: ModelRule,
  reviewer: Pick<RunReceipt, 'model'> & { agent: string }, catalog: ModelCatalog, availability?: ReviewProviders, category?: Category) {
  const configured = (['plan', 'review', 'code'] as const).map(step => modelRule(settings, project, step, size, category));
  const defaults: ModelRule[] = [{ agent: 'claude', model: 'opus' }, { agent: 'codex', model: 'gpt-6.1-sol' }];
  const catalogRules = (['claude', 'codex'] as const).flatMap(agent => catalog[agent].map(({ id: model }) => ({ agent, model })));
  const available = (r: ModelRule) => !settings.providers?.[r.agent]?.off && (!availability || availability[r.agent].on && !availability[r.agent].problem);
  const candidates = [...configured, ...defaults.filter(r => !settings.escalation?.ceiling?.[r.agent] || allowedRetry(settings, catalog, r)),
    ...catalogRules.filter(r => allowedRetry(settings, catalog, r))].filter(available);
  const third = candidates.find(r => [coder, reviewer].every(other => r.agent !== other.agent || r.model !== other.model));
  return { ...(third ?? candidates[0] ?? configured[0]), distinct: Boolean(third) };
}

export function criticRule(settings: Settings, project: Project, size: Task['size'], planner: ModelRule, state: ReviewProviders, catalog: ModelCatalog, category?: Category): IndependentRule {
  const configured = modelRule(settings, project, 'plan', size, category);
  return { ...reviewRule(configured, planner, state, catalog), effort: 'low' };
}

/** Capacity retries and escalation should use the same alternate model selection. */
export function fallbackRule(settings: Settings, project: Project, step: Step, size: Task['size'], from: ModelRule, category?: Category) {
  for (const candidate of [step, 'plan', 'review', 'research'] as Step[]) {
    const key = candidate === 'research' || candidate === 'plan' ? candidate : ['security', 'review'].includes(candidate) ? 'review' : 'execute';
    const global = Array.isArray(settings.model_rules) ? settings.model_rules.find(r => r.step === (key === 'execute' ? 'code' : key)) : settings.model_rules[key];
    const categoryKey = key === 'research' ? 'plan' : key;
    const rules = [category && project.model_rules_by_category?.[category]?.[categoryKey], category && settings.model_rules_by_category?.[category]?.[categoryKey], size === 'small' && project.model_rules_small?.[key], project.model_rules?.[key], size === 'small' && settings.model_rules_small?.[key], global];
    for (const rule of rules) if (rule && rule.agent !== from.agent) return rule;
  }
  return reviewRule(from, from.agent);
}

export function escalationTrigger(events: TaskEvent[], gate?: Gate) {
  if (gate && gate.rounds >= 1) {
    const index = events.findLastIndex(e => e.data.gate === gate.key && e.data.status === 'failed');
    if (index >= 0) return { index, reason: 'A fix round failed: ' + gate.name };
  }
  const index = events.findLastIndex(e => e.type === 'retried' && e.data.from === 'stuck');
  if (index < 0) return;
  const before = events.slice(0, index);
  if (circling(before)) return { index, reason: 'Stuck twice: ' + stuckReason(before.findLast(e => e.type === 'stuck')!.text).label };
}

export function retryTier(agent: ModelRule['agent'], id: string) {
  if (agent === 'claude') return ['haiku', 'sonnet', 'opus', 'fable'].indexOf(id);
  const family = /^gpt-\d+(?:\.\d+)*-(luna|sol|astra)$/.exec(id)?.[1];
  return ['luna', 'sol', 'astra'].indexOf(family ?? '');
}

function compareModels(agent: ModelRule['agent'], a: string, b: string) {
  return retryTier(agent, a) - retryTier(agent, b) || a.localeCompare(b, 'en', { numeric: true });
}

export function retryModels(catalog: ModelCatalog, agent: ModelRule['agent']) {
  return catalog[agent].map(m => m.id).filter(id => retryTier(agent, id) >= 0)
    .sort((a, b) => compareModels(agent, a, b));
}

export function defaultCeiling(catalog: ModelCatalog) {
  return { claude: 'opus', codex: retryModels(catalog, 'codex').at(-1) ?? '' };
}

export function allowedRetry(settings: Settings, catalog: ModelCatalog, { agent, model }: ModelRule) {
  const ceiling = settings.escalation?.ceiling?.[agent] || defaultCeiling(catalog)[agent];
  return retryTier(agent, model) >= 0 && retryTier(agent, ceiling) >= 0 &&
    catalog[agent].some(m => m.id === model) && compareModels(agent, model, ceiling) <= 0;
}

export function escalationLadder(settings: Settings, project: Project, size: Task['size'], catalog: ModelCatalog, task?: Task) {
  const category = task && taskCategory(task).category;
  const base = task?.trial_arm?.step === 'code' ? task.trial_arm.rule : modelRule(settings, project, 'code', size, category);
  const effort = task ? resolveEffort(base, project, task, 'code').requested : base.effort;
  const start = effort === 'low' || effort === 'high' ? effort : 'medium';
  const ladder: (ModelRule & { effort: Effort })[] = [];
  const add = (rule: ModelRule, effort: Effort) => ladder.push({ agent: rule.agent, model: rule.model, effort });
  // An unfamiliar reported model can keep the owner's coding choice for effort-only retries.
  // An explicit ceiling still requires a known ordering.
  const unrankedBase = base.model && retryTier(base.agent, base.model) < 0 &&
    !settings.escalation?.ceiling?.[base.agent] && catalog[base.agent].some(m => m.id === base.model);
  if (unrankedBase || allowedRetry(settings, catalog, base)) {
    add(base, start);
    if (start === 'low') add(base, 'medium');
    if (start !== 'high') add(base, 'high');
  }
  // Prefer the newest allowed generation in each stronger tier.
  const stronger = new Map<number, string>();
  const baseTier = retryTier(base.agent, base.model);
  for (const model of retryModels(catalog, base.agent)) {
    const tier = retryTier(base.agent, model);
    if (baseTier >= 0 && tier > baseTier && allowedRetry(settings, catalog, { ...base, model })) stronger.set(tier, model);
  }
  for (const model of stronger.values()) add({ ...base, model }, 'high');
  const alternate = fallbackRule(settings, project, 'code', size, base, category);
  if (allowedRetry(settings, catalog, alternate)) add(alternate, 'high');
  return ladder;
}

const sensitiveDefaults = ['auth', 'login', 'token', 'secret', 'credential', 'keychain', 'sync', 'cloudkit', 'purchase', 'payment', 'network', 'package.json', 'package-lock.json', 'app.json', 'eas.json', 'Podfile', '.entitlements', 'Info.plist'];

export function sensitivePath(project: Project, file: string): boolean {
  return sensitiveWord(project, file) !== undefined;
}

function sensitiveWord(project: Project, file: string) {
  // Split camelCase, punctuation and path segments; do not match auth inside author.
  const parts = file.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').toLowerCase();
  return (project.gates?.sensitive?.length ? project.gates.sensitive : sensitiveDefaults).find(word => {
    const escaped = word.toLowerCase().replace(/^[^a-z0-9]+/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`).test(parts) || new RegExp(`(?:^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`).test(file.toLowerCase());
  });
}

export function chooseEffort(project: Project, task: Task, step: Step): { level: Effort; reason: string } {
  if (step === 'review' || step === 'security') return { level: 'high', reason: 'Review steps always get high effort.' };
  const word = sensitiveWord(project, [task.title, task.request, task.plan].join('\n'));
  if (word !== undefined) return { level: 'high', reason: `Mentions ${word}, a sensitive area.` };
  if (task.size === 'large') return { level: 'high', reason: 'This is a large task.' };
  if (task.size === 'medium') return { level: 'medium', reason: 'This is a medium task.' };
  if (step === 'code') return { level: 'low', reason: 'Small routine edit.' };
  return { level: 'medium', reason: 'Planning and research use medium effort for small routine tasks.' };
}

export async function assignTrialArm(store: ForemanStore, project: Project, task: Task, step: 'plan' | 'code' | 'review') {
  if (task.trial_arm || !project.effort_trial?.arms || project.effort_trial.step !== step) return task;
  return withLock(store.root + '/project-input', async () => {
    const trial = (await store.getProject(project.id)).effort_trial;
    if (!trial?.arms || trial.step !== step || task.created < trial.started) return task;
    const current = await store.getTask(task.id);
    if (current.trial_arm || trial.category && trial.category !== taskCategory(current).category) return current;
    const runs = await store.readRuns(task.id);
    if (runs.some(run => {
      const actual = run.chat_step ?? run.step;
      return (actual === 'research' ? 'plan' : actual === 'security' ? 'review' : actual) === step;
    })) return current;
    const catalog = await modelCatalog(store, false, true);
    if (!trial.arms.every(rule => supportedRule(rule, catalog))) return current;
    const id = trial.id ?? trial.started;
    const count = (await store.listTasks(project.id)).filter(t => t.trial_arm?.trial === id).length;
    const arm = count % 2 as 0 | 1;
    const assignment = { trial: id, arm, step, rule: trial.arms[arm] };
    return store.updateTask(task.id, latest => latest.trial_arm || latest.worker?.epoch !== task.worker?.epoch ||
      trial.category && trial.category !== taskCategory(latest).category ? latest : { ...latest, trial_arm: assignment });
  });
}

export function resolveEffort(rule: ModelRule, project: Project, task: Task, step: Step | 'critic' | 'arbiter', receipts: RunReceipt[] = []) {
  if (step === 'arbiter') return { requested: 'high', source: 'auto', reason: 'High effort to resolve the open review findings.' } as const;
  if (step === 'critic') return { requested: 'low', source: 'auto', reason: 'Low effort for the plan check.' } as const;
  const trial = project.effort_trial;
  if (task.trial_arm?.step === (step === 'security' ? 'review' : step === 'research' ? 'plan' : step)) {
    if (rule.effort !== 'auto') return { requested: rule.effort ?? null, source: 'trial', reason: 'Assigned model trial arm ' + (task.trial_arm.arm + 1) + '.' } as const;
  } else if (trial?.effort && !trial.arms && task.size === 'small' && task.created >= trial.started && trial.step === (step === 'security' ? 'review' : step)) {
    // A replan must stay in the cohort established by its first planning run.
    const firstPlan = step === 'plan' ? receipts.find(r => r.step === 'plan' || r.step === 'chat' && r.chat_step === 'plan') : undefined;
    if (!firstPlan || firstPlan.effort_source === 'trial' && firstPlan.effort_requested === trial.effort && firstPlan.started >= trial.started)
      return { requested: trial.effort, source: 'trial', reason: 'Effort trial for small tasks in this project.' } as const;
  }
  if (rule.effort === 'auto') {
    const { level, reason } = chooseEffort(project, task, step);
    return { requested: level, source: 'auto', reason } as const;
  }
  if (rule.effort) return { requested: rule.effort, source: 'owner', reason: `You set ${rule.effort} for this step.` } as const;
  return { requested: null, source: 'default', reason: 'No effort set. The agent uses its own default.' } as const;
}

export const testPath = (path: string) => /(?:^|\/)(?:test|__tests__)\//i.test(path) || /\.(?:test|spec)\./i.test(posix.basename(path));

export function fastLaneExit(project: Project, task: Task, stats: import('./git.ts').DiffStats): string | undefined {
  if (!stats.ok) return 'Foreman could not measure the change';
  if (stats.files.some(f => f.binary)) return 'A binary file changed';
  const paths = stats.files.flatMap(f => f.old_path ? [f.old_path, f.path] : [f.path]);
  for (const path of paths) {
    const repoPath = posix.join(project.subdir || '.', path);
    if (sensitivePath(project, path) || sensitivePath(project, repoPath)) return 'A sensitive file changed: ' + path;
    const name = path.split('/').at(-1)!;
    if (/lock/i.test(name) || /^(?:package\.json|npm-shrinkwrap\.json|Podfile|Gemfile|build\.gradle(?:\.kts)?|Cargo\.toml|pyproject\.toml|requirements(?:[.-].*)?|Pipfile|setup\.(?:py|cfg)|Package\.(?:swift|resolved)|go\.(?:mod|sum)|pom\.xml|composer\.json)$/i.test(name)) return 'A dependency file changed: ' + path;
    if (project.build_gate?.enabled && isNative(repoPath, buildGatePatterns)) return 'A native build input changed: ' + path;
    if (/(?:^|\/)(?:ios|android|[^/]+\.(?:xcodeproj|xcworkspace)|\.github\/workflows|\.circleci)(?:\/|$)/i.test(repoPath) || /^(?:.*\.(?:entitlements|xcconfig|pbxproj)|CMakeLists\.txt|(?:settings|build)\.gradle(?:\.kts)?|gradle\.properties|Info\.plist|app\.json|eas\.json|tsconfig(?:.*\.json)?|.*\.config\..*|Makefile|Dockerfile(?:\..*)?|\.gitlab-ci\.yml|azure-pipelines\.ya?ml|Jenkinsfile)$/i.test(name)) return 'Native or build configuration changed: ' + path;
    if (/release|migrat/i.test(repoPath)) return 'Release or migration code changed: ' + path;
  }
  if (task.test_weakening?.some(blocks)) return 'The change weakens tests';
  if (task.snapshot_update?.files?.length) return 'The reviewer must check each updated screenshot';
  const newFile = stats.files.find(f => ['A', 'R'].includes(f.status) && !testPath(f.path));
  if (newFile) return 'A new non-test file was added: ' + newFile.path;
  const lines = stats.files.reduce((sum, f) => sum + f.added + f.removed, 0);
  const lineLimit = project.fast_lane?.lines ?? 40, fileLimit = project.fast_lane?.files ?? 3;
  if (lines > lineLimit) return `${lines} changed lines exceed the limit of ${lineLimit}`;
  if (stats.files.length > fileLimit) return `${stats.files.length} changed files exceed the limit of ${fileLimit}`;
}

export function fullSuite(project: Project) {
  const template = project.gates?.tests?.trim();
  if (!template?.includes('{files}')) return;
  return project.gates?.tests_full?.trim() || template.replace(/--findRelatedTests\b|\b(vitest)\s+related\b/g, '$1').replaceAll('{files}', '').trim();
}

/** The worker owns policy; planner additions can only make it stricter. */
export function requiredGates(project: Project, task: Task, files: string[]): Gate[] {
  const sensitive = files.some(file => sensitivePath(project, file) || task.lane_exit && sensitivePath(project, posix.join(project.subdir || '.', file)));
  const gates: Gate[] = [];
  const add = (key: string, name: string, why: string) => gates.push({ key, name, why, status: 'pending', detail: '', rounds: 0 });
  for (const [key, name] of [['types', 'Type check'], ['lint', 'Lint check'], ['tests', 'Related tests']]) {
    if (key === 'tests' || project.gates?.[key] || task.requested_gates?.includes(key)) add(key, name, `This project requires ${key === 'tests' ? 'related tests' : key === 'types' ? 'type checks' : 'lint checks'} for every code task.`);
  }
  if (task.lane === 'fast') return gates.map(g => ({ ...g, why: 'Quick change: ' + g.why }));
  const full = fullSuite(project);
  project.checks.forEach((command, i) => {
    if (command.trim() !== full) add(`check-${i}`, `Project check ${i + 1}`, 'This is a project check.');
  });
  if (project.build_gate?.enabled && project.build_gate.command.trim()) add('build', 'Build', 'This project compiles the app when a task changes native files.');
  const weakensTests = task.test_weakening?.some(blocks);
  const updatedScreenshots = task.snapshot_update?.files?.length;
  if (task.lane_exit || weakensTests || updatedScreenshots || task.size !== 'small' || sensitive || task.steps.includes('review') || task.requested_gates?.includes('review')) add('review', 'Adversarial review', task.lane_exit ?? (weakensTests ? 'This change weakens tests.' : updatedScreenshots ? 'The reviewer must check each updated screenshot.' : sensitive ? 'Sensitive code changed.' : task.size !== 'small' ? `This is a ${task.size} task.` : 'The planner requested adversarial review.'));
  if (sensitive || task.requested_gates?.includes('security')) add('security', 'Security review', sensitive ? 'Sensitive code changed.' : 'The planner requested security review.');
  return gates;
}

function leadingDirectory(template: string) {
  const match = template.match(/^cd\s+(('[^']*'(?:\\''[^']*')*)|[\w./-]+)\s+&&\s+/);
  if (!match) return;
  const dir = match[2] ? match[1].slice(1, -1).replaceAll("'\\''", "'") : match[1];
  return { dir: dir.replace(/^\.\//, '').replace(/\/$/, '') || '.', tool: template.slice(match[0].length) };
}

export function gateScope(template: string) {
  if (template.includes('{files}')) return leadingDirectory(template);
}

export function commandDir(command: string) {
  return leadingDirectory(command)?.dir;
}

export function gateCommand(project: Project, gate: Gate, files: string[]): { command?: string; reason?: string } {
  if (gate.key === 'build') return project.build_gate?.enabled ? { command: project.build_gate.command.trim() } : { reason: 'The Build gate is off in Project settings.' };
  if (gate.key.startsWith('check-')) return { command: project.checks[Number(gate.key.slice(6))] };
  const template = project.gates?.[gate.key];
  if (!template) return { reason: `No ${gate.key} command is configured for this project.` };
  // Known tools accept only their source file types. Other configured commands receive all files.
  const scope = gateScope(template);
  const tool = scope?.tool ?? template;
  if (scope && scope.dir !== '.') {
    const prefix = scope.dir + '/';
    files = files.filter(file => file.startsWith(prefix)).map(file => file.slice(prefix.length));
  }
  const pattern = /\btsc\b/.test(tool) ? /\.(?:[cm]?ts|tsx)$/i
    : /\b(?:eslint|jest|vitest)\b/.test(tool) ? /\.(?:[cm]?[jt]s|[jt]sx|vue|svelte)$/i
    : /\bbiome\b/.test(tool) ? /\.(?:[cm]?[jt]s|[jt]sx|jsonc?|css)$/i
    : /\bswiftlint\b/.test(tool) ? /\.swift$/i
    : /\bruff\b/.test(tool) ? /\.pyi?$/i : undefined;
  const eligible = pattern ? files.filter(file => pattern.test(file)) : files;
  if ((template.includes('{files}') || pattern || scope) && !eligible.length) return { reason: 'No changed files apply to this tool.' };
  const quoted = eligible.map(file => file.startsWith('-') ? './' + file : file).map(file => `'${file.replace(/'/g, `'"'"'`)}'`).join(' ');
  return { command: template.replaceAll('{files}', () => quoted) };
}
