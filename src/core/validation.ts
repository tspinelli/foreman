import { ForemanError, states } from './types.ts';
import type { Settings, Project, Task, RunReceipt, TaskEvent } from './types.ts';
export const object = (value: unknown): value is Record<string, any> => Boolean(value && typeof value === 'object' && !Array.isArray(value));
export function required(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw new ForemanError(`Enter ${label}.`);
}
export function string(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string') throw new ForemanError(`The ${label} must be text.`);
}
function validFile(valid: boolean, name: string): void {
  if (!valid) throw new ForemanError(`The ${name} file has missing or invalid fields.`, 500, 'INVALID_FILE');
}
const agent = (value: unknown) => value === 'codex' || value === 'claude';
const steps = ['research', 'plan', 'code', 'check', 'review'];
const strings = (value: unknown) => Array.isArray(value) && value.every(x => typeof x === 'string');
const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const budget = (value: any) => object(value) && count(value.minutes) && count(value.tokens);
const date = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value));
export function settingsFile(value: any): asserts value is Settings {
  validFile(object(value) && strings(value.projects) && Array.isArray(value.model_rules) && value.model_rules.every((rule: any) => object(rule) && steps.includes(rule.step) && agent(rule.agent) && typeof rule.model === 'string') && object(value.limits) && Number.isInteger(value.limits.max_parallel) && value.limits.max_parallel > 0 && budget(value.budget), 'settings');
}
export function projectFile(value: any): asserts value is Project {
  validFile(object(value) && ['id', 'name', 'repo', 'subdir', 'setup', 'rules'].every(key => typeof value[key] === 'string') && Boolean(value.name.trim()) && strings(value.checks) && agent(value.agent) && (!value.jira || object(value.jira) && typeof value.jira.site === 'string' && typeof value.jira.project === 'string'), 'project');
}
export function taskFile(value: any): asserts value is Task {
  validFile(object(value) && ['id', 'project', 'title', 'model', 'needs_you_reason', 'request', 'plan', 'result', 'owner_notes'].every(key => typeof value[key] === 'string') && /^[a-z0-9]+-\d{4}$/.test(value.id) && Boolean(value.title.trim()) && states.includes(value.state) && typeof value.needs_you === 'boolean' && ['direct', 'jira'].includes(value.source) && ['small', 'medium', 'large'].includes(value.size) && Array.isArray(value.steps) && value.steps.every((step: any) => steps.includes(step)) && agent(value.agent) && budget(value.budget) && date(value.created) && date(value.updated) && ['branch', 'base', 'worktree', 'jira_key'].every(key => value[key] === undefined || typeof value[key] === 'string'), 'task');
}
export function receiptFile(value: any): asserts value is RunReceipt {
  validFile(object(value) && Number.isInteger(value.run) && value.run > 0 && agent(value.agent) && typeof value.model === 'string' && steps.includes(value.step) && date(value.started) && (value.ended === null || date(value.ended)) && (value.exit === null || Number.isInteger(value.exit)) && object(value.tokens) && ['input', 'cached', 'output'].every(key => count(value.tokens[key])) && strings(value.commits) && typeof value.session_id === 'string', 'run receipt');
}
export function eventFile(value: any): asserts value is TaskEvent {
  validFile(object(value) && date(value.t) && typeof value.type === 'string' && typeof value.text === 'string' && Boolean(value.text.trim()) && object(value.data), 'event');
}
