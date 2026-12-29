import { blocks } from './test-weakening.ts';
import { posix } from 'node:path';
import { buildGatePatterns, isNative } from './build-copy.ts';
import { fullSuite } from '../ui/ui-helpers.js';
import type { Category } from '../core/task-kinds.ts';
import { circling, stuckReason } from '../core/stuck-reasons.ts';
import type { ForemanStore } from '../core/store.ts';
import { modelCatalog, type ModelCatalog } from '../core/models.ts';
import { storedTable } from '../core/model-table-load.ts';
import { tableFallback, tableLadder, tableRule } from '../core/model-table.ts';
import { ForemanError } from '../core/types.ts';
import type { Agent, Independence, Effort, Gate, ModelRule, Project, RunReceipt, Settings, Step, Task, TaskEvent } from '../core/index.ts';

export const quickChangeLimits = { lines: 40, files: 3 };

export function modelRule(settings: Settings, project: Parameters<typeof storedTable>[0], step: Step, size?: Task['size'], category?: Category): ModelRule {
  return tableRule(storedTable(settings), storedTable(project), step, size, category);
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

export function highRiskCodexReview(task: Task, step: string, author: ModelRule, rule: ModelRule, catalog: ModelCatalog): IndependentRule | undefined {
  if (task.review_risk?.level !== 'high' || author.agent !== 'codex') return;
  if (step === 'security') return { ...alternateRule(rule, author.agent), independence: 'other-provider' };
  if (step === 'review' && !task.kind) {
    return { ...rule, agent: 'codex', model: retryModels(catalog, 'codex').at(-1) ?? author.model,
      independence: 'fresh-session' };
  }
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
export function fallbackRule(settings: Settings, project: Parameters<typeof storedTable>[0], step: Step, size: Task['size'], from: ModelRule, category?: Category) {
  return tableFallback(storedTable(settings), storedTable(project), step, size, from, category);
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

export function deepReviewRule(settings: Settings, catalog: ModelCatalog, skip?: Agent): ModelRule | undefined {
  const candidates = (['claude', 'codex'] as const).flatMap(agent => {
    if (agent === skip || settings.providers?.[agent]?.off) return [];
    const model = retryModels(catalog, agent).at(-1);
    return model ? [{ agent, model }] : [];
  });
  const rank = ({ agent, model }: ModelRule) => retryTier(agent, model) / (agent === 'claude' ? 3 : 2);
  // Keep Claude first when both providers reach the same share of their top tier.
  return candidates.sort((a, b) => rank(b) - rank(a))[0];
}

export async function secondOpinionAvailable(store: ForemanStore, settings?: Settings) {
  settings ??= await store.readSettings();
  const catalog = await modelCatalog(store, false, true);
  const first = deepReviewRule(settings, catalog);
  return Boolean(first && deepReviewRule(settings, catalog, first.agent));
}

export function deepReviewBudget(settings: Settings) {
  return { ...(settings.deep_review_budget ?? { minutes: 240, tokens: 10_000_000 }) };
}

export async function deepReviewConfig(store: ForemanStore, settings: Settings, secondOpinion = false) {
  const catalog = await modelCatalog(store, false, true);
  const rule = deepReviewRule(settings, catalog);
  const second = secondOpinion && rule ? deepReviewRule(settings, catalog, rule.agent) : undefined;
  if (secondOpinion && !second) throw new ForemanError('Second opinion needs a second AI provider switched on with models available.', 409);
  if (!rule) throw new ForemanError('Foreman has not found which models are available yet. Try again in a minute.', 409);
  return { deep_review: rule, budget: deepReviewBudget(settings), ...(second && { second_opinion: second }) };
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
  return tableLadder(storedTable(settings), storedTable(project), settings, project, size, catalog, task);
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

export function resolveEffort(rule: ModelRule, project: Project, task: Task, step: Step | 'critic' | 'arbiter') {
  if (step === 'arbiter') return { requested: 'high', source: 'auto', reason: 'High effort to resolve the open review findings.' } as const;
  if (step === 'critic') return { requested: 'low', source: 'auto', reason: 'Low effort for the plan check.' } as const;
  if (task.trial_arm?.step === (step === 'security' ? 'review' : step === 'research' ? 'plan' : step)) {
    if (rule.effort !== 'auto') return { requested: rule.effort ?? null, source: 'trial', reason: 'Assigned model trial arm ' + (task.trial_arm.arm + 1) + '.' } as const;
  }
  if (rule.effort === 'auto') {
    const { level, reason } = chooseEffort(project, task, step);
    return { requested: level, source: 'auto', reason } as const;
  }
  if (rule.effort) return { requested: rule.effort, source: 'owner', reason: `You set ${rule.effort} for this step.` } as const;
  return { requested: null, source: 'default', reason: 'No effort set. The agent uses its own default.' } as const;
}

export const testPath = (path: string) => /(?:^|\/)(?:test|__tests__)\//i.test(path) || /\.(?:test|spec)\./i.test(posix.basename(path));

export function quickChangePathExit(project: Project, path: string): string | undefined {
  const repoPath = posix.join(project.subdir || '.', path);
  if (sensitivePath(project, path) || sensitivePath(project, repoPath)) return 'A sensitive file changed: ' + path;
  const name = path.split('/').at(-1)!;
  if (/lock/i.test(name) || /^(?:package\.json|npm-shrinkwrap\.json|Podfile|Gemfile|build\.gradle(?:\.kts)?|Cargo\.toml|pyproject\.toml|requirements(?:[.-].*)?|Pipfile|setup\.(?:py|cfg)|Package\.(?:swift|resolved)|go\.(?:mod|sum)|pom\.xml|composer\.json)$/i.test(name)) return 'A dependency file changed: ' + path;
  if (project.build_gate?.enabled && isNative(repoPath, buildGatePatterns)) return 'A native build input changed: ' + path;
  if (/(?:^|\/)(?:ios|android|[^/]+\.(?:xcodeproj|xcworkspace)|\.github\/workflows|\.circleci)(?:\/|$)/i.test(repoPath) || /^(?:.*\.(?:entitlements|xcconfig|pbxproj)|CMakeLists\.txt|(?:settings|build)\.gradle(?:\.kts)?|gradle\.properties|Info\.plist|app\.json|eas\.json|tsconfig(?:.*\.json)?|.*\.config\..*|Makefile|Dockerfile(?:\..*)?|\.gitlab-ci\.yml|azure-pipelines\.ya?ml|Jenkinsfile)$/i.test(name)) return 'Native or build configuration changed: ' + path;
  if (/release|migrat/i.test(repoPath)) return 'Release or migration code changed: ' + path;
}

export function fastLaneExit(project: Project, task: Task, stats: import('./git.ts').DiffStats): string | undefined {
  if (!stats.ok) return 'Foreman could not measure the change';
  if (stats.files.some(f => f.binary)) return 'A binary file changed';
  const paths = stats.files.flatMap(f => f.old_path ? [f.old_path, f.path] : [f.path]);
  for (const path of paths) {
    const reason = quickChangePathExit(project, path);
    if (reason) return reason;
  }
  if (task.test_weakening?.some(blocks)) return 'The change weakens tests';
  if (task.snapshot_update?.files?.length) return 'The reviewer must check each updated screenshot';
  const newFile = stats.files.find(f => ['A', 'R'].includes(f.status) && !testPath(f.path));
  if (newFile) return 'A new non-test file was added: ' + newFile.path;
  const lines = stats.files.reduce((sum, f) => sum + f.added + f.removed, 0);
  const lineLimit = project.fast_lane?.lines ?? quickChangeLimits.lines, fileLimit = project.fast_lane?.files ?? quickChangeLimits.files;
  if (lines > lineLimit) return `${lines} changed lines exceed the limit of ${lineLimit}`;
  if (stats.files.length > fileLimit) return `${stats.files.length} changed files exceed the limit of ${fileLimit}`;
}

export { fullSuite };

function checkPatterns(project: Project, command: string) {
  const name = command?.trim();
  if (name && name !== fullSuite(project)) return project.check_files?.find(row => row.command.trim() === name)?.files;
}

export function landingRequired(project: Project, task: Task, command: string) {
  const name = command.trim();
  return Boolean(checkPatterns(project, name)?.length || task.gates?.some(g => g.deferred_command?.trim() === name) && name !== fullSuite(project));
}

export async function checkFiles(project: Project, task: Task, signal: AbortSignal, read: () => Promise<string[]>) {
  try { return { files: await read(), error: undefined }; }
  catch (error) {
    signal.throwIfAborted();
    if (!project.checks.some(command => landingRequired(project, task, command))) throw error;
    return { files: [], error };
  }
}

export const filteredCheck = (project: Project, gate: Gate) =>
  gate.key.startsWith('check-') && Boolean(checkPatterns(project, project.checks[Number(gate.key.slice(6))])?.length);

/** The worker owns policy; planner additions can only make it stricter. */
export function requiredGates(project: Project, task: Task, files: string[], landing = false): Gate[] {
  const sensitive = files.some(file => sensitivePath(project, file) || task.lane_exit && sensitivePath(project, posix.join(project.subdir || '.', file)));
  const gates: Gate[] = [];
  const add = (key: string, name: string, why: string) => gates.push({ key, name, why, status: 'pending', detail: '', rounds: 0 });
  for (const [key, name] of [['types', 'Type check'], ['lint', 'Lint check'], ['tests', 'Related tests']] as const) {
    if (key === 'tests' || project.gates?.[key] || task.requested_gates?.includes(key)) add(key, name, `This project requires ${key === 'tests' ? 'related tests' : key === 'types' ? 'type checks' : 'lint checks'} for every code task.`);
  }
  const high = task.review_risk?.level === 'high';
  const raised = Boolean(task.review_risk_min);
  const low = task.review_risk?.level === 'low';
  const quick = task.lane === 'fast' && !high && !raised;
  const full = fullSuite(project);
  project.checks.forEach((command, i) => {
    if (quick && !(landing && landingRequired(project, task, command))) return;
    if (command.trim() !== full) add(`check-${i}`, `Project check ${i + 1}`, 'This is a project check.');
  });
  if (quick) return gates.map(g => ({ ...g, why: 'Quick change: ' + g.why }));
  if (project.build_gate?.enabled && project.build_gate.command.trim()) add('build', 'Build', 'This project compiles the app when a task changes native files.');
  const weakensTests = task.test_weakening?.some(blocks);
  const updatedScreenshots = task.snapshot_update?.files?.length;
  if (high || raised || task.lane_exit || weakensTests || updatedScreenshots || task.size !== 'small' ||
      sensitive || task.steps.includes('review') || task.requested_gates?.includes('review')) {
    const why = task.lane_exit ?? (weakensTests ? 'This change weakens tests.' :
      updatedScreenshots ? 'The reviewer must check each updated screenshot.' :
      (high || raised) && task.review_risk ? task.review_risk.reason : sensitive ? 'Sensitive code changed.' :
      task.size !== 'small' ? `This is a ${task.size} task.` : 'The planner requested adversarial review.');
    add('review', 'Adversarial review', low ? why + ' One lightweight review pass.' : why);
  }
  if (!low && (high || sensitive || task.requested_gates?.includes('security'))) add('security', 'Security review', high ? task.review_risk!.reason : sensitive ? 'Sensitive code changed.' : 'The planner requested security review.');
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

export function gateCommand(project: Project, gate: Gate, files: string[], working = false): { command?: string; reason?: string } {
  if (gate.key === 'build') return project.build_gate?.enabled ? { command: project.build_gate.command.trim() } : { reason: 'The Build gate is off in Project settings.' };
  if (gate.key.startsWith('check-')) {
    const command = project.checks[Number(gate.key.slice(6))];
    const patterns = working && checkPatterns(project, command);
    if (patterns && patterns.length && files?.length && !files.some(file => !file || file.includes('\uFFFD') || isNative(file, patterns)))
      return { reason: `Skipped ${command.trim()} because no changed file matched ${patterns.join(', ')}. It will run before landing.` };
    return { command };
  }
  const template = project.gates?.[gate.key as 'types' | 'lint' | 'tests' | 'tests_full'];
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
