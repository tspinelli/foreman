import type { IsolationRecord } from './test-isolation.ts';
import type { Category } from './task-kinds.ts';
export const states = ['inbox', 'planning', 'questions', 'plan-ready', 'queued', 'running', 'checking', 'ready', 'landing', 'stuck', 'decision', 'done', 'cancelled'] as const;
export type State = typeof states[number];
export type Agent = 'codex' | 'claude';
export type Independence = 'other-provider' | 'other-model' | 'fresh-session';
export type Step = 'research' | 'plan' | 'code' | 'check' | 'review' | 'security';
export type Action = 'quick' | 'wait-for' | 'plan-stale' | 'plan-wrong' | 'replan' | 'package-replan' | 'research' | 'report-ready' | 'follow-up' | 'finish' | 'start-planning' | 'ask' | 'answer' | 'plan-ready' | 'queue' | 'approve' | 'approve-later' | 'change-plan' | 'start' |
  'check' | 'ready' | 'landed' | 'accept' | 'accept-anyway' | 'request-changes' | 'use-resolution' | 'resolve-myself' | 'retry' | 'more-budget' | 'decide' | 'choose' | 'stop-here' | 'finish-unlanded' | 'nothing-to-land' | 'land' | 'stuck' | 'cancel';
export const ownerActions = ['choose', 'stop-here', 'finish-unlanded', 'land', 'follow-up', 'finish', 'answer', 'approve', 'approve-later', 'change-plan', 'use-resolution', 'resolve-myself', 'retry', 'accept', 'accept-anyway', 'request-changes', 'cancel', 'more-budget'] as const;
export const defaultCoresShareWhileActive = 0.9;
export interface Budget { minutes: number; tokens: number }
export type Effort = 'low' | 'medium' | 'high';
export interface ModelRule { agent: Agent; model: string; effort?: 'auto' | Effort }
export type ModelRules = Partial<Record<'research' | 'plan' | 'execute' | 'review', ModelRule>>;
export interface WorkerSettings {
  worktree_root?: string; derived_data_root?: string; stagger_ms?: number; poll_ms?: number;
  executables?: Partial<Record<Agent, { command: string; args?: string[] }>>;
}
export interface Allowance {
  percent?: number; resets_at?: number; window_minutes?: number; checked: number;
  source: 'probe' | 'run'; executable?: string; error?: string;
}
export const mapStaleDefaults = { map_stale_commits: 50, map_stale_days: 14 };
export interface Settings {
  coding_default_pending?: boolean;
  map_stale_commits?: number;
  map_stale_days?: number;
  providers?: Partial<Record<Agent, { off?: boolean }>>;
  escalation?: { off?: boolean; ceiling?: Partial<Record<Agent, string>> };
  ceilings?: Partial<Record<Agent, number | null>>;
  projects: string[];
  model_rules: (ModelRule & { step: Step })[] | ModelRules;
  model_rules_small?: ModelRules;
  model_rules_by_category?: Partial<Record<Category, ModelRules>>;
  limits?: { max_parallel: number }; // Older settings files.
  test_files_at_once?: number;
  cores_share_while_active?: number;
  related_tests_migrated?: boolean;
  landing_batch_size?: number;
  budget: Budget;
  deep_review_budget?: Budget;
  terminal_app?: string;
  board_address?: string;
  other_address?: string;
  tailscale_login?: string;
  proxy_address?: string;
  allowed_sign_in?: string;
  morning_summary?: string;
  self_update_auto?: boolean;
  project_order?: string[]; // the owner's order of projects on the board
  folders?: { name: string; projects: string[] }[]; // board folders, in the owner's order
  worker?: WorkerSettings;
}
export interface GatePolicy { sandbox?: boolean; picture_update?: string; types?: string; types_strict?: boolean; lint?: string; tests?: string; tests_full?: string; tests_full_at_landing?: boolean; test_files_at_once?: number; landing_limit?: number; tests_always?: string[]; tests_alone?: string[]; sensitive?: string[] }
export interface Gate {
  deferred_command?: string;
  base_reused?: import('./base-check-cache.ts').BaseCheckLog;
  run_base_again?: boolean;
  tests_result?: { commit: string; command: string; log: string; busy: boolean; retried: boolean };
  tests_ran?: string[]; tests_skipped?: number; tests_reason?: string; landing_tests?: string;
  load_related?: { retried: true; passed: boolean } | { retried: false; reason: string };
  independence?: Independence;
  key: string; name: string; why: string;
  status: 'pending' | 'running' | 'passed' | 'failed' | 'skipped' | 'overridden';
  ms?: number; built_at?: string;
  commit?: string; content_hash?: string; context_hash?: string;
  detail: string; rounds: number; log?: string; command?: string;
}
export interface Finding {
  id: string; text: string; same_as?: string;
  correction?: { kind: 'wrong' | 'accepted'; at: string; by: 'owner' | 'arbiter' };
}
export interface ReviewRecord {
  spec_confirmation?: { spec: BehaviourSpec | null; owner_notes: string; notes: string[] };
  requirements?: Task['requirements'];
  classified?: ReturnType<typeof import('./review-rounds.ts').classify>;
  independence?: Independence;
  independence_reason?: string;
  id: string; step: 'review' | 'security'; gate: string; round: number; at: string;
  agent: string; model: string; effort: string; commit: string; content_hash: string; context_hash: string;
  result: 'passed' | 'failed' | 'plan-problem'; findings: Finding[]; notes: string[];
  generated_paths?: string[]; reused_from?: string; previous_id?: string; resolved?: number[]; withdrawn?: number[];
}
export interface TryTarget { name: string; full: string; fast?: string; native?: string[]; clean_flag?: string }
export const mapOn = (project: Project) => project.project_map ?? ['ibird-react', 'db-manager'].includes(project.id);
export interface Project {
  fast_lane?: { off?: boolean; lines?: number; files?: number };
  project_map?: boolean;
  map_trial_off?: { with: number; without: number };
  xcode_cache?: boolean;
  keep_release_cache?: boolean;
  keep_finished_days?: number;
  id: string; name: string; repo: string; subdir: string; setup: string; checks: string[];
  task_prefix?: string;
  jira?: { site?: string; project: string; start_status?: string; done_status?: string; done_assignee?: string; done_assignee_name?: string; also?: { project: string; start_status?: string; done_status?: string; done_assignee?: string; done_assignee_name?: string }[] }; // also: further Jira projects, each with its own workflow choices
  agent: Agent; rules: string;
  keep_local_base?: boolean; // fast-forward the owner's local base after pushes; absent = on
  check_files?: { command: string; files: string[] }[];
  checks_one_at_a_time?: boolean; // serialize this project’s check suites
  gates?: GatePolicy;
  test_isolation?: IsolationRecord[];
  load_flaky?: { test: string; count: number; last: number; task: string }[];
  reference?: string[];
  docs_folders?: string[]; // project-relative folders containing Markdown documentation
  share?: string[]; share_agents?: Record<string, boolean>; try?: TryTarget[];
  android_command?: string;
  release_target?: string;
  release_launch_command?: string;
  release_launch_check?: boolean;
  screen_proof?: { enabled: boolean; command: string };
  prepare?: { generated_from?: Record<string, string[]>; packages?: string[]; pods?: string[]; generated?: string[]; pod_command?: string; install_command?: string; build_dir?: string };
  build_gate?: { command: string; enabled: boolean };
  last_full_build_ms?: number;
  last_build?: string;
  disabled_skills?: string[];
  rule_budget_kb?: { shared: number; project: number };
  shared_rules?: string; // omitted: detect ../AGENTS.md; empty: off
  exports?: { name: string; command: string; file: string }[]; // things to make from the released code, e.g. a simulator build to send to someone
  color?: string; // one of PROJECT_COLORS; chosen automatically until the owner picks
  release_checks?: string[];
  release_notes_file?: string;
  release_style?: string;
  release?: string; // command that builds and uploads a release; run in Foreman's own copy of the base branch
  base?: string; // branch new work starts from; defaults to the repo's default branch
  model_rules?: ModelRules;
  model_rules_small?: ModelRules;
  model_rules_by_category?: Partial<Record<Category, ModelRules>>;
  standing_spec?: boolean;
  plan_critic?: boolean;
  approve_plans_automatically?: boolean;
  research_web?: boolean; research_budget?: Budget;
  research_team?: boolean;
  effort_trial?: { step: 'plan' | 'code' | 'review'; effort?: Effort; started: string; id?: string; category?: Category; arms?: [ModelRule, ModelRule] };
}
export interface TestUpdate { file: string; test: string; reason: string }
export interface Screenshot { key: string; test: string; path: string; before?: string; after: string; current?: string | null; expected: boolean }
export interface ChangeReport { plain_words: string; file_reasons: { file: string; reason: string }[]; tests_added?: number; outside_request?: string }
export interface CodeResult { fix_explanation?: string; change_report?: ChangeReport; screenshot_path?: string; screen_proof_flow?: string; test_updates?: TestUpdate[]; summary: string; how_to_test: string; learned?: string[]; check_steps: string[]; watch_for: string[] }

export interface SpecTarget { line: number; before: string }
export interface BehaviourSpec {
  area: string; added: string[]; changed: (SpecTarget & { text: string })[]; removed: SpecTarget[];
}
export interface WorkerCheckpoint {
  environment_retry?: string;
  environment?: { message: string; folder?: string; tool?: string; node?: string; agent?: Agent; port?: number; browser?: string; path?: string; until: number };
  epoch: string; spent_ms: number; tokens: number;
  landing_fix?: NonNullable<NonNullable<Task['landing']>['failed_check']>;
  landing_network_retry?: { attempts: number; at: number };
  pause?: { agent: Agent; kind: 'auth' | 'limit' | 'upgrade'; until: number; since?: number; reason?: string; retry?: true };
  capacity_fallback?: true;
  result?: CodeResult; check_fix?: boolean; layout_fix?: boolean; review_fix?: boolean; reviewed?: boolean;
  pending_fix?: { kind: 'check' | 'review'; extra: string; gate?: string; before?: string; weak_before?: string[]; before_commit?: string };
  process?: { pid: number; identity?: string };
  verify_processes?: { pid: number; identity?: string }[];
}
export interface Attachment { name: string; url: string }
export interface AttachmentInput { name: string; base64: string }
export interface ResearchReport {
  question: string; short_answer: string;
  confidence?: { level: 'High' | 'Medium' | 'Low'; basis: string };
  method?: string; looked_at?: string[]; probe_files?: string[];
  findings: { title: string; detail: string; severity?: 'P1' | 'P2' | 'P3'; evidence?: 'ran' | 'read'; ran?: string | null; not_run?: string | null;
    sources: { title: string; url?: string; path?: string; accessed?: string }[] }[];
  options: { name: string; tradeoffs: string }[];
  recommendation: string; uncertain: string[];
  verdicts?: { item: string; verdict: 'Confirmed' | 'Wrong' | 'Unproven'; reason: string }[];
  proposals: { title: string; request: string; size: Task['size']; finding: number; alternative?: boolean; order_reason?: string }[]; flags: string[];
  feature_name?: string; suggestion_note?: string;
}
export type TeamChoice = 'auto' | 'one' | 'team';
export interface ResearchPart {
  question: string; areas: string[]; reason: string;
  state: 'starting' | 'running' | 'done' | 'failed' | 'withdrawn' | 'skipped';
  run?: number; model?: string; answer?: string; findings?: string[]; tokens?: number; agent_ms?: number;
}
export interface ResearchTeam {
  kind: 'deep' | 'research'; reason: string; cap: number; parts: ResearchPart[];
  phase: 'split' | 'parts' | 'report' | 'finished'; started: number; after_run: number; spent_before: number;
  split_run?: number; reconcile?: boolean; automatic_second_opinion?: boolean;
  tokens_total: number; tokens_overhead: number; agent_ms: number; elapsed_ms: number;
}
export type ReviewGate = 'review' | 'security';
export interface Ruling {
  id: string; text: string; kind: 'must-fix' | 'follow-up' | 'foreman' | 'wrong';
  reason: string; fix?: string; title?: string; request?: string; suggest?: boolean;
}
export interface Arbitration {
  phase: 'ruled' | 'scoped' | 'decision' | 'final' | 'accepted';
  at: string; review_id: string; agent: Agent; model: string; distinct: boolean;
  rulings: Ruling[]; created: Record<string, string>; scoped_review_id?: string;
}
export function storyProject(project: Project, task: Pick<Task, 'feature'>): Project {
  return task.feature ? { ...project, base: task.feature, keep_local_base: false } : project;
}

export interface Task {
  also_read?: string[];
  arbitration?: Partial<Record<ReviewGate, Arbitration>>;
  review_explanations?: Partial<Record<ReviewGate, string | null>>; // null means the gate has used its retry
  lane?: 'fast' | 'full';
  lane_source?: 'owner' | 'auto';
  lane_exit?: string;
  review_risk?: { level: 'low' | 'normal' | 'high'; reason: string; style?: boolean };
  plan_risk?: NonNullable<Task['review_risk']>['level'];
  plan_risk_approved?: NonNullable<Task['plan_risk']>;
  plan_auto_approved?: boolean;
  plan_risk_pending?: NonNullable<Task['plan_risk']>;
  review_risk_min?: 'normal' | 'high';
  review_risk_blocked?: boolean;
  change_size?: { lines: number; files: number };
  started_at?: string;
  screen_proof?: { at: string; device?: string; target?: string; before?: string; after?: string; reason?: string };
  screenshots_missing?: string; // Legacy decision created before page checks.
  page_check?: { at: string; duration_ms?: number; pages: string[]; screenshots: { page: string; path: string; side: 'before' | 'after'; name: string; width?: number; theme?: 'light' | 'dark' }[];
    views?: import('../worker/page-diff.ts').ComparedView[];
    layout?: import('../worker/page-layout.ts').LayoutComparison;
    speed?: (import('../worker/page-speed.ts').Timing & { side: 'before' | 'after'; page: string; idle_frames: number; data?: string })[];
    problems?: (import('../worker/page-problems.ts').PageProblem & { side: 'before' | 'after'; page: string })[];
    notes: string[]; incomplete: boolean; unchecked: string[]; own_screen: boolean; would_block: string[]; verdicts: Record<string, 'real' | 'false'> };
  escalation?: { rung: number; trigger: number; history: { at: string; reason: string; rule: ModelRule }[] };
  files?: string[];
  spec?: { area: string; design?: string; replacements?: Record<number, { before: string; criterion: string }>;
    behaviour?: BehaviourSpec; owner_notes?: string; notes?: string[] };
  spec_code?: { spec: BehaviourSpec | null; notes: string[] };
  spec_landed?: BehaviourSpec | null;
  spec_finished?: Record<string, BehaviourSpec>;
  areas?: Record<string, string[]>;
  overlap_ran?: string[];
  overlap?: { task: string; files: string[]; why?: string; since?: string; expected_minutes?: number };
  overlap_ok?: boolean;
  merge_with?: string;
  secrets?: { found?: { rule: string; file: string; line: number }[]; allowed?: { rule: string; file: string }[]; sent_back?: true };
  resolve_files?: string[];
  merge_review?: { files: string[]; head: string; incoming: string; index: string; hashes: string[]; with?: string; approved?: boolean;
    checks?: { passed: string[]; failed?: { name: string; output: string }[] } };
  backlog?: boolean; backlog_ordered?: boolean; rank?: number; links?: string[];
  kind?: 'research' | 'batch';
  batch?: { items: string[]; plans?: { spec?: Task['spec']; category?: Category; task: string; size: Task['size']; steps: Step[]; plan: string; files: string[]; areas?: Task['areas']; after: string[] }[]; order?: string[]; notes?: string; approved?: string[] };
  approved_in_batch?: string;
  from_research?: string;
  deep_review?: ModelRule;
  second_opinion?: ModelRule;
  team?: ResearchTeam; team_choice?: TeamChoice;
  repair_ignored_output?: string[];
  fixes_stuck_reason?: string;
  suggested_from?: { source: string; index: number; selection: string; released?: boolean; position?: number; total?: number };
  suggestion_links?: string[];
  mismatch?: { project: string; reason: string; handoff?: string; data_file?: string };
  research?: { report?: ResearchReport; note?: string; created?: string[]; seen?: boolean; follow_up?: string };
  snooze?: { state: State; reason: string; until?: string };
  id: string; project: string; title: string; state: State; needs_you: boolean; needs_you_reason: string; stop_advice?: string; circling_warning?: string;
  category?: Category; category_source?: 'plan' | 'owner';
  context_trial?: import('./context-trials.ts').ContextAssignment;
  trial_arm?: { trial: string; step: 'plan' | 'code' | 'review'; arm: 0 | 1; rule: ModelRule };
  source: 'direct' | 'jira'; jira_key?: string; size: 'small' | 'medium' | 'large'; steps: Step[];
  agent: Agent; model: string; budget: Budget; created: string; updated: string;
  requirements?: import('./requirements.ts').Requirement[];
  request: string; plan: string; result: string; owner_notes: string; attachments: Attachment[];
  /** Worker records git metadata here as well as in the owner-readable Result. */
  branch?: string; base?: string; merged_base?: string; worktree?: string;
  reviewed_change?: { id: string; head: string };
  accepted_change?: Task['reviewed_change'];
  carry_acceptance?: boolean;
  low_risk?: { at: string; files: number; lines: number; fixed: boolean; why: string };
  since_accepted?: { file: string; notes?: string[]; removed: string[]; added: string[]; resolved?: { before: string; after: string } }[];
  feature?: string;
  feature_work?: { branch: string; action: 'sync' | 'finish' | 'try'; tip?: string; reviewed_base?: string; reviewed_tree?: string; commit_message?: string;
    suggested_message?: string; suggestion_tried?: string; checked_at?: string; checks?: { name: string; passed: boolean }[] };
  from_branch?: string;
  from_branch_copied?: { branch: string; head: string; commits: number };
  unlanded?: number; stopping?: true;
  questions?: string[];
  question_reasons?: string[];
  options?: { title: string; request: string; size: Task['size']; task?: string }[];
  proposal_id?: string; proposal_ids?: string[]; proposal_applied?: boolean; proposal_head?: string;
  declined?: boolean;
  after?: string[];
  pending_base_dependencies?: string[];
  replan?: { outcome?: Task['outcome']; size: Task['size']; files?: string[]; plan: string; same_scope?: boolean; refresh?: boolean };
  after_hint?: string[];
  review_outcomes?: Record<string, { agent: string; model: string; outcome: 'upheld' | 'waived' }>;
  review_scope?: Partial<Record<'review' | 'security', { waived?: string[]; block_only?: 'P1' }>>;
  decision?: { multi?: boolean; gate?: string; headline?: string; report: string; choices: { label: string; effect: string; action?: string; waive?: string[]; block_only?: 'P1' }[] };
  agent_note?: string;
  retry_choice?: string;
  outcome?: 'code' | 'decision' | 'research' | 'staged';
  plan_findings?: { problem: string; suggestion: string }[];
  stages?: { outcome: 'decision' | 'code'; what: string }[];
  plan_version?: number;
  plan_stale?: boolean;
  package_fact?: string;
  package_plan_done?: boolean;
  plan_problem?: { reason: string; corrected_plan: string };
  managed_write?: string;
  report_finding?: string;
  auto_plan?: boolean; // the owner queued this without wanting to approve its plan
  check_steps?: string[]; watch_for?: string[]; change_report?: ChangeReport;
  trying?: { demo?: boolean; android?: import('../worker/try-android.ts').AndroidRun; step?: string; commit?: string; clean?: boolean; build_failure?: string; devices?: { id: string; name: string; status: 'waiting' | 'installing' | 'installed' | 'failed'; message?: string }[];
    no_build?: { message: string; command: string };
    issues?: { warnings: number; errors: number };
    pid?: number; identity?: string; since: string; running_since?: string; running: boolean; output: string; target: string; mode: 'fast' | 'full'; testCopy?: boolean;
    verification?: 'waiting' | 'confirmed' | 'failed' | 'native-missing'; confirmed_at?: string;
    launch_requested_at?: string; reason: string; queued?: boolean; waiting_for?: string; log?: string; exit?: number; duration_ms?: number; command?: string; cwd?: string; leftovers?: { pid: number; command: string; owned: boolean }[] };
  preparation?: { log: string; error?: string; key?: string };
  device_check?: boolean;
  launch_check?: { target?: string; files: string[]; installed_at?: string; installed_on?: string[]; installed_tree?: string; confirmed_at?: string; unknown_tree?: string };
  android_launch_check?: { tree?: string; status: 'launched' | 'crashed' | 'did-not-build' | 'skipped'; detail: string; log?: string };
  lockfiles?: string[];
  npm?: { packages: string[]; files?: string[] };
  test_updates?: (TestUpdate & { key: string })[];
  snapshot_update?: { gate: string; state: 'started' | 'done' | 'stopped'; at: string; head?: string; commit?: string; compared_at?: string; prior_files?: number; targets?: { file: string; project?: string; images?: string[] }[]; folder?: string; inspect?: boolean; files?: Screenshot[] };
  test_weakening?: import('../worker/test-weakening.ts').Finding[];
  build_runs?: { at: string; ms: number; ok: boolean }[];
  gates?: Gate[]; requested_gates?: string[];
  revert_applied?: boolean;
  reverts?: { task: string; commit: string };
  undone?: { by: string; commit: string };
  landed_commit?: string;
  jira_pending?: { build: string; reason: string };
  check_merge?: boolean;
  base_check_priority?: string;
  build?: string; land_first?: boolean; landing_queued_at?: string;
  landing?: {
    verify_head?: string | null; // null means the reviewed commit is missing, undefined means no verification is pending.
    review_head?: string; lock_merge_pending?: boolean; resolved_files?: string[]; docs_resolved?: string[]; docs_resolution_tree?: string; isolate?: boolean; conflict?: boolean;
    checks_pending: boolean;
    batch_with?: string[];
    failed_check?: { gate: string; failure: string; extra: string; base: string; command?: string; batch_with?: string[] };
    batch?: { commit: string; source: string; tip: string; members: string[]; test_ms: number; checked: boolean };
  };
  tests_spent_ms?: number; tests_budget_minutes?: number;
  tests_round?: { session: string; commit: string };
  worker?: WorkerCheckpoint;
}
export interface TaskInput {
  also_read?: string[];
  title: string; request: string; lane?: Task['lane']; feature?: string; from_branch?: string;
  category?: Task['category']; kind?: Task['kind']; deep_review?: boolean; second_opinion?: boolean; backlog?: boolean;
  team_choice?: TeamChoice;
  after?: string[]; links?: string[]; attachments?: AttachmentInput[]; jira_key?: string; source?: 'direct' | 'jira';
  proposal_id?: string; proposal_ids?: string[]; reverts?: Task['reverts'];
}
export interface TaskEvent { t: string; type: string; text: string; data: Record<string, unknown> & { ask?: import('./owner-asks.ts').OwnerAsk; wait_kind?: WaitKind } }
export interface AgentUsage {
  total_cost_usd: number; session_id: string;
  num_turns?: number; duration_ms: number; subtype: string; cost_is_estimate: true;
  usage: { input_tokens: number; output_tokens: number; cache_creation_input_tokens: number; cache_read_input_tokens: number };
  modelUsage: Record<string, { inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number; costUSD: number }>;
}
export interface RunReceipt {
  independence?: Independence;
  independence_reason?: string;
  fix_gate?: string; fix_round?: number;
  escalation?: { rung: number; reason: string };
  context_bytes?: Record<string, number>;
  fallback?: { reason: 'off' | 'missing' | 'auth' | 'upgrade' | 'ceiling' | 'limit'; from: string; percent?: number; ceiling?: number };
  run: number; agent: Agent; model: string; step: Step | 'critic' | 'arbiter' | 'chat' | 'mapping'; started: string; ended: string | null;
  exit: number | null; tokens: { input: number; cached: number; written?: number; output: number; first_request?: { input: number; cached: number } };
  commits: string[]; session_id: string; probe_files?: string[];
  codex_resumable?: boolean; instructions_only?: boolean;
  effort_requested?: Effort | null; effort_reported?: string | null;
  effort_source?: 'auto' | 'owner' | 'default' | 'trial' | 'escalation'; effort_reason?: string;
  process_pid?: number; process_identity?: string; process_started?: string;
  first_process_started?: string;
  budget_epoch?: string; chat_step?: Step;
  exploration?: { reads: number; searches: number; edited?: boolean };
  notes_opened?: string[]; notes_index_chars?: number;
  map_notes_opened?: string[]; map_index?: boolean;
  skills_used?: string[];
  usage?: AgentUsage;
}
export interface RunFiles { prompt: string; transcript: string }
export interface Usage extends RunReceipt { project: string; task: string }
export interface Note { file: string; content: string; updated: string; first_saved?: string }
export type ChatSuggestion = (
  | { type: 'task' | 'research'; title: string; request: string; project?: string; reason?: string; after?: number[]; alternative?: boolean; order_reason?: string; feature_name?: string; suggestion_note?: string }
  | { type: 'amend' | 'rule'; text: string }
  | { type: 'script-change'; file: string; old: string; new: string }
  | { type: 'project-setting' | 'setting'; changes: Record<string, unknown> }
  | { type: 'skill' | 'agent'; name: string; content: string }
) & { done?: string; amended?: State | 'requested' };
export interface ChatMessage {
  amended?: State | 'requested';
  id: string; t: string; role: 'you' | 'agent'; text: string;
  state: 'sent' | 'waiting' | 'answered' | 'failed'; run?: number;
  repair_ignored_output?: string[];
  attachments?: Attachment[]; suggestions?: ChatSuggestion[]; source?: 'telegram';
  suggest_action?: 'change-plan' | 'request-changes' | 'retry'; waiting_reason?: string; reply_to?: string;
}
export interface ChatSession {
  worktree: string; branch: string; base: string; session_id?: string; agent?: Agent; model?: string;
  title?: string; request?: string; prepared?: boolean; pause?: { agent: Agent; kind: 'auth' | 'limit'; until: number; since?: number };
}
export type WaitKind = 'queue' | 'machine' | 'release' | 'restart';
export type ActivityLine = { text: string; wait_kind?: WaitKind };

export interface Change { countersOnly?: boolean; chat?: { scope: 'task' | 'project'; id: string; message: ChatMessage }; path: string; taskId?: string; project?: string; event?: TaskEvent; external?: boolean; activity?: ActivityLine & { id: string } }
export interface Overview {
  task_warning?: string;
  folders?: { name: string; projects: string[] }[];
  needs_you: Task[]; running: Task[]; recent: Task[];
  proposals?: { id: string; project: string; title: string; kind: string }[];
  projects: { id: string; name: string; color: string; release?: boolean; jira_linked: boolean; backlog_count: number; counts: Record<State, number>; total: number }[];
}
/** Muted colours that tell projects apart across the app. */
export const PROJECT_COLORS = ['blue', 'sage', 'clay', 'plum', 'teal', 'ochre', 'rose', 'moss'];
export class ForemanError extends Error {
  code: string;
  status: number;
  fix?: { task: string; waits_on: string; after: string[] };
  constructor(message: string, status = 400, code = 'INVALID_INPUT', fix?: ForemanError['fix']) {
    super(message); this.name = 'ForemanError'; this.code = code; this.status = status; this.fix = fix;
  }
}
export interface ActionError { code: 'INVALID_ACTION'; message: string }
export type TransitionResult = { ok: true; task: Task; event: TaskEvent } | { ok: false; error: ActionError };
