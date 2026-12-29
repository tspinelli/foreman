import { isIPv4 } from 'node:net';
import { PROBLEM_KINDS } from '../worker/page-problems.ts';
import { isCategory } from './task-kinds.ts';
import { parseDecision } from './decision.ts';
import type { ModelCatalog } from './models.ts';
import { ForemanError, states } from './types.ts';
import type { Settings, Project, Task, TaskInput, RunReceipt, TaskEvent } from './types.ts';
export const object = (value: unknown): value is Record<string, any> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
export function required(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw new ForemanError(`Enter ${label}.`);
}
export function string(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string') throw new ForemanError(`The ${label} must be text.`);
}
export function taskCreationInput(input: Record<string, any>, title: string): TaskInput {
  const { request, attachments, lane, jira_key, kind, deep_review, second_opinion, backlog, links, after, from_branch, feature } = input;
  if (deep_review !== undefined && typeof deep_review !== 'boolean') throw new ForemanError('Choose whether to use Deep review.');
  return { title, request: request ?? '', attachments, lane, jira_key, kind, deep_review: deep_review === true, second_opinion, backlog: backlog === true, links, after, from_branch, feature, also_read: input.also_read, team_choice: input.team_choice };
}
export const teamChoice = (value: unknown): value is Task['team_choice'] => value === 'auto' || value === 'one' || value === 'team';
const validTeamChoice = (value: unknown, kind: unknown) => value === undefined || kind === 'research' && teamChoice(value);
export const alsoReadError = 'Choose projects from the list for Also read.';
export function taskCreationKind(input: TaskInput, prepared: boolean): void {
  if (input.also_read !== undefined && (!strings(input.also_read) || input.also_read.length > 10)) throw new ForemanError(alsoReadError);
  if (input.kind !== undefined && input.kind !== 'research' && !(input.kind === 'batch' && prepared)) throw new ForemanError('Choose a task kind.');
  if (input.deep_review && input.kind !== 'research') throw new ForemanError('Deep review is only for research tasks.');
  if (input.second_opinion !== undefined && typeof input.second_opinion !== 'boolean') throw new ForemanError('Choose whether to use Second opinion.');
  if (input.second_opinion && !input.deep_review) throw new ForemanError('Turn on Deep review to use Second opinion.');
  if (!validTeamChoice(input.team_choice, input.kind)) throw new ForemanError('Choose an Agents option for a research task.');
}
function validFile(valid: boolean, name: string): void {
  if (!valid) throw new ForemanError(`The ${name} file has missing or invalid fields.`, 500, 'INVALID_FILE');
}
const agent = (value: unknown) => value === 'codex' || value === 'claude';
const independence = (value: unknown) => value === undefined || value === 'other-provider' || value === 'other-model' || value === 'fresh-session';
const steps = ['research', 'plan', 'code', 'check', 'review', 'security'];
const checkFiles = (value: unknown) => value === undefined || Array.isArray(value) && value.every(row =>
  object(row) && typeof row.command === 'string' && strings(row.files) && row.files.every((file: string) => file.trim()));
const strings = (value: unknown) => Array.isArray(value) && value.every(x => typeof x === 'string');
const numberPart = '(?:0|[1-9][0-9]*)';
const prerelease = '(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)';
const version = `${numberPart}\\.${numberPart}\\.${numberPart}(?:-${prerelease}(?:\\.${prerelease})*)?(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?`;
const packageSpec = new RegExp(`^(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*@${version}$`);
export function podfileLockPaths(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(path => typeof path === 'string' &&
    path.split('/').at(-1) === 'Podfile.lock' && !path.includes('..') &&
    path.split('/').every(part => part && part !== '.' && !/[\\:\x00-\x1f]/.test(part)));
}
export function npmSpec(value: unknown): value is NonNullable<Task['npm']> {
  if (!object(value) || !Array.isArray(value.packages) || !value.packages.length ||
      !value.packages.every(pkg => typeof pkg === 'string' && packageSpec.test(pkg))) return false;
  return value.files === undefined || Array.isArray(value.files) && value.files.every(file => {
    if (typeof file !== 'string') return false;
    const slash = file.indexOf('/', file.indexOf('@', 1));
    const path = file.slice(slash + 1);
    return slash > 0 && value.packages.includes(file.slice(0, slash)) && !path.includes('..') &&
      path.split('/').every(part => part.length > 0 && part !== '.' && !/[\\:\x00-\x1f]/.test(part));
  });
}
const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const budget = (value: any) => object(value) && count(value.minutes) && count(value.tokens);
const date = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value));
export const modelRule = (value: any, catalog?: ModelCatalog) => object(value) && agent(value.agent) && typeof value.model === 'string' && (value.effort === undefined || ['auto', 'low', 'medium', 'high'].includes(value.effort)) && (!catalog || catalog[value.agent]?.some(model => model.id === value.model));
export const supportedRule = (value: any, catalog: ModelCatalog) => modelRule(value, catalog) && Boolean(value.model) &&
  catalog[value.agent as keyof ModelCatalog].some(model => model.id === value.model && (value.effort === undefined || value.effort === 'auto' || model.efforts?.includes(value.effort)));
export const modelRules = (value: any, catalog?: ModelCatalog) => object(value) && Object.entries(value).every(([key, rule]) => ['research', 'plan', 'execute', 'review'].includes(key) && modelRule(rule, catalog));
const categoryRules = (value: any, catalog?: ModelCatalog) => value === undefined || object(value) &&
  Object.entries(value).every(([category, rules]) => isCategory(category) && modelRules(rules, catalog));
export function mergeCategoryRules(previous: any, input: any, catalog: ModelCatalog) {
  if (!object(input)) throw new ForemanError('Choose category model rules.');
  const result = { ...previous };
  for (const [category, patch] of Object.entries(input)) {
    if (!isCategory(category)) throw new ForemanError('Choose a task category.');
    if (patch === null) { delete result[category]; continue; }
    if (!object(patch) || Object.keys(patch).some(step => !['plan', 'execute', 'review'].includes(step)) || Object.values(patch).some(rule => rule !== null && rule !== '' && !supportedRule(rule, catalog)))
      throw new ForemanError('Choose a reported model and effort, or Auto.');
    const rules = mergeModelRules(result[category], patch, catalog);
    if (Object.keys(rules).length) result[category] = rules;
    else delete result[category];
  }
  return result;
}
export const terminalApps = ['Terminal', 'iTerm', 'Ghostty', 'Warp', 'WezTerm'];
export function httpsOrigin(value: unknown): string | undefined {
  if (value === '') return value;
  // Check the original spelling before URL parsing can strip or normalize extra parts.
  if (typeof value !== 'string' || !/^https:\/\/[^/\\?#@\s\x00-\x1f\x7f]+$/i.test(value) || !URL.canParse(value)) return;
  return new URL(value).origin;
}
export function proxyAddress(value: unknown): value is string {
  return typeof value === 'string' && (value === '' || isIPv4(value) && !value.startsWith('127.') && value !== '0.0.0.0');
}
// Older or hand-edited files may leave a limit unset. Running tasks still need a full budget.
export function storedSettings(value: Settings, defaults: Settings['budget'], missing: string[] | undefined, catalog: ModelCatalog) {
  if (object(value)) {
    if (value.model_rules === undefined) value.model_rules = {};
    if (value.budget === undefined || object(value.budget)) {
      missing?.push(...Object.keys(defaults).filter(key => !Object.hasOwn(value.budget ?? {}, key)));
      value.budget = { ...defaults, ...value.budget };
    }
  }
  settingsFile(value, catalog);
}
export function settingsFile(value: any, catalog?: ModelCatalog): asserts value is Settings {
  validFile(value?.terminal_app === undefined || terminalApps.includes(value.terminal_app), 'settings');
  validFile(['board_address', 'other_address'].every(key => value?.[key] === undefined || httpsOrigin(value[key]) !== undefined), 'settings');
  validFile(value?.tailscale_login === undefined || typeof value.tailscale_login === 'string', 'settings');
  validFile(value?.proxy_address === undefined || proxyAddress(value.proxy_address), 'settings');
  validFile(value?.allowed_sign_in === undefined || typeof value.allowed_sign_in === 'string', 'settings');
  validFile(value?.folders === undefined || Array.isArray(value.folders) && value.folders.every((f: any) => object(f) && typeof f.name === 'string' && strings(f.projects)), 'settings');
  validFile(value?.cores_share_while_active === undefined || validCoresShare(value.cores_share_while_active), 'settings');
  validFile(value?.project_order === undefined || strings(value.project_order), 'settings');
  validFile(['map_stale_commits', 'map_stale_days'].every(key => value?.[key] === undefined || Number.isSafeInteger(value[key]) && value[key] > 0), 'settings');
  validFile(value?.morning_summary === undefined || typeof value.morning_summary === 'string' && (value.morning_summary === '' || /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value.morning_summary)), 'settings');
  validFile(object(value) && strings(value.projects) && (Array.isArray(value.model_rules) ? value.model_rules.every((rule: any) => modelRule(rule, catalog) && steps.includes(rule.step)) : modelRules(value.model_rules, catalog)) && (value.limits === undefined || object(value.limits) && Number.isInteger(value.limits.max_parallel) && value.limits.max_parallel > 0) && (value.landing_batch_size === undefined || Number.isInteger(value.landing_batch_size) && value.landing_batch_size >= 1 && value.landing_batch_size <= 10) && (value.test_files_at_once === undefined || testFileConcurrency(value.test_files_at_once)) && (value.related_tests_migrated === undefined || typeof value.related_tests_migrated === 'boolean') && budget(value.budget), 'settings');
  validFile(categoryRules(value.model_rules_by_category, catalog), 'category model rules');
  validFile(value.deep_review_budget === undefined || budget(value.deep_review_budget) && value.deep_review_budget.minutes > 0 && value.deep_review_budget.tokens > 0, 'deep review budget');
  if (value.providers !== undefined) {
    if (!object(value.providers) || !Object.entries(value.providers).every(([key, provider]) => agent(key) && object(provider) && Object.keys(provider).every(k => k === 'off') && (provider.off === undefined || typeof provider.off === 'boolean'))) throw new ForemanError('Choose an on or off setting for each AI provider.');
    if (value.providers.codex?.off && value.providers.claude?.off) throw new ForemanError('Keep at least one AI provider switched on.');
  }
  validFile(value.model_rules_small === undefined || modelRules(value.model_rules_small, catalog), 'settings');
  if (value.worker !== undefined) validFile(object(value.worker) && (value.worker.derived_data_root === undefined || typeof value.worker.derived_data_root === 'string') && (value.worker.worktree_root === undefined || typeof value.worker.worktree_root === 'string') && ['stagger_ms', 'poll_ms'].every(key => value.worker[key] === undefined || count(value.worker[key])) && (value.worker.executables === undefined || object(value.worker.executables) && Object.entries(value.worker.executables).every(([key, command]: [string, any]) => agent(key) && object(command) && typeof command.command === 'string' && Boolean(command.command.trim()) && (command.args === undefined || strings(command.args)))), 'settings');
}
export const validCoresShare = (value: unknown): value is number => typeof value === 'number' && value >= 0.3 && value <= 0.9;
export const testFileConcurrency = (value: any) => Number.isInteger(value) && value >= 1 && value <= 16;
const gateKeys = ['sandbox', 'picture_update', 'types', 'types_strict', 'lint', 'tests', 'tests_full', 'tests_full_at_landing', 'test_files_at_once', 'landing_limit', 'tests_always', 'tests_alone', 'sensitive'];
export const gatePolicy = (value: any) => object(value) && Object.keys(value).every(key => gateKeys.includes(key))
  && (value.sandbox === undefined || typeof value.sandbox === 'boolean')
  && (value.types_strict === undefined || typeof value.types_strict === 'boolean')
  && (value.tests_full_at_landing === undefined || typeof value.tests_full_at_landing === 'boolean')
  && (value.test_files_at_once === undefined || testFileConcurrency(value.test_files_at_once))
  && (value.landing_limit === undefined || Number.isInteger(value.landing_limit) && value.landing_limit >= 0 && value.landing_limit <= 10)
  && ['tests_always', 'tests_alone'].every(key => value[key] === undefined || fileList(value[key]))
  && ['types', 'lint', 'tests', 'tests_full', 'picture_update'].every(key => value[key] === undefined || typeof value[key] === 'string')
  && (value.sensitive === undefined || strings(value.sensitive));
export const tryTargets = (value: any) => Array.isArray(value) && value.every(target => object(target) && typeof target.name === 'string' && target.name.trim() && typeof target.full === 'string' && target.full.trim() && (target.fast === undefined || typeof target.fast === 'string' && target.fast.trim()) && (target.native === undefined || strings(target.native)))
  && value.every(target => target.clean_flag === undefined || typeof target.clean_flag === 'string')
  && new Set(value.map(target => target.name)).size === value.length && value.filter(target => target.full.includes('{device}')).length <= 1
  && value.every(target => !target.fast || !target.full.includes('{device}') && !target.fast.includes('{device}'));
const preparationPath = (path: string) => Boolean(path) && !path.startsWith('/') && !path.includes('\\') && !path.split('/').includes('..');
export const preparationPolicy = (value: any) => object(value) && Object.keys(value).every(key => ['packages', 'pods', 'generated', 'generated_from', 'pod_command', 'install_command', 'build_dir'].includes(key)) && ['packages', 'pods', 'generated'].every(key => value[key] === undefined || strings(value[key]) && value[key].every(preparationPath)) && (value.generated_from === undefined || object(value.generated_from) && Object.entries(value.generated_from).every(([path, sources]) => preparationPath(path) && Array.isArray(sources) && strings(sources) && sources.length && sources.every(preparationPath))) && ['pod_command', 'install_command', 'build_dir'].every(key => value[key] === undefined || typeof value[key] === 'string');
export function validFileAccess(value: unknown) {
  return object(value) && Object.entries(value).every(([path, allow]) =>
    typeof allow === 'boolean' && path.split(/[\\/]/).every(part => part && part !== '.' && part !== '..' && part !== '.git'));
}

export const buildGatePolicy = (build: any) => object(build) && typeof build.enabled === 'boolean' && typeof build.command === 'string' && (!build.enabled || Boolean(build.command.trim()));
export const fastLanePolicy = (v: unknown) => object(v) && Object.keys(v).every(key => ['off', 'lines', 'files'].includes(key)) && (v.off === undefined || typeof v.off === 'boolean')
  && ['lines', 'files'].every(key => v[key] === undefined || Number.isSafeInteger(v[key]) && v[key] > 0);

const taskPrefix = (value: unknown) => typeof value === 'string' && /^[a-z0-9]+$/.test(value);
const releaseNotesPath = (value: unknown) => typeof value === 'string' && fileList([value]) && !value.includes('..') && !/[:\x7f]|(?:^|\/)\.git(?:\/|$)/i.test(value);

export const screenProofDeviceRequired = 'The command must name the simulator with {device} so Maestro never picks a real device.';
const screenProofPolicy = (value: unknown) => object(value) && typeof value.enabled === 'boolean' && typeof value.command === 'string';

export function validateProjectInput(candidate: Project) {
  if (candidate.research_team !== undefined && typeof candidate.research_team !== 'boolean') throw new ForemanError('Choose whether Foreman may use research teams.');
  if (candidate.xcode_cache !== undefined && typeof candidate.xcode_cache !== 'boolean') throw new ForemanError('Choose whether to use the Xcode compilation cache.');
  const proof = candidate.screen_proof;
  if (proof !== undefined) {
    if (!screenProofPolicy(proof)) throw new ForemanError('Choose whether to take simulator screenshots and enter the command as text.');
    if (proof.enabled || proof.command.trim()) {
      if (!proof.command.includes('{device}')) throw new ForemanError(screenProofDeviceRequired);
      if (!proof.command.includes('{flow}') || !proof.command.includes('{out}')) throw new ForemanError('Include {flow} for the steps file and {out} for the screenshots folder.');
    }
  }
  if (candidate.fast_lane !== undefined && !fastLanePolicy(candidate.fast_lane)) throw new ForemanError('Choose positive whole numbers for the quick change limits.');
  if (candidate.keep_finished_days !== undefined && (!Number.isInteger(candidate.keep_finished_days) || candidate.keep_finished_days < 0 || candidate.keep_finished_days > 30)) throw new ForemanError('Keep finished copies must be a whole number from 0 to 30 days.');
  required(candidate.name, 'a project name'); required(candidate.repo, 'a repository path');
  for (const key of ['subdir', 'setup', 'rules'] as const) string(candidate[key], key);
  if (!checkFiles(candidate.check_files)) throw new ForemanError('Enter one file pattern per line for each check.');
  if (!strings(candidate.checks)) throw new ForemanError('Checks must be a list of commands.');
  if (typeof candidate.release_notes_file === 'string') candidate.release_notes_file = candidate.release_notes_file.trim();
  if (candidate.release_notes_file === '') delete candidate.release_notes_file;
  if (candidate.release_notes_file !== undefined && !releaseNotesPath(candidate.release_notes_file))
    throw new ForemanError('Enter the release notes file as a path inside the project, for example release-notes/builds.json.');
  if (candidate.android_command !== undefined) {
    string(candidate.android_command, 'Android command');
    candidate.android_command = candidate.android_command.trim();
    if (!candidate.android_command) delete candidate.android_command;
    else if (candidate.android_command.length > 2000 || /[\r\n\0]/.test(candidate.android_command))
      throw new ForemanError('Enter the Android command on one line, using at most 2,000 characters.');
  }
  if (candidate.release_target === '') delete candidate.release_target;
  if (candidate.release_target !== undefined && (!tryTargets(candidate.try) || !candidate.try?.some(target => target.name === candidate.release_target)))
    throw new ForemanError('Choose a release build target from the Try it list.');
  if (candidate.release_launch_check !== undefined && typeof candidate.release_launch_check !== 'boolean') throw new ForemanError('Choose whether to run the release build launch check.');
  if (candidate.release_launch_command !== undefined) {
    string(candidate.release_launch_command, 'release simulator build command');
    candidate.release_launch_command = candidate.release_launch_command.trim();
    if (!candidate.release_launch_command) delete candidate.release_launch_command;
  }
  if (candidate.task_prefix === '') delete candidate.task_prefix;
  if (candidate.task_prefix !== undefined && !taskPrefix(candidate.task_prefix)) throw new ForemanError('Use lowercase letters and digits only for the task prefix.');
}

export function projectFile(value: any, catalog?: ModelCatalog): asserts value is Project {
  validFile(value.task_prefix === undefined || taskPrefix(value.task_prefix), 'project task prefix');
  validFile(value.fast_lane === undefined || fastLanePolicy(value.fast_lane), 'quick change settings');
  validFile(value.xcode_cache === undefined || typeof value.xcode_cache === 'boolean', 'Xcode compilation cache');
  validFile(value.keep_release_cache === undefined || typeof value.keep_release_cache === 'boolean', 'release cache retention');
  validFile(value.keep_finished_days === undefined || Number.isInteger(value.keep_finished_days) && value.keep_finished_days >= 0 && value.keep_finished_days <= 30, 'finished copy retention');
  validFile(value.project_map === undefined || typeof value.project_map === 'boolean', 'project map setting');
  validFile(value.approve_plans_automatically === undefined || typeof value.approve_plans_automatically === 'boolean', 'automatic plan approval setting');
  validFile(value.standing_spec === undefined || typeof value.standing_spec === 'boolean', 'standing spec setting');
  validFile(value.plan_critic === undefined || typeof value.plan_critic === 'boolean', 'plan check setting');
  validFile(value.research_web === undefined || typeof value.research_web === 'boolean', 'research web setting');
  validFile(value.research_team === undefined || typeof value.research_team === 'boolean', 'research team setting');
  validFile(value.research_budget === undefined || budget(value.research_budget) && value.research_budget.minutes > 0 && value.research_budget.tokens > 0, 'research budget');
  validFile(object(value) && ['id', 'name', 'repo', 'subdir', 'setup', 'rules'].every(key => typeof value[key] === 'string') && Boolean(value.name.trim()) && strings(value.checks) && agent(value.agent) && (!value.jira || object(value.jira) && (value.jira.site === undefined || typeof value.jira.site === 'string') && typeof value.jira.project === 'string' && [value.jira, ...(Array.isArray(value.jira.also) ? value.jira.also : value.jira.also === undefined ? [] : [null])].every(flow => object(flow) && typeof flow.project === 'string' && ['start_status', 'done_status', 'done_assignee', 'done_assignee_name'].every(key => flow[key] === undefined || typeof flow[key] === 'string'))), 'project');
  validFile((value.share_agents === undefined || validFileAccess(value.share_agents)) && (value.share === undefined || strings(value.share)) && (value.try === undefined || tryTargets(value.try)), 'project');
  validFile(value.android_command === undefined || typeof value.android_command === 'string', 'Android command');
  validFile(value.release_target === undefined || typeof value.release_target === 'string', 'release build target');
  validFile(value.release_notes_file === undefined || value.release_notes_file === '' || releaseNotesPath(value.release_notes_file), 'repo release notes path');
  validFile(value.release_launch_check === undefined || typeof value.release_launch_check === 'boolean', 'release build launch check');
  validFile(value.release_launch_command === undefined || typeof value.release_launch_command === 'string', 'release simulator build command');
  validFile(value.docs_folders === undefined || fileList(value.docs_folders), 'documentation folders');
  validFile(value.reference === undefined || strings(value.reference), 'reference paths');
  validFile(value.gates === undefined || gatePolicy(value.gates), 'project');
  validFile(value.test_isolation === undefined || Array.isArray(value.test_isolation) && value.test_isolation.every((entry: any) =>
    object(entry) && fileList([entry.file]) && count(entry.at) && typeof entry.learned === 'boolean'
    && ['task', 'test', 'failure'].every(key => typeof entry[key] === 'string')), 'learned test isolation');
  validFile(value.load_flaky === undefined || Array.isArray(value.load_flaky) && value.load_flaky.every((entry: any) =>
    object(entry) && typeof entry.test === 'string' && typeof entry.task === 'string' && count(entry.count) && count(entry.last)), 'tests that passed alone');
  validFile(value.screen_proof === undefined || screenProofPolicy(value.screen_proof), 'screen proof settings');
  validFile(value.prepare === undefined || preparationPolicy(value.prepare), 'project preparation');
  validFile(value.build_gate === undefined || buildGatePolicy(value.build_gate), 'project build gate');
  validFile(value.last_full_build_ms === undefined || count(value.last_full_build_ms), 'project build duration');
  validFile(categoryRules(value.model_rules_by_category, catalog), 'category model rules');
  if (value.model_rules !== undefined) validFile(modelRules(value.model_rules, catalog), 'project');
  if (value.model_rules_small !== undefined) validFile(modelRules(value.model_rules_small, catalog), 'project');
  validFile(value.keep_local_base === undefined || typeof value.keep_local_base === 'boolean', 'project');
  validFile(checkFiles(value.check_files), 'project');
  validFile(value.checks_one_at_a_time === undefined || typeof value.checks_one_at_a_time === 'boolean', 'project');
  const trial = value.effort_trial;
  validFile(trial === undefined || object(trial) && ['plan', 'code', 'review'].includes(trial.step) && date(trial.started) && (trial.category === undefined || isCategory(trial.category)) &&
    (trial.id === undefined || typeof trial.id === 'string' && Boolean(trial.id)) &&
    (trial.arms === undefined ? ['low', 'medium', 'high'].includes(trial.effort) : Array.isArray(trial.arms) && trial.arms.length === 2 && trial.arms.every((rule: any) => modelRule(rule, catalog))), 'effort trial');
  validFile(value.shared_rules === undefined || typeof value.shared_rules === 'string', 'project');
  validFile(value.release_checks === undefined || strings(value.release_checks), 'project release checks');
  validFile(value.disabled_skills === undefined || strings(value.disabled_skills), 'project');
  validFile(value.color === undefined || typeof value.color === 'string', 'project');
  validFile((value.last_build === undefined || typeof value.last_build === 'string') && (value.release_style === undefined || typeof value.release_style === 'string') && (value.release === undefined || typeof value.release === 'string') && (value.exports === undefined || Array.isArray(value.exports) && value.exports.every((item: any) => object(item) && ['name', 'command', 'file'].every(key => typeof item[key] === 'string' && item[key].trim()))), 'project');
}
export function plannedAreas(value: unknown, files?: string[]) {
  return value === undefined || object(value) && Object.entries(value).every(([path, areas]) =>
    files?.includes(path) && Array.isArray(areas) && areas.length <= 20 && areas.every(a => typeof a === 'string' && a.trim() && a.length <= 160));
}
export function fileList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(path => typeof path === 'string' && !/[\\\x00-\x1f]/.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..'));
}
export const safeBranch = (name: unknown): name is string => typeof name === 'string' && /^[\w./-]+$/.test(name) && !name.includes('..') && !name.startsWith('-');
export function dropStaleSnooze(task: Task) {
  if (task.snooze && (!task.needs_you || task.snooze.state !== task.state || task.snooze.reason !== task.needs_you_reason)) delete task.snooze;
}
export function taskFile(value: any): asserts value is Task {
  validFile(value.snooze === undefined || object(value.snooze) && states.includes(value.snooze.state) && typeof value.snooze.reason === 'string' && (value.snooze.until === undefined || date(value.snooze.until)), 'task snooze');
  validFile(value.also_read === undefined || strings(value.also_read), 'Also read projects');
  validFile(value.lane === undefined || ['fast', 'full'].includes(value.lane), 'task lane');
  validFile(value.lane_source === undefined || ['owner', 'auto'].includes(value.lane_source), 'task lane choice');
  validFile(value.lane_exit === undefined || typeof value.lane_exit === 'string', 'task lane reason');
  validFile(value.change_size === undefined || object(value.change_size) && [value.change_size.lines, value.change_size.files].every(n => Number.isSafeInteger(n) && n >= 0), 'task change size');
  validFile(value.screenshots_missing === undefined || typeof value.screenshots_missing === 'string', 'screenshot reason');
  const check = value.page_check;
  validFile(check === undefined || object(check) && date(check.at) && [check.pages, check.notes, check.unchecked, check.would_block].every(strings) &&
    (check.duration_ms === undefined || Number.isSafeInteger(check.duration_ms) && check.duration_ms >= 0) &&
    typeof check.incomplete === 'boolean' && typeof check.own_screen === 'boolean' && object(check.verdicts) && Object.values(check.verdicts).every(v => v === 'real' || v === 'false') &&
    (check.speed === undefined || Array.isArray(check.speed) && check.speed.every((s: any) => object(s) && check.pages.includes(s.page) && ['before', 'after'].includes(s.side) &&
      [s.frames, s.longest_ms, s.long_tasks, s.idle_frames].every(n => Number.isSafeInteger(n) && n >= 0) && (s.data === undefined || typeof s.data === 'string'))) &&
    (check.problems === undefined || Array.isArray(check.problems) && check.problems.every((p: any) => object(p) &&
      ['before', 'after'].includes(p.side) && PROBLEM_KINDS.includes(p.kind) && typeof p.page === 'string' && typeof p.text === 'string')) &&
    Array.isArray(check.screenshots) && check.screenshots.every((s: any) => object(s) && check.pages.includes(s.page) && typeof s.path === 'string' && ['before', 'after'].includes(s.side) && typeof s.name === 'string' &&
      (s.width === undefined || Number.isSafeInteger(s.width) && s.width > 0) && (s.theme === undefined || ['light', 'dark'].includes(s.theme))), 'page check');
  const view = (v: any) => object(v) && typeof v.page === 'string' && Number.isSafeInteger(v.width) && v.width > 0 && ['light', 'dark'].includes(v.theme);
  const percent = (n: unknown) => typeof n === 'number' && n >= 0 && n <= 100;
  validFile(check?.views === undefined || Array.isArray(check.views) && check.views.every((v: any) => view(v) && check.pages.includes(v.page) &&
    typeof v.changed === 'boolean' && Array.isArray(v.regions) && v.regions.length <= 8 &&
    v.regions.every((r: any) => object(r) && [r.x, r.y, r.width, r.height].every(percent))), 'page check screenshot comparisons');
  validFile(check?.layout === undefined || object(check.layout) && [check.layout.added, check.layout.existing, check.layout.uncompared].every(items =>
    Array.isArray(items) && items.every(f => view(f) && [f.rule, f.selector, f.label, f.element, f.message].every(s => typeof s === 'string'))), 'page check layout findings');
  validFile(value.base_check_priority === undefined || date(value.base_check_priority), 'base check priority');
  validFile(value.started_at === undefined || date(value.started_at), 'task start time');
  validFile(value.from_branch === undefined || safeBranch(value.from_branch), 'source branch');
  const copied = value.from_branch_copied;
  validFile(copied === undefined || object(copied) && safeBranch(copied.branch) && typeof copied.head === 'string' && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(copied.head) && Number.isSafeInteger(copied.commits) && copied.commits >= 0, 'copied branch');
  validFile(value.category === undefined || isCategory(value.category), 'task category');
  validFile(value.category_source === undefined || ['plan', 'owner'].includes(value.category_source), 'category source');
  validFile(value.context_trial === undefined || object(value.context_trial) && Object.entries(value.context_trial).every(
    ([key, side]) => ['notes', 'map'].includes(key) && ['with', 'without'].includes(side as string)), 'context trial assignment');
  const arm = value.trial_arm;
  validFile(arm === undefined || object(arm) && typeof arm.trial === 'string' && ['plan','code','review'].includes(arm.step) && [0,1].includes(arm.arm) && modelRule(arm.rule), 'trial arm');
  validFile(value.revert_applied === undefined || typeof value.revert_applied === 'boolean', 'applied undo');
  validFile(value.unlanded === undefined || Number.isSafeInteger(value.unlanded) && value.unlanded > 0, 'unlanded file count');
  validFile(value.stopping === undefined || value.stopping === true, 'checking before finishing');
  for (const [field, id] of [['reverts', 'task'], ['undone', 'by']]) {
    const link = value[field];
    validFile(link === undefined || object(link) && typeof link[id] === 'string' && typeof link.commit === 'string' && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(link.commit), field);
  }
  validFile(value.outcome === undefined || ['code', 'decision', 'research', 'staged'].includes(value.outcome), 'plan outcome');
  validFile(value.outcome !== 'staged' || Array.isArray(value.stages) && value.stages.length === 2 && value.stages.every((stage: any, i: number) => object(stage) && stage.outcome === (i ? 'code' : 'decision') && typeof stage.what === 'string' && stage.what.trim()), 'plan stages');
  validFile(value.files === undefined || fileList(value.files) && value.files.length <= 100, 'planned files');
  const prior = value.replan;
  validFile(prior === undefined || object(prior) && ['small', 'medium', 'large'].includes(prior.size) && (prior.outcome === undefined || ['code', 'decision', 'research', 'staged'].includes(prior.outcome)) && (prior.files === undefined || fileList(prior.files)) && typeof prior.plan === 'string' && (prior.same_scope === undefined || typeof prior.same_scope === 'boolean'), 'previous plan');
  validFile(prior?.refresh === undefined || typeof prior.refresh === 'boolean', 'plan refresh');
  validFile(plannedAreas(value.areas, value.files), 'planned areas');
  validFile(value.feature === undefined || typeof value.feature === 'string' && /^feature\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.feature), 'feature branch');
  const featureWork = value.feature_work;
  validFile(featureWork === undefined || object(featureWork) && value.feature === undefined &&
    safeBranch(featureWork.branch) &&
    (featureWork.action === 'try' || /^feature\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(featureWork.branch)) &&
    ['sync', 'finish', 'try'].includes(featureWork.action) &&
    [featureWork.tip, featureWork.reviewed_base, featureWork.reviewed_tree].every(ref => ref === undefined || typeof ref === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(ref)), 'feature work');
  validFile(value.overlap_ran === undefined || strings(value.overlap_ran), 'parallel tasks');
  validFile(value.overlap === undefined || object(value.overlap) && typeof value.overlap.task === 'string' && fileList(value.overlap.files)
    && (value.overlap.why === undefined || typeof value.overlap.why === 'string')
    && (value.overlap.since === undefined || Number.isFinite(Date.parse(value.overlap.since)))
    && (value.overlap.expected_minutes === undefined || Number.isInteger(value.overlap.expected_minutes) && value.overlap.expected_minutes > 0), 'overlap');
  validFile(value.overlap_ok === undefined || typeof value.overlap_ok === 'boolean', 'overlap override');
  validFile(value.merge_with === undefined || typeof value.merge_with === 'string', 'conflicting landing');
  const secrets = value.secrets;
  validFile(secrets === undefined || object(secrets) && (secrets.sent_back === undefined || secrets.sent_back === true) && ['found', 'allowed'].every(key =>
    secrets[key] === undefined || Array.isArray(secrets[key]) && secrets[key].every((entry: unknown) =>
      object(entry) && typeof entry.rule === 'string' && typeof entry.file === 'string' &&
      (key === 'allowed' || Number.isSafeInteger(entry.line) && entry.line > 0))), 'landing secrets');
  validFile(value.resolve_files === undefined || fileList(value.resolve_files) && value.resolve_files.length > 0, 'conflicted files');
  const review = value.merge_review;
  validFile(review === undefined || object(review) && fileList(review.files) && review.files.length > 0 && ['head', 'incoming', 'index'].every(key => typeof review[key] === 'string') && strings(review.hashes) && review.hashes.length === review.files.length && review.hashes.every((hash: string) => /^[a-f0-9]{64}$/.test(hash)) && (review.with === undefined || typeof review.with === 'string') && (review.approved === undefined || typeof review.approved === 'boolean')
    && (review.checks === undefined || object(review.checks) && strings(review.checks.passed)
      && (review.checks.failed === undefined || Array.isArray(review.checks.failed)
        && review.checks.failed.every((check: unknown) => object(check) && typeof check.name === 'string' && typeof check.output === 'string'))), 'merge review');
  for (const ids of [value.after, value.after_hint]) validFile(ids === undefined || strings(ids) && ids.length <= 10 && ids.every((id: string) => /^[a-z0-9]+-\d{4}$/.test(id)), 'task dependencies');
  validFile(value.arbitration === undefined || object(value.arbitration) && Object.entries(value.arbitration).every(([gate, entry]) =>
    ['review', 'security'].includes(gate) && object(entry) && ['ruled', 'scoped', 'decision', 'final', 'accepted'].includes(entry.phase)
    && date(entry.at) && typeof entry.review_id === 'string' && agent(entry.agent) && typeof entry.model === 'string' && typeof entry.distinct === 'boolean'
    && (entry.scoped_review_id === undefined || typeof entry.scoped_review_id === 'string') && object(entry.created)
    && Object.values(entry.created).every(id => typeof id === 'string' && /^[a-z0-9]+-\d{4}$/.test(id))
    && Array.isArray(entry.rulings) && entry.rulings.every((r: any) => object(r) && ['id', 'text', 'reason'].every(k => typeof r[k] === 'string')
      && ['must-fix', 'follow-up', 'foreman', 'wrong'].includes(r.kind) && (r.kind !== 'must-fix' || typeof r.fix === 'string')
      && (!['follow-up', 'foreman'].includes(r.kind) || typeof r.title === 'string' && typeof r.request === 'string'))), 'review arbitration');
  if (value.decision !== undefined || value.state === 'decision') parseDecision(value.decision);
  validFile(value.retry_choice === undefined || typeof value.retry_choice === 'string' && value.retry_choice.trim().length > 0, 'retry choice');
  validFile(value.agent_note === undefined || typeof value.agent_note === 'string', 'task agent note');
  validFile(value.backlog === undefined || typeof value.backlog === 'boolean', 'task backlog');
  validFile(value.backlog_ordered === undefined || typeof value.backlog_ordered === 'boolean', 'task backlog order');
  validFile(value.rank === undefined || typeof value.rank === 'number' && Number.isFinite(value.rank), 'task rank');
  validFile(value.links === undefined || strings(value.links) && value.links.length <= 20 && value.links.every((link: string) => (/^https?:\/\//.test(link) || /^[a-z0-9]+-\d{4}$/.test(link)) && link.length <= 2000), 'task links');
  validFile(value.kind === undefined || value.kind === 'research' || value.kind === 'batch' && object(value.batch) && strings(value.batch.items), 'task kind');
  validFile(value.from_research === undefined || typeof value.from_research === 'string', 'task research link');
  validFile(value.deep_review === undefined || value.kind === 'research' && modelRule(value.deep_review), 'task deep review');
  validFile(value.second_opinion === undefined || value.deep_review && modelRule(value.second_opinion) &&
    (value.team?.automatic_second_opinion || value.second_opinion.agent !== value.deep_review.agent), 'task second opinion');
  validFile(validTeamChoice(value.team_choice, value.kind), 'task Agents choice');
  validFile(value.team === undefined || value.kind === 'research' && researchTeamFile(value.team), 'task research team');
  validFile(value.mismatch === undefined || object(value.mismatch) && ['project', 'reason'].every(key => typeof value.mismatch[key] === 'string' && value.mismatch[key].trim()) && (value.mismatch.handoff === undefined || typeof value.mismatch.handoff === 'string'), 'task mismatch');
  validFile(value.research === undefined || object(value.research) && ['note', 'follow_up'].every(key => value.research[key] === undefined || typeof value.research[key] === 'string') && (value.research.seen === undefined || typeof value.research.seen === 'boolean') && (value.research.created === undefined || strings(value.research.created)), 'task research');
  if (value.research?.report !== undefined) researchReport(value.research.report);
  validFile(object(value) && ['id', 'project', 'title', 'model', 'needs_you_reason', 'request', 'plan', 'result', 'owner_notes'].every(key => typeof value[key] === 'string') && /^[a-z0-9]+-\d{4}$/.test(value.id) && Boolean(value.title.trim()) && states.includes(value.state) && typeof value.needs_you === 'boolean' && ['direct', 'jira'].includes(value.source) && ['small', 'medium', 'large'].includes(value.size) && Array.isArray(value.steps) && value.steps.every((step: any) => steps.includes(step)) && agent(value.agent) && budget(value.budget) && date(value.created) && date(value.updated) && ['branch', 'base', 'worktree', 'jira_key', 'build'].every(key => value[key] === undefined || typeof value[key] === 'string'), 'task');
  validFile(value.options === undefined || Array.isArray(value.options) && value.options.every((o: unknown) => object(o) && ['title', 'request'].every(key => typeof o[key] === 'string' && o[key].trim()) && ['small', 'medium', 'large'].includes(o.size) && (o.task === undefined || typeof o.task === 'string')), 'task options');
  validFile(value.questions === undefined || strings(value.questions) && value.questions.length > 0 && value.questions.length <= 4 && value.questions.every((question: string) => question.trim()), 'task');
  validFile(value.question_reasons === undefined || strings(value.question_reasons) && value.question_reasons.length === value.questions?.length, 'task question reasons');
  validFile(value.pending_base_dependencies === undefined || strings(value.pending_base_dependencies) && value.pending_base_dependencies.every((id: string) => /^[a-z0-9]+-\d{4}$/.test(id)), 'task base dependencies');
  validFile(value.check_merge === undefined || typeof value.check_merge === 'boolean', 'task');
  validFile(value.merged_base === undefined || typeof value.merged_base === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.merged_base), 'task merged base');
  validFile(value.landing === undefined || object(value.landing) && typeof value.landing.checks_pending === 'boolean' && (value.landing.review_head === undefined || typeof value.landing.review_head === 'string' && /^[a-f0-9]{40,64}$/.test(value.landing.review_head)), 'task');
  validFile(value.declined === undefined || typeof value.declined === 'boolean', 'task');
  validFile(value.auto_plan === undefined || typeof value.auto_plan === 'boolean', 'task');
  validFile(value.lockfiles === undefined || podfileLockPaths(value.lockfiles), 'task CocoaPods lockfiles');
  validFile(value.package_plan_done === undefined || typeof value.package_plan_done === 'boolean', 'package recovery plan');
  validFile(value.package_fact === undefined || typeof value.package_fact === 'string', 'missing package fact');
  validFile(value.npm === undefined || npmSpec(value.npm), 'task npm metadata');
  for (const key of ['plan_risk', 'plan_risk_approved', 'plan_risk_pending'] as const)
    validFile(value[key] === undefined || ['low', 'normal', 'high'].includes(value[key]), 'plan risk');
  validFile(value.plan_auto_approved === undefined || typeof value.plan_auto_approved === 'boolean', 'plan approval');
  validFile(value.plan_findings === undefined || planFindings(value.plan_findings), 'plan findings');
  validFile(value.requested_gates === undefined || strings(value.requested_gates) && value.requested_gates.every((key: string) => ['types', 'lint', 'tests', 'review', 'security'].includes(key)), 'task');
  validFile(value.build_runs === undefined || Array.isArray(value.build_runs) && value.build_runs.every((run: unknown) => object(run) && date(run.at) && count(run.ms) && typeof run.ok === 'boolean'), 'task build runs');
  validFile(value.gates === undefined || Array.isArray(value.gates) && value.gates.every((gate: unknown) => object(gate) && (gate.ms === undefined || count(gate.ms)) && (gate.built_at === undefined || date(gate.built_at)) && (gate.commit === undefined || typeof gate.commit === 'string') && independence(gate.independence) && ['key', 'name', 'why', 'detail'].every(key => typeof gate[key] === 'string') && ['pending', 'running', 'passed', 'failed', 'skipped', 'overridden'].includes(gate.status) && Number.isInteger(gate.rounds) && gate.rounds >= 0 && gate.rounds <= (value.arbitration?.[gate.key] ? 4 : 2) && (gate.log === undefined || typeof gate.log === 'string')), 'task gates');
  validFile(['check_steps', 'watch_for'].every(key => value[key] === undefined || strings(value[key])), 'task');
  validFile(value.trying === undefined || object(value.trying) && date(value.trying.since) && typeof value.trying.running === 'boolean' && ['output', 'target', 'reason'].every(key => typeof value.trying[key] === 'string') && ['fast', 'full'].includes(value.trying.mode), 'task');
  const worker = value.worker;
  if (worker !== undefined) validFile(object(worker) && typeof worker.epoch === 'string' && count(worker.spent_ms) && count(worker.tokens) && (!worker.pause || object(worker.pause) && agent(worker.pause.agent) && ['auth', 'limit', 'upgrade'].includes(worker.pause.kind) && count(worker.pause.until) && (worker.pause.since === undefined || count(worker.pause.since))) && (!worker.process || object(worker.process) && Number.isInteger(worker.process.pid) && worker.process.pid > 0 && (worker.process.identity === undefined || typeof worker.process.identity === 'string')) && (!worker.pending_fix || object(worker.pending_fix) && ['check', 'review'].includes(worker.pending_fix.kind) && typeof worker.pending_fix.extra === 'string'), 'task worker');
}
export function planFindings(value: unknown): value is NonNullable<Task['plan_findings']> {
  return Array.isArray(value) && value.every(item => object(item) && ['problem', 'suggestion'].every(key => typeof item[key] === 'string' && item[key].trim()));
}

export function receiptFile(value: any): asserts value is RunReceipt {
  validFile((value?.effort_requested == null || ['low', 'medium', 'high'].includes(value.effort_requested))
    && (value?.effort_source === undefined || ['auto', 'owner', 'default', 'trial', 'escalation'].includes(value.effort_source))
    && (value?.effort_reason === undefined || typeof value.effort_reason === 'string')
    && (value?.effort_reported == null || typeof value.effort_reported === 'string'), 'run effort');
  validFile(value?.context_bytes === undefined || object(value.context_bytes) && Object.values(value.context_bytes).every(n => Number.isSafeInteger(n) && count(n)), 'run context sizes');
  validFile(value?.exploration === undefined || object(value.exploration) && count(value.exploration.reads) && count(value.exploration.searches) && (value.exploration.edited === undefined || typeof value.exploration.edited === 'boolean'), 'run exploration');
  validFile((value?.map_notes_opened === undefined || strings(value.map_notes_opened)) && (value?.map_index === undefined || typeof value.map_index === 'boolean'), 'run map usage');
  validFile((value?.notes_opened === undefined || strings(value.notes_opened)) && (value?.notes_index_chars === undefined || count(value.notes_index_chars)), 'run note usage');
  validFile(independence(value?.independence), 'run independence');
  validFile(value?.probe_files === undefined || strings(value.probe_files), 'run probe files');
  validFile(value?.skills_used === undefined || strings(value.skills_used), 'run receipt');
  validFile(object(value) && Number.isInteger(value.run) && value.run > 0 && agent(value.agent) && typeof value.model === 'string' && (steps.includes(value.step) || value.step === 'arbiter' || value.step === 'critic' || value.step === 'chat' || value.step === 'mapping') && date(value.started) && (value.ended === null || date(value.ended)) && (value.exit === null || Number.isInteger(value.exit)) && object(value.tokens) && ['input', 'cached', 'output'].every(key => count(value.tokens[key])) && strings(value.commits) && typeof value.session_id === 'string', 'run receipt');
  validFile((value.process_pid === undefined || Number.isInteger(value.process_pid) && value.process_pid > 0) && ['process_identity', 'budget_epoch'].every(key => value[key] === undefined || typeof value[key] === 'string'), 'run receipt');
}
export function eventFile(value: any): asserts value is TaskEvent {
  validFile(object(value) && date(value.t) && typeof value.type === 'string' && typeof value.text === 'string' && Boolean(value.text.trim()) && object(value.data), 'event');
}

/** Empty step values restore inheritance; a CLI default is an explicit rule with model: ''. */
export function mergeModelRules(previous: any, input: any, catalog: ModelCatalog) {
  if (!object(input)) throw new ForemanError('Send model rules as an object.');
  const rules = { ...previous };
  for (const [step, rule] of Object.entries(input)) {
    if (!['research', 'plan', 'execute', 'review'].includes(step)) throw new ForemanError('Choose planning, coding or review.');
    if (rule === null || rule === '') delete rules[step];
    else {
      if (!modelRule(rule, catalog)) throw new ForemanError('Choose an agent and a model from the available models.');
      rules[step] = { agent: rule.agent, model: rule.model, ...(rule.effort ? { effort: rule.effort } : {}) };
    }
  }
  return rules;
}

export class InvalidResearchReport extends ForemanError {}

function researchTeamFile(value: unknown) {
  const count = (n: unknown) => Number.isSafeInteger(n) && Number(n) >= 0;
  return object(value) && ['deep', 'research'].includes(value.kind) && typeof value.reason === 'string' &&
    ['split', 'parts', 'report', 'finished'].includes(value.phase) &&
    ['cap', 'started', 'after_run', 'spent_before', 'tokens_total', 'tokens_overhead', 'agent_ms', 'elapsed_ms'].every(key => count(value[key])) &&
    (value.split_run === undefined || count(value.split_run)) &&
    ['reconcile', 'automatic_second_opinion'].every(key => value[key] === undefined || typeof value[key] === 'boolean') &&
    Array.isArray(value.parts) && value.parts.length <= value.cap && value.parts.every(part => object(part) &&
      typeof part.question === 'string' && typeof part.reason === 'string' && strings(part.areas) &&
      ['starting', 'running', 'done', 'failed', 'withdrawn', 'skipped'].includes(part.state) &&
      ['run', 'tokens', 'agent_ms'].every(key => part[key] === undefined || count(part[key])) &&
      ['model', 'answer'].every(key => part[key] === undefined || typeof part[key] === 'string') &&
      (part.findings === undefined || strings(part.findings)));
}

/** Reject malformed reports; preserve source gaps as visible warnings. Finding references are one-based. */
export function researchReport(value: any): import('./types.ts').ResearchReport {
  const text = (v: any) => typeof v === 'string' && Boolean(v.trim());
  const list = (v: any, check: (x: any) => boolean) => Array.isArray(v) && v.every(check);
  const field = (name: string, valid: boolean) => {
    if (!valid) throw new InvalidResearchReport(`The research report has missing or invalid fields: ${name}.`);
  };
  const rows = (name: string, check: (row: Record<string, any>, path: string) => void) => {
    const items = value[name];
    field(name, Array.isArray(items));
    items.forEach((row: any, i: number) => {
      const path = `${name}[${i + 1}]`;
      field(path, object(row));
      check(row, path);
    });
  };
  field('report', object(value));
  for (const key of ['question', 'short_answer', 'recommendation']) field(key, text(value[key]));
  if (value.confidence !== undefined) {
    field('confidence', object(value.confidence));
    field('confidence.level', ['High', 'Medium', 'Low'].includes(value.confidence.level));
    field('confidence.basis', text(value.confidence.basis));
  }
  field('method', value.method === undefined || text(value.method));
  field('looked_at', value.looked_at === undefined || list(value.looked_at, text));
  field('probe_files', value.probe_files === undefined || list(value.probe_files, text));
  if (value.verdicts !== undefined) rows('verdicts', (v, path) => {
    field(path + '.item', text(v.item));
    field(path + '.verdict', ['Confirmed', 'Wrong', 'Unproven'].includes(v.verdict));
    field(path + '.reason', text(v.reason));
  });
  rows('findings', (f, path) => {
    field(path + '.title', text(f.title));
    field(path + '.detail', text(f.detail));
    field(path + '.severity', f.severity === undefined || ['P1', 'P2', 'P3'].includes(f.severity));
    field(path + '.evidence', f.evidence === undefined || ['ran', 'read'].includes(f.evidence));
    field(path + '.ran', f.evidence === 'ran' ? text(f.ran) : f.ran == null || typeof f.ran === 'string');
    field(path + '.not_run', f.not_run == null || typeof f.not_run === 'string');
    field(path + '.sources', list(f.sources, s => object(s) && text(s.title) &&
      (text(s.path) || text(s.url) && /^https?:\/\//.test(s.url) && text(s.accessed) && Number.isFinite(Date.parse(s.accessed)))));
  });
  rows('options', (o, path) => {
    field(path + '.name', text(o.name));
    field(path + '.tradeoffs', text(o.tradeoffs));
  });
  field('uncertain', strings(value.uncertain));
  field('flags', strings(value.flags));
  field('feature_name', value.feature_name === undefined || text(value.feature_name) && value.feature_name.length <= 100);
  field('suggestion_note', value.suggestion_note === undefined || text(value.suggestion_note) && value.suggestion_note.length <= 250);
  rows('proposals', (p, path) => {
    field(path + '.title', text(p.title));
    field(path + '.request', text(p.request));
    field(path + '.size', ['small', 'medium', 'large'].includes(p.size));
    field(path + '.alternative', p.alternative === undefined || typeof p.alternative === 'boolean');
    field(path + '.order_reason', p.order_reason === undefined || text(p.order_reason) && p.order_reason.length <= 250);
    field(path + '.finding', Number.isInteger(p.finding) && p.finding >= 1 && p.finding <= value.findings.length);
  });
  const report = structuredClone(value);
  report.findings.forEach((f: any, i: number) => {
    if (!f.sources.length) report.flags.push(`Finding ${i + 1} has no sources`);
    if (['P1', 'P2'].includes(f.severity) && f.evidence !== 'ran' && !text(f.not_run))
      report.flags.push(`Finding ${i + 1} (${f.severity}) gives no reason a probe was not run.`);
  });
  report.flags = [...new Set(report.flags)];
  return report as import('./types.ts').ResearchReport;
}

export function batchPlan(value: any, items: string[]) {
  const complete = (ids: unknown): ids is string[] => Array.isArray(ids) && ids.length === items.length && new Set(ids).size === ids.length && ids.every(id => items.includes(id));
  if (!object(value) || !Array.isArray(value.items) || !complete(value.items.map(p => p?.task)) || !complete(value.order) || value.notes !== undefined && typeof value.notes !== 'string') throw new ForemanError('List every batch item once in the plans and suggested order.');
  const plans = value.items.map(p => {
    if (p.category !== undefined && !isCategory(p.category)) throw new ForemanError('Choose a valid task category for ' + p.task + '.');
    if (!['small', 'medium', 'large'].includes(p.size) || !Array.isArray(p.steps) || !p.steps.every((s: string) => steps.includes(s)) || !fileList(p.files) || p.files.length > 100 || !Array.isArray(p.after) || !p.after.every((id: string) => items.includes(id) && value.order.indexOf(id) < value.order.indexOf(p.task))) throw new ForemanError('Check the size, steps, files and prerequisite order for ' + p.task + '.');
    if (!plannedAreas(p.areas, p.files)) throw new ForemanError('Check the planned file areas for ' + p.task + '.');
    required(p.plan_markdown, 'a plan for ' + p.task);
    required(p.done_when, 'completion criteria for ' + p.task);
    const files = p.files.length ? '\n\n## Files expected to change\n\n' + p.files.map((f: string) => '- `' + f + '`').join('\n') : '';
    return { ...(isCategory(p.category) ? { category: p.category } : {}), task: p.task, size: p.size, steps: p.steps, plan: p.plan_markdown + files + '\n\n## Done when\n\n' + p.done_when, files: p.files, areas: p.areas, after: [...new Set<string>(p.after)] };
  });
  return { plans, order: value.order, notes: value.notes };
}
