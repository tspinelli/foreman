export const states = ['inbox', 'planning', 'plan-ready', 'queued', 'running', 'checking', 'ready', 'stuck', 'done', 'cancelled'] as const;
export type State = typeof states[number];
export type Agent = 'codex' | 'claude';
export type Step = 'research' | 'plan' | 'code' | 'check' | 'review';
export type Action = 'start-planning' | 'plan-ready' | 'queue' | 'approve' | 'change-plan' | 'start' |
  'check' | 'ready' | 'accept' | 'request-changes' | 'retry' | 'more-budget' | 'stuck' | 'cancel';
export const ownerActions = ['approve', 'change-plan', 'retry', 'accept', 'request-changes', 'cancel', 'more-budget'] as const;
export interface Budget { minutes: number; tokens: number }
export interface Settings {
  projects: string[];
  model_rules: { step: Step; agent: Agent; model: string }[];
  limits: { max_parallel: number };
  budget: Budget;
}
export interface Project {
  id: string; name: string; repo: string; subdir: string; setup: string; checks: string[];
  jira?: { site: string; project: string }; agent: Agent; rules: string;
}
export interface Attachment { name: string; url: string }
export interface AttachmentInput { name: string; base64: string }
export interface Task {
  id: string; project: string; title: string; state: State; needs_you: boolean; needs_you_reason: string;
  source: 'direct' | 'jira'; jira_key?: string; size: 'small' | 'medium' | 'large'; steps: Step[];
  agent: Agent; model: string; budget: Budget; created: string; updated: string;
  request: string; plan: string; result: string; owner_notes: string; attachments: Attachment[];
  /** Worker records git metadata here as well as in the owner-readable Result. */
  branch?: string; base?: string; worktree?: string;
}
export interface TaskEvent { t: string; type: string; text: string; data: Record<string, unknown> }
export interface RunReceipt {
  run: number; agent: Agent; model: string; step: Step; started: string; ended: string | null;
  exit: number | null; tokens: { input: number; cached: number; output: number };
  commits: string[]; session_id: string;
}
export interface RunFiles { prompt: string; transcript: string }
export interface Usage extends RunReceipt { project: string; task: string }
export interface Note { file: string; content: string; updated: string }
export interface Change { path: string; taskId?: string; project?: string; event?: TaskEvent; external?: boolean }
export interface Overview {
  needs_you: Task[]; running: Task[]; recent: Task[];
  projects: { id: string; name: string; counts: Record<State, number>; total: number }[];
}
export class ForemanError extends Error {
  code: string;
  status: number;
  constructor(message: string, status = 400, code = 'INVALID_INPUT') {
    super(message); this.name = 'ForemanError'; this.code = code; this.status = status;
  }
}
export interface ActionError { code: 'INVALID_ACTION'; message: string }
export type TransitionResult = { ok: true; task: Task; event: TaskEvent } | { ok: false; error: ActionError };
