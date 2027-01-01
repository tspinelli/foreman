import { Environment, preflight, environmentFailure, requirements, signature, verifyToolFailure } from './environment.ts';
import { playwrightTimeout } from './busy-port.ts';
import { BlockedLoginRead, refusedLoginRead, sandboxCommand, type CheckSandbox } from './check-sandbox.ts';
import { nodeExecutable, NodeRuntimeRemoved, removedNodeHelper } from '../core/node-runtime.ts';
import { sandboxReport } from '../core/decision.ts';
import type { ForemanStore } from '../core/index.ts';
import { providerLevels, providerQueued, providerWaitReason } from './provider-levels.ts';
import { allowanceHold } from './allowance-wait.ts';
import { randomUUID } from 'node:crypto';
import { commandCleanup, type CleanupOptions } from './process-cleanup.ts';
import { markBuildPid, type BuildRelease } from './build-queue.ts';
import { admitLight, trackLight, type LightKind } from './machine.ts';
import { hasProtectedGitFiles, readableSecretFiles } from '../core/shared.ts';
import { agentReferenceAccess, ReferenceError, referenceFailure, within } from './references.ts';
import type { Project } from '../core/types.ts';
import { loginFiles, looksSecret, secretPatterns as privatePaths } from '../core/secrets.ts';
import { fileURLToPath } from 'node:url';
import { trackJob, type Job } from './job-needs.ts';
import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { promisify } from 'node:util';
import { createWriteStream, existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { finished } from 'node:stream/promises';
import { basename, delimiter, join, relative, resolve, isAbsolute } from 'node:path';
import { claudeReading } from './allowance.ts';
import { gitHistoryRetryPrompt, gitToolPrompt, restrictedHistoryPrompt } from './prompts.ts';
import { PROMPT_LIMIT_CHARS } from './prompt-budget.ts';
import { isManaged } from './managed-paths.ts';
import type { AlsoRead } from './also-read.ts';
import type { Agent, Effort, AgentUsage, RunReceipt } from '../core/index.ts';

type Tokens = RunReceipt['tokens'];
export interface Pause { kind: 'auth' | 'limit'; until?: number }
export interface Activity { text: string; meaningful: boolean }
export interface Executable { command: string; args?: string[] }
export async function processIdentity(pid: number): Promise<string | undefined> {
  try { const result = await promisify(execFile)('/bin/ps', ['-p', String(pid), '-o', 'lstart=', '-o', 'comm='], { timeout: 1000, env: subscriptionEnvironment() }); return result.stdout.trim() || undefined; } catch { return undefined; }
}
export function processGroupAlive(pid: number): boolean {
  try { process.kill(-pid, 0); return true; } catch (error) { return (error as any).code === 'EPERM'; }
}
const number = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : 0;
const oneLine = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);

/** Keep subscription login discovery, but remove alternate billing and provider credentials. */
export function subscriptionEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...(source.LANG || source.LC_ALL ? {} : { LANG: 'en_US.UTF-8' }), ...Object.fromEntries(Object.entries(source).filter(([key]) => !/API_?KEY|AUTH_TOKEN|ACCESS_TOKEN|^GITHUB_TOKEN$|BEARER|SECRET|PASSWORD|CREDENTIAL|^AWS_|^AZURE_|^GOOGLE_|^CLOUD_ML_|^VERTEX_|^ANTHROPIC_|^OPENAI_|^CODEX_API_|^CLAUDE_CODE_USE_|^CLAUDECODE$|^CLAUDE_CODE_OAUTH_TOKEN$|^NODE_TEST_|^NODE_OPTIONS$|^NODE_ENV$|^GIT_(DIR|WORK_TREE|INDEX_FILE|CONFIG_COUNT|CONFIG_KEY_|CONFIG_VALUE_)/i.test(key))) };
}
function resetClock(text: string): number {
  const match = text.match(/resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(([^)]+)\))?/i);
  if (!match || +match[1] < 1 || +match[1] > 12 || +(match[2] ?? 0) > 59) return NaN;
  try {
    const zone = match[4] ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    const formatter = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23' });
    const parts = (time: number) => Object.fromEntries(formatter.formatToParts(time).map(part => [part.type, Number(part.value)]));
    const now = Date.now(); const today = parts(now);
    const hour = +match[1] % 12 + (match[3].toLowerCase() === 'pm' ? 12 : 0);
    for (let day = 0; day < 2; day++) {
      const target = Date.UTC(today.year, today.month - 1, today.day + day, hour, +(match[2] ?? 0));
      let guess = target;
      for (let i = 0; i < 3; i++) { const p = parts(guess); guess += target - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second); }
      if (guess > now) return guess;
    }
  } catch { /* Unknown time zone: use the normal retry interval. */ }
  return NaN;
}
export function classifyFailure(value: unknown): Pause | undefined {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text) return;
  const kind = /authentication_failed|not (?:logged|signed) in|please (?:run \/login|log in|sign in)|sign in again|unauthorized|invalid.*(?:auth|token)|requires? authentication|401\b/i.test(text) ? 'auth' :
    /(?:usage|rate|subscription)[_ -]?limit|limit (?:has been |was )?reached|provider (?:is )?paused|too many requests|429\b|out of (?:usage|credits)|hit your limit/i.test(text) ? 'limit' : undefined;
  if (!kind) return;
  const obj = typeof value === 'object' && value ? value as any : {};
  const reset = obj.resets_at ?? obj.resetsAt ?? obj.reset_at ?? obj.retry_at ?? obj.reset_time ?? text.match(/\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)/)?.[0];
  let until = typeof reset === 'number' ? (reset < 1e12 ? reset * 1000 : reset) : Date.parse(String(reset));
  if (!Number.isFinite(until) && number(obj.retry_after)) until = Date.now() + number(obj.retry_after) * 1000;
  if (!Number.isFinite(until)) until = resetClock(text);
  return { kind, ...(Number.isFinite(until) ? { until } : {}) };
}
function projectPath(path: string, cwd: string, root: string): string | undefined {
  const absolute = resolve(cwd, path);
  const inside = relative(resolve(root), absolute);
  if (!inside || inside === '..' || inside.startsWith('../') || isAbsolute(inside)) return;
  return oneLine(relative(resolve(cwd), absolute));
}
function fileActivity(path: string, cwd: string, root: string, edit = false): Activity {
  const local = projectPath(path, cwd, root);
  return { text: local ? `${edit ? 'Editing' : 'Reading'} ${local}` : edit ? 'Preparing an edit' : 'Looking through the code', meaningful: edit };
}
function commandActivity(command: string, cwd: string, root: string): Activity {
  // Both CLIs may wrap commands in the login shell. Never expose that shell text.
  command = command.trim().replace(/^(?:\S*\/)?(?:bash|zsh|sh)\s+-[lc]+\s+(['"])([\s\S]*)\1$/, '$2');
  const words = [...command.matchAll(/"([^"]*)"|'([^']*)'|([^\s]+)/g)].map(m => m[1] ?? m[2] ?? m[3]);
  const tool = basename(words[0] ?? '');
  const edit = command.match(/\*\*\* (?:Update|Add|Delete) File: ([^\n]+)/)?.[1] ?? command.match(/(?:^|\s)(?:>>?|tee)\s*([^\s;&|]+)/)?.[1];
  if (edit) return fileActivity(edit.replace(/^['"]|['"]$/g, ''), cwd, root, true);
  if (['cat', 'head', 'tail', 'sed'].includes(tool) && !/[;&|\n]/.test(command)) {
    if (tool === 'sed' && words.includes('-i')) return fileActivity(words.at(-1)!, cwd, root, true);
    const candidates = words.slice(1).filter((word, i) => !word.startsWith('-') && !/^\d+$/.test(word) && !(tool === 'sed' && i === words.indexOf('-n')));
    if (candidates.length === 1) return fileActivity(candidates[0], cwd, root);
    return { text: 'Looking through the code', meaningful: false };
  }
  if (['rg', 'grep', 'find', 'ls'].includes(tool) || tool === 'git' && /\b(status|diff|log)\b/.test(command)) return { text: 'Looking through the code', meaningful: false };
  if (/\b(tsc|typecheck|type-check)\b/.test(command)) return { text: 'Running the type check', meaningful: true };
  if (/\b(eslint|lint)\b/.test(command)) return { text: 'Running the linter', meaningful: true };
  if (/\b(test|pytest|jest|vitest)\b/.test(command)) return { text: 'Running the tests', meaningful: true };
  return { text: 'Working in the terminal', meaningful: true };
}

/** Unknown messages are deliberately ignored; raw lines are always retained by runAgent. */
export class EventParser {
  supplied: string[] = [];
  allowance?: ReturnType<typeof claudeReading>;
  agent: Agent;
  cwd: string;
  root: string;
  sessionId = '';
  final = '';
  firstText = '';
  readOnlyToolSucceeded = false;
  toolDenial?: string;
  tokens: Tokens = { input: 0, cached: 0, output: 0 };
  effort?: string;
  usage?: AgentUsage;
  pause?: Pause;
  error = '';
  referenceGuardFailed?: boolean;
  #messages = new Map<string, Tokens>();
  #measureFirstRequest: boolean;
  constructor(agent: Agent, cwd = process.cwd(), root = cwd, measureFirstRequest = false) { this.agent = agent; this.cwd = cwd; this.root = root; this.#measureFirstRequest = measureFirstRequest; }
  push(event: any): Activity | undefined {
    if (!event || typeof event !== 'object') return;
    if (this.agent === 'codex' && event.type === 'error' && /^Reconnecting\.\.\. (?:\d+\/\d+|waiting for network\b)/.test(String(event.message ?? ''))) return;
    if (this.agent === 'claude' && event.type === 'system' && event.subtype === 'api_retry') return;
    if (this.agent === 'claude' ? event.type === 'system' && event.subtype === 'init' : ['thread.started', 'turn.context'].includes(event.type)) {
      const effort = event.effort ?? event.reasoning_effort ?? event.model_reasoning_effort;
      if (typeof effort === 'string' && effort.trim()) this.effort = effort;
    }
    this.sessionId = event.session_id ?? event.thread_id ?? this.sessionId;
    if (event.type === 'thread.started') this.sessionId = event.thread_id ?? this.sessionId;
    if (this.agent === 'claude' && event.type === 'rate_limit_event') this.allowance = claudeReading(event.rate_limit_info) ?? this.allowance;
    if (event.type === 'rate_limit_event' && event.rate_limit_info?.status === 'rejected') this.pause = classifyFailure({ message: 'Usage limit reached', ...event.rate_limit_info });
    if (event.type === 'error' || event.type === 'turn.failed' || event.error || event.is_error) {
      const errors = this.agent === 'claude' && event.type === 'result' && Array.isArray(event.errors) ? event.errors : [];
      const failure = event.error ?? event.result ?? errors[0] ?? event;
      this.pause = classifyFailure(failure) ?? this.pause;
      this.error = oneLine(typeof failure === 'object' ? failure.message ?? JSON.stringify(failure) : failure);
    }
    if (this.agent === 'claude') {
      const usage = event.type === 'result' ? event.usage : event.message?.usage;
      if (usage) {
        const tokens = { input: number(usage.input_tokens) + number(usage.cache_creation_input_tokens) + number(usage.cache_read_input_tokens), cached: number(usage.cache_read_input_tokens), written: number(usage.cache_creation_input_tokens), output: number(usage.output_tokens) };
        const first = this.tokens.first_request;
        if (event.type === 'result') this.tokens = tokens;
        else { this.#messages.set(event.message.id ?? String(this.#messages.size), tokens); this.tokens = [...this.#messages.values()].reduce((a, b) => ({ input: a.input + b.input, cached: a.cached + b.cached, written: (a.written || 0) + (b.written || 0), output: a.output + b.output }), { input: 0, cached: 0, output: 0 }); }
        if (first) this.tokens.first_request = first;
        else if (this.#measureFirstRequest && event.type === 'assistant' && tokens.input > 0) this.tokens.first_request = { input: tokens.input, cached: tokens.cached };
      }
      if (event.type === 'result') {
        const snapshot: AgentUsage = {
          ...(typeof event.num_turns === 'number' && Number.isFinite(event.num_turns) ? { num_turns: event.num_turns } : {}),
          total_cost_usd: number(event.total_cost_usd), session_id: this.sessionId,
          num_turns: number(event.num_turns), duration_ms: number(event.duration_ms), subtype: String(event.subtype ?? ''), cost_is_estimate: true,
          usage: { input_tokens: number(usage?.input_tokens), output_tokens: number(usage?.output_tokens), cache_creation_input_tokens: number(usage?.cache_creation_input_tokens), cache_read_input_tokens: number(usage?.cache_read_input_tokens) },
          modelUsage: Object.fromEntries(Object.entries(event.modelUsage ?? event.model_usage ?? {}).map(([model, value]) => {
            const counts = value as any;
            return [model, { inputTokens: number(counts?.inputTokens), outputTokens: number(counts?.outputTokens), cacheReadInputTokens: number(counts?.cacheReadInputTokens), cacheCreationInputTokens: number(counts?.cacheCreationInputTokens), costUSD: number(counts?.costUSD) }];
          })),
        };
        if (snapshot.total_cost_usd || Object.values(snapshot.usage).some(Boolean) || Object.values(snapshot.modelUsage).some(counts => Object.values(counts).some(Boolean))) this.usage = snapshot;
        else if (this.usage) this.usage = { ...this.usage, subtype: snapshot.subtype, num_turns: snapshot.num_turns, duration_ms: snapshot.duration_ms };
        this.final = event.structured_output ? JSON.stringify(event.structured_output) : event.result ?? this.final;
        if (event.is_error) this.pause = classifyFailure(event.result ?? event) ?? this.pause;
      }
      for (const block of event.message?.content ?? []) {
        if (block.type === 'text' && event.type === 'assistant') { this.firstText ||= block.text; this.final = block.text; }
        if (block.type === 'tool_result' && block.is_error) {
          const output = Array.isArray(block.content) ? block.content.filter((part: any) => part.type === 'text').map((part: any) => part.text).join('\n') : block.content;
          this.toolDenial ||= sandboxReport(output);
        }
        if (block.type === 'tool_use') {
          const name = block.name; const input = block.input ?? {};
          if (/Read|Glob|Grep/.test(name)) return name === 'Read' && input.file_path ? fileActivity(input.file_path, this.cwd, this.root) : { text: 'Looking through the code', meaningful: false };
          if (/Edit|Write|NotebookEdit/.test(name)) return fileActivity(input.file_path ?? input.notebook_path ?? '.', this.cwd, this.root, true);
          if (name === 'Bash') return commandActivity(input.command ?? '', this.cwd, this.root);
        }
      }
    } else {
      if (event.type === 'turn.completed' && event.usage) {
        this.tokens.input += number(event.usage.input_tokens); this.tokens.cached += number(event.usage.cached_input_tokens); this.tokens.output += number(event.usage.output_tokens);
      }
      const item = event.item;
      if (!item) return;
      if (event.type === 'item.completed' && item.type === 'mcp_tool_call' && item.status === 'completed' &&
          ['research_files', 'foreman_git'].includes(item.server) && item.result && !item.error &&
          !item.result.isError && !item.result.is_error) this.readOnlyToolSucceeded = true;
      if (['agent_message', 'agentMessage'].includes(item.type) && event.type === 'item.completed') { this.firstText ||= item.text ?? ''; this.final = item.text ?? this.final; }
      if (['command_execution', 'commandExecution'].includes(item.type)) {
        if (event.type === 'item.started') return commandActivity(item.command ?? '', this.cwd, this.root);
        if (event.type === 'item.completed') {
          if (item.exit_code !== 0) this.toolDenial ||= sandboxReport(item.aggregated_output);
          else if (item.aggregated_output?.length) this.readOnlyToolSucceeded = true;
        }
      }
      if (['file_change', 'fileChange'].includes(item.type)) return fileActivity(item.changes?.[0]?.path ?? '.', this.cwd, this.root, true);
      if (item.type === 'reasoning') return { text: 'Thinking about the plan', meaningful: false };
    }
  }
}

export function commandPriority(command: string, args: string[], background?: boolean) {
  if (!background) return { command, args };
  // Lower CPU priority without throttling disk reads during agent startup on macOS.
  return { command: process.platform === 'darwin' ? '/usr/bin/nice' : 'nice', args: ['-n', '10', command, ...args] };
}

let activeCommands = 0;
export const commandsActive = () => activeCommands > 0;

/** One process group per command, so cancellation and budgets terminate spawned tools as well. */
export async function runProcess(command: string, args: string[], options: {
  cwd: string; signal: AbortSignal; job?: Job; background?: boolean; slot?: BuildRelease; sweepGroup?: boolean; cleanup?: CleanupOptions; input?: string; env?: NodeJS.ProcessEnv; sandbox?: CheckSandbox;
  stdout?: (chunk: string) => void; stderr?: (chunk: string) => void;
  onSpawn?: (pid: number) => Promise<void>;
  onRunning?: () => () => void;
  onExit?: (at: number) => void;
}): Promise<{ exit: number; output: string; incomplete?: boolean }> {
  if (options.signal.aborted) throw options.signal.reason;
  const script = command === '/bin/sh' && args[0] === '-c' && args[1];
  if (script) {
    await preflight(options.cwd, script, [], options.env, undefined, options.cleanup, options.sandbox);
    options.signal.throwIfAborted();
  }
  let cleanupOutput = '';
  const cleanup = options.cleanup && await commandCleanup({ ...options.cleanup, log: async line => {
    const text = '\n' + line + '\n';
    cleanupOutput += text;
    options.stderr?.(text);
    await options.cleanup?.log?.(line);
  } });
  const git = command === 'git' ? trackLight('git', 'Git in ' + basename(options.cwd)) : undefined;
  const marker = cleanup?.marker ?? (options.slot ? randomUUID() : undefined);
  const launch = marker
    ? { command: '/bin/sh', args: ['-c', 'read -r foreman_start || exit 1; "$@"; code=$?; exit "$code"', 'foreman-cmd-' + marker, command, ...args] }
    : { command, args };
  const protectedCommand = options.sandbox ? sandboxCommand(options.sandbox, launch.command, launch.args) : launch;
  const invocation = commandPriority(protectedCommand.command, protectedCommand.args, options.background);
  const input = marker ? 'start\n' + (options.input ?? '') : options.input;
  activeCommands++;
  return new Promise<{ exit: number; output: string; incomplete?: boolean }>((resolve, reject) => {
    const env = options.env ?? subscriptionEnvironment();
    const child = spawn(invocation.command, invocation.args, {
      cwd: options.cwd, detached: true,
      env: cleanup ? cleanup.environment(env) : marker ? { ...env, FOREMAN_COMMAND_ID: marker } : env,
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams;
    const owned = cleanup?.attach(child);
    const measured = trackJob(child, options.job);
    let output = ''; let spawnError: Error | undefined;
    const supplied = [command, invocation.command];
    let issue: ReturnType<typeof signature>;
    let timedOut = false, loginRefusal: string | undefined;
    const capture = (write?: (chunk: string) => void) => {
      let partial = '', loginPartial = '';
      return (chunk: string) => {
        output = (output + chunk).slice(-65536);
        if (script && !issue) {
          const lines = (partial + chunk).split('\n');
          partial = lines.pop()!.slice(-4096);
          if (lines.length) {
            const text = lines.join('\n');
            issue = signature(text, supplied, options.cwd);
            timedOut ||= playwrightTimeout.test(text);
          }
        }
        if (options.sandbox && !loginRefusal) {
          const lines = (loginPartial + chunk).split('\n');
          loginPartial = lines.pop()!.slice(-4096);
          loginRefusal = refusedLoginRead(options.sandbox, lines.join('\n'));
        }
        write?.(chunk);
      };
    };
    let metadata = Promise.resolve();
    let closed = false;
    let finishRunning: (() => void) | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let killed: Promise<void> | undefined;
    const stop = () => {
      if (owned) {
        killed ??= owned.stop().catch(error => { spawnError ??= error; });
        return;
      }
      if (!child.pid) return;
      const kill = (signal: NodeJS.Signals) => { try { process.kill(-child.pid!, signal); } catch { /* Already exited. */ } };
      kill('SIGTERM');
      killed ??= new Promise(resolve => { killTimer = setTimeout(() => { kill('SIGKILL'); resolve(); }, 1000); });
    };
    // A process outside the command's cleanup scope can still hold its streams.
    const drain = () => { child.stdout.destroy(); child.stderr.destroy(); };
    child.once('exit', () => options.onExit?.(Date.now()));
    if (owned) child.once('exit', () => { void owned.finish().catch(error => { spawnError ??= error; }).finally(() => setImmediate(drain)); });
    // Descendants can keep stdio open after the agent exits, delaying the close event.
    if (options.sweepGroup) child.once('exit', () => { if (child.pid && processGroupAlive(child.pid)) stop(); });
    options.signal.addEventListener('abort', stop, { once: true });
    if (options.signal.aborted) stop();
    child.once('spawn', () => {
      if (!options.slot) finishRunning = options.onRunning?.();
      metadata = (async () => {
        await owned?.ready;
        if (options.slot) await markBuildPid(child.pid!, marker, options.slot);
        await options.onSpawn?.(child.pid!);
        if (options.slot && !closed && !options.signal.aborted) finishRunning = options.onRunning?.();
        if ((marker || options.onSpawn) && (!owned || !options.signal.aborted)) child.stdin.end(input);
      })();
      metadata.catch(error => { spawnError = error; child.stdin.destroy(); stop(); });
    });
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', capture(options.stdout));
    child.stderr.on('data', capture(options.stderr));
    child.on('error', error => {
      spawnError = options.sandbox ? new Error('Foreman could not start macOS check protection. ' + error.message, { cause: error }) : error;
    });
    child.stdin.on('error', () => {}); if (!options.onSpawn && !marker) child.stdin.end(input);
    child.on('close', code => {
      closed = true; finishRunning?.();
      void metadata.catch(() => {}).then(async () => {
        options.signal.removeEventListener('abort', stop);
        if (owned) {
          await killed;
          await owned.finish().catch(error => { spawnError ??= error; });
        } else if (child.pid && !processGroupAlive(child.pid)) clearTimeout(killTimer);
        else if (options.sweepGroup) await killed;
        await measured;
        if (spawnError) return reject(spawnError);
        if (options.sandbox && code !== 0 && /^sandbox-exec:/m.test(output)) {
          return reject(new Error('Foreman could not start macOS check protection. ' + output.trim()));
        }
        if (options.sandbox && code !== 0) {
          loginRefusal ??= refusedLoginRead(options.sandbox, output);
          if (loginRefusal) return reject(new BlockedLoginRead(loginRefusal));
        }
        if (script && code !== 0 && !options.signal.aborted) {
          const failure = await environmentFailure(output, supplied, options.cwd, issue);
          if (failure) return reject(failure);
          if (timedOut || playwrightTimeout.test(output)) await requirements(options.cwd, script, env, true, options.cleanup, options.sandbox);
        }
        resolve({ exit: options.cleanup && options.signal.aborted ? 1 : code ?? 1, output: output + cleanupOutput, ...(timedOut || code === null || options.signal.aborted ? { incomplete: true } : {}) });
      }).catch(reject);
    });
  }).finally(() => { activeCommands--; git?.untrack(); });
}

// Count direct Settings and project-map runs as well as worker-owned runs.
let activeRuns = 0;
export const agentRunsActive = () => activeRuns > 0;
export const cliAdmission: { check?: (agent: Agent) => Promise<void> } = {};
export function blockedGitRead(what: string, why: string) {
  return /(?:\.git\/objects|\bgit (?:history|status|log|diff|show)\b|\bGit object directory\b|\bbad object HEAD\b)/i.test(what + ' ' + why);
}

export function testRunHandOver(answer: { sandbox_blocked?: { what?: unknown; why?: unknown } } | undefined) {
  const { what, why } = answer?.sandbox_blocked ?? {};
  if (typeof what !== 'string' || typeof why !== 'string' || !why.trim() || blockedGitRead(what, why)) return;
  if (/\b(?:creat(?:e|ing)|writ(?:e|ing)|add(?:ing)?|edit(?:ing)?|implement(?:ing)?|generat(?:e|ing))\b(?![./-])/i.test(what)) return;
  const command = /\b(?:node\s+--test|npm\s+(?:run\s+)?test)(?=$|[\s`'"),;]|\.(?=\s|$))/i;
  const verification = /\b(?:run(?:ning)?|verif(?:y|ying|ication)|execut(?:e|ing))\b[^\n]*?\b(?:test\/[^\s`'"]+\.test\.(?:ts|js|mjs)(?=$|[\s`'"),;]|\.(?=\s|$))|with (?:[\w-]+ )*tests\b)/i;
  if (command.test(what) || verification.test(what)) return { summary: `The agent's sandbox refused its own test run (${what.trim()}: ${why.trim()}). Foreman's checks run the tests.`, how_to_test: '', learned: [] };
}

export async function changedFilesPrompt(root: string, withheld: string[], signal: AbortSignal) {
  const status = await promisify(execFile)('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '--no-optional-locks', 'status', '--porcelain', '-z', '--no-renames', '--untracked-files=all'],
    { cwd: root, signal, timeout: 2000, env: subscriptionEnvironment() }).catch(() => undefined);
  if (!status) return '';
  const files = status.stdout.split('\0').filter(Boolean).map(entry => entry.slice(3))
    .filter(path => !looksSecret(path) && !isManaged(path) && !withheld.some(name => path === name || path.startsWith(name + '/')));
  return '\nPending changes Foreman found, relative to the task copy root (up to 30 paths): ' + JSON.stringify(files.slice(0, 30));
}

function agentJob(options: Parameters<typeof executeAgent>[0]): Job | undefined {
  return options.costStore && { store: options.costStore, label: options.label, project: options.costProject ?? options.project?.id ?? null,
    processGroup: 'Agent CLIs',
    kind: options.background ? 'background' : options.lightKind === 'plan' ? 'plan' : options.lightKind === 'review' ? 'review' : options.lightKind === 'chat' ? 'chat' : options.readonly ? 'plan' : 'code' };
}

export class ReadOnlyToolsUnavailable extends Error {}

export async function runAgent(options: Parameters<typeof executeAgent>[0]) {
  const kind = options.lightKind ?? 'agent';
  const admissionSignal = options.interrupt ? AbortSignal.any([options.signal, options.interrupt]) : options.signal;
  const store = options.costStore && 'readSettings' in options.costStore ? options.costStore as ForemanStore : undefined;
  const levels = store ? await providerLevels(store) : undefined;
  const allowance = store && options.onAdmitted && kind !== 'chat' ? await allowanceHold(store, options.agent) : undefined;
  const hold = levels && (() => {
    const { blocked, until } = levels.view(options.agent);
    const allowanceReason = allowance?.();
    if (!blocked) return allowanceReason;
    providerQueued(store!, options.agent, until);
    return providerWaitReason(options.agent);
  });
  let untrack, finish;
  do {
    untrack = options.background && !levels ? undefined : await admitLight(kind, options.label ?? (options.agent + ' in ' + basename(options.cwd)), admissionSignal, options.onWait, options.admitWaitMs, options.slot || options.background ? undefined : agentJob(options), false, Boolean(options.slot) || options.background, hold);
    finish = levels?.start(options.agent);
    if (levels && !finish) untrack?.();
  } while (levels && !finish);
  activeRuns++;
  try {
    options.onAdmitted?.();
    await preflight(options.cwd, undefined, [], undefined, store && { store, agent: options.agent, executable: options.executable });
    await cliAdmission.check?.(options.agent);
    const result = await executeAgent(options);
    if (!admissionSignal.aborted) await finish?.({
      limit: result.parser.pause?.kind === 'limit' ? result.parser.pause : undefined,
      succeeded: !result.exit && !result.parser.error && !result.parser.pause,
    });
    return result;
  } finally { activeRuns--; untrack?.(); await finish?.(); }
}
// Probe shells read the system, the task copy, temp folders, reference data and toolchains, and nothing else on the disk.
async function probeReadRoots(worktree: string, references: string[]) {
  const home = homedir();
  const system = new Set(['/System', '/usr', '/bin', '/sbin', '/dev', '/lib', '/lib32', '/lib64', '/proc', '/sys']);
  const node = nodeExecutable();
  const resolvedNode = await realpath(node).catch(error => {
    if (removedNodeHelper(node, error)) throw new NodeRuntimeRemoved();
    throw error;
  });
  const toolchains = ['/usr', '/bin', '/sbin', '/opt', '/etc', '/private/etc', '/private/var/db/xcode_select_link', '/private/var/db/timezone', '/private/var/select', '/Library/Developer/CommandLineTools',
    '/Applications/Xcode.app/Contents/Developer', resolve(resolvedNode, '../..'),
    ...['.nvm', '.volta', '.fnm', '.local/share/fnm', '.local/share/mise', '.asdf', '.pyenv', '.rbenv', '.rustup', '.cargo/bin', '.bun', '.deno'].map(path => join(home, path))];
  const real = async (paths: string[]) => [...new Set((await Promise.all(paths.map(path => realpath(path).catch(() => '')))).filter(Boolean))];
  // The Claude sandbox reads everything by default and allowRead only reopens denied folders, so deny every top-level folder but the system ones.
  const top = (await readdir('/')).map(name => '/' + name).filter(path => !system.has(path));
  return {
    blocked: [...new Set(await Promise.all(top.map(path => realpath(path).catch(() => path))))].filter(path => !system.has(path) && path !== '/'),
    read: [...new Set([...await real(toolchains), '/private/var/db/xcode_select_link', ...references])],
    write: await real([worktree, tmpdir(), '/tmp']),
  };
}

// Probe shells cannot read the owner's Git config, which would stop Git. Fixture repositories get the owner's name and email and no helpers.
export async function probeGitEnvironment(folder: string, exists: (file: string) => boolean = existsSync, path = process.env.PATH ?? '') {
  const lines: string[] = [];
  for (const key of ['name', 'email']) {
    const value = await promisify(execFile)('git', ['config', '--global', '--get', 'user.' + key], { cwd: folder, timeout: 2000, env: subscriptionEnvironment() })
      .then(result => result.stdout.trim(), () => '');
    if (value && !/["\\\n]/.test(value)) lines.push(`\t${key} = "${value}"`);
  }
  const config = join(folder, 'gitconfig');
  await writeFile(config, lines.length ? `[user]\n${lines.join('\n')}\n` : '');
  const entries = path.split(delimiter).filter(isAbsolute);
  const pathGit = entries.find(dir => join(dir, 'git') !== '/usr/bin/git' && exists(join(dir, 'git')));
  const developerDir = !pathGit && ['/Library/Developer/CommandLineTools', '/Applications/Xcode.app/Contents/Developer']
    .find(dir => exists(join(dir, 'usr/bin/git')));
  const git = pathGit ? join(pathGit, 'git') : developerDir && join(developerDir, 'usr/bin/git');
  if (git) {
    const bin = join(folder, 'bin');
    await mkdir(bin);
    await symlink(git, join(bin, 'git'));
    entries.unshift(bin);
  }
  return { PATH: entries.join(delimiter), ...(developerDir ? { DEVELOPER_DIR: developerDir } : {}), GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', NPM_CONFIG_USERCONFIG: '/dev/null' };
}

async function executeAgent(options: {
  costStore?: Job['store']; costProject?: string | null;
  agent: Agent; model: string; requestedEffort?: Effort; readonly: boolean; noTools?: boolean; webOnly?: boolean; web?: boolean; research?: boolean; probes?: boolean; project?: Project; withheld?: string[]; readDirectories?: string[]; executable?: Executable; cwd: string;
  lightKind?: LightKind; label?: string; admitWaitMs?: number; onAdmitted?: () => void; slot?: BuildRelease; onWait?: (reason: string) => Promise<void>; background?: boolean;
  prompt: string; transcript: string; signal: AbortSignal;
  codexOutsideRepo?: boolean; gitHistoryRetry?: boolean; onRestrictedPrompt?: (prompt: string) => Promise<void>;
  onEvent: (parser: EventParser, activity?: Activity) => void;
  onSpawn?: (pid: number, resuming: boolean) => Promise<void>;
  onRunning?: () => () => void;
  gitDir?: string; codexResumable?: boolean; sessionId?: string; historyPrompt?: string; interrupt?: AbortSignal; worktree?: string;
  taskReadOnly?: boolean; alsoRead?: AlsoRead[]; probeReadOnly?: string[]; taskRecordDir?: string;
}): Promise<{ parser: EventParser; exit: number }> {
  const noFiles = options.noTools || options.webOnly;
  if (noFiles && (!options.readonly || Boolean(options.web) !== Boolean(options.webOnly) || options.noTools && options.webOnly ||
      options.probes || options.taskReadOnly || options.gitDir || options.project || options.worktree ||
      options.alsoRead?.length || options.readDirectories?.length || options.sessionId))
    throw new Error(options.webOnly ? 'Web-only runs require an isolated, read-only session.' : 'Tool-free runs require an isolated, read-only session.');
  const research = options.research || options.readonly;
  const probes = Boolean(options.probes && options.research && options.readonly && options.worktree);
  const taskReadOnly = options.agent === 'codex' && options.readonly && options.taskReadOnly;
  const readOnlyShell = taskReadOnly && !options.web && !probes;
  const shell = probes || !options.readonly || readOnlyShell;
  // A run never has both a shell and web tools. Foreman runs web research as a separate turn.
  const web = Boolean(options.web && !probes);
  // Ephemeral Codex runs stay out of desktop history and cannot be resumed. Replay the full prompt instead.
  if (options.agent === 'codex' && options.sessionId && !options.codexResumable) {
    options = { ...options, sessionId: undefined, prompt: options.historyPrompt ?? options.prompt };
  }
  const parser = new EventParser(options.agent, options.cwd, options.worktree, !options.sessionId); parser.sessionId = options.sessionId ?? '';
  // codex-cli 0.169.0 `codex exec --help` (also `exec resume --help`) lists:
  // "-c, --config <key=value>" / "Override a configuration value".
  // `codex exec --help` lists --ephemeral to run without persisting session files to disk.
  // Pass web_search="live" to exec itself; the root --search option is interactive-only.
  // web_search defaults to "cached", which is still a web tool, so probe turns pass "disabled".
  // Config values: https://developers.openai.com/codex/config-reference/
  // 0.169.0 exec/resume help documents --disable FEATURE; features list marks plugins stable.
  // Exclude plugin-provided build/simulator MCP tools from Foreman's Codex runs.
  const alsoRead = options.alsoRead ?? [];
  const extraFolders = alsoRead.map(entry => entry.folder);
  const extraGitDirs = [...new Set(alsoRead.map(entry => entry.gitDir))];
  const readDirectories = alsoRead.length ? [...new Set([...(options.readDirectories ?? []), ...extraFolders])] : options.readDirectories ?? [];
  const withheld = options.withheld ?? [];
  const ownerFolder = alsoRead.length && withheld.length && options.project
    ? await realpath(join(options.project.repo, options.project.subdir)).catch(() => undefined) : undefined;
  const ownFolders = new Set(ownerFolder ? [await realpath(options.cwd), ownerFolder] : []);
  // With linked projects, file tools use absolute denials instead of matching withheld names everywhere.
  if (ownerFolder && options.taskRecordDir) ownFolders.add(await realpath(options.taskRecordDir));
  // Keep the task project's global denials if its owner checkout cannot be resolved.
  const unscopedWithheld = ownerFolder ? [] : withheld;
  const scopedWithheld = alsoRead.length ? [
    ...[...ownFolders].flatMap(folder => withheld.map(path => join(folder, path))),
    ...alsoRead.flatMap(entry => entry.withheld.map(path => join(entry.folder, path))),
  ] : [];
  const scopedPatterns = scopedWithheld.flatMap(path => [path, path + '/**']);
  const patterns = [...privatePaths, '.npmrc', '.git-credentials', '.aws', '.aws/**', loginFiles.ssh, loginFiles.ssh + '/**'];
  if (options.readonly) patterns.push('*credentials*');
  if (probes || readOnlyShell) {
    patterns.push('.pypirc', 'docs/agent-handoff.md', loginFiles.codex, 'hosts.yml', 'token.json', 'tokens.json');
    for (const dir of [loginFiles.github, '.docker']) patterns.push(dir, dir + '/**');
  }
  const restrictHistory = shell && !readOnlyShell && options.project && await hasProtectedGitFiles(options.project, options.worktree).catch(() => true);
  let prompt = options.prompt;
  if (readOnlyShell) prompt += '\n\nUse the read-only shell or the research_files tools to inspect the task copy.';
  if (options.gitDir && !(options.research && options.readonly)) prompt += '\n\n' + gitToolPrompt;
  if (restrictHistory && !probes) {
    prompt += '\n\n' + restrictedHistoryPrompt;
    if (options.gitHistoryRetry) prompt += '\n' + gitHistoryRetryPrompt;
    const root = options.worktree;
    if (root) {
      const withheld = (options.withheld ?? []).map(path => relative(root, resolve(options.cwd, path)));
      prompt += await changedFilesPrompt(root, withheld, options.signal);
    }
    await options.onRestrictedPrompt?.(prompt);
  }
  // Probe shells deny the task's own Git folder below, so Git still works for fixture repositories in the temp folder.
  if (restrictHistory && !probes) patterns.push('.git/objects', '.git/objects/**');
  const reference = await agentReferenceAccess(options.project, options.worktree, options.project?.reference?.length && shell
    ? [await realpath(options.worktree ?? options.cwd), ...(options.gitDir && !probes ? [await realpath(options.gitDir)] : [])] : []);
  prompt += reference.prompt;
  if (prompt.length > PROMPT_LIMIT_CHARS && /^FOREMAN_STEP: (?:review|security)\n/.test(options.historyPrompt ?? options.prompt)) {
    parser.error = 'Prompt is too long';
    return { parser, exit: 1 };
  }
  if (reference.guard) options.onEvent(parser, { text: `Reference files checked in ${reference.guard.ms} ms.`, meaningful: false });
  // Shells can reach sibling task, Try it and build copies outside the file-tool roots.
  const shellWithheld = new Set([...withheld, ...alsoRead.flatMap(entry => entry.withheld)]);
  const denyRead = [
    ...patterns.map(pattern => `/**/${pattern}`),
    ...[...shellWithheld].flatMap(path => [`/**/${path}`, `/**/${path}/**`]),
    ...extraGitDirs,
  ];
  if (probes) {
    // The scoped file and Git tools can still serve approved records and history.
    for (const dir of [options.costStore?.root, options.gitDir, join(options.worktree!, '.git')]) {
      if (dir) denyRead.push(dir, join(dir, '**'));
    }
  }
  if (restrictHistory && options.gitDir) denyRead.push(resolve(options.gitDir, 'objects'));
  if (readOnlyShell) denyRead.push('/**/.git', '/**/.git/**');
  const deny = ['Read', 'Glob', 'Grep'].flatMap(tool => [
    ...patterns.map(pattern => `${tool}(//**/${pattern})`),
    ...unscopedWithheld.flatMap(path => [`${tool}(//**/${path})`, `${tool}(//**/${path}/**)`]),
    ...scopedPatterns.map(path => `${tool}(/${path})`),
    ...extraGitDirs.map(dir => `${tool}(/${dir}/**)`),
  ]);
  if (restrictHistory && options.gitDir) {
    for (const tool of ['Read', 'Glob', 'Grep']) deny.push(`${tool}(/${resolve(options.gitDir, 'objects')}/**)`);
  }
  if (!options.readonly) {
    for (const dir of readDirectories) deny.push(`Edit(/${dir}/**)`, `Write(/${dir}/**)`);
  }
  const reportWorktree = (options.research === true && options.readonly) || options.gitDir ? options.worktree : undefined;
  const helperNode = nodeExecutable();
  const reportGit = reportWorktree || alsoRead.length ? {
    command: helperNode,
    args: [fileURLToPath(new URL('./research-git.ts', import.meta.url)), JSON.stringify(withheld), reportWorktree ?? '',
      JSON.stringify(Object.fromEntries(alsoRead.map(({ id, repo, withheld }) => [id, { repo, withheld }]))), options.gitDir ?? ''],
  } : undefined;
  const claudeTools = options.webOnly ? 'WebSearch,WebFetch' : options.noTools ? '' : options.readonly ? 'Read,Glob,Grep' + (probes ? ',Bash' : '') + (research && web ? ',WebSearch,WebFetch' : '') : 'Read,Glob,Grep,Edit,Write,Bash';
  const mcp = reportGit || reference.sqlite;
  const researchRoots = [options.worktree ?? options.cwd, ...readDirectories, ...reference.roots];
  const fileArgs = [fileURLToPath(new URL('./research-files.ts', import.meta.url)),
    JSON.stringify([...unscopedWithheld, ...[...scopedWithheld, ...extraGitDirs].map(path => path.slice(1))]),
    JSON.stringify(reference.links), ...researchRoots];
  const claudeFiles = options.readonly && mcp ? { command: helperNode, args: fileArgs } : undefined;
  const mcpConfig = JSON.stringify({ mcpServers: { foreman_git: reportGit, foreman_files: claudeFiles, foreman_sqlite: reference.sqlite } });
  const allowedTools = claudeTools + (reportGit ? ',mcp__foreman_git__git' : '') + (claudeFiles ? ',mcp__foreman_files__read_file,mcp__foreman_files__list_files,mcp__foreman_files__search_files' : '') + reference.tools;
  deny.push(...reference.deny);
  const additionalDirectories = [...readDirectories, ...reference.folders];
  const permissions = { additionalDirectories, deny, ...(reference.reads.length ? { allow: reference.reads } : {}) };
  const denyWrite = [...extraFolders, ...extraGitDirs, ...reference.locations];
  const probeReadOnly = probes ? [...(options.probeReadOnly ?? []), ...readDirectories, join(options.worktree!, '.git'), ...(options.gitDir ? [options.gitDir] : [])] : [];
  if (probes) {
    for (const folder of [options.project?.repo, options.costStore?.root]) {
      if (folder && !within(folder, options.worktree!)) probeReadOnly.push(folder);
    }
    // Write roots are real paths, so compare and protect the real form of each folder as well.
    probeReadOnly.push(...await Promise.all(probeReadOnly.map(path => realpath(path).catch(() => path))));
  }
  denyWrite.push(...probeReadOnly);
  const probeRoots = probes ? await probeReadRoots(options.worktree!, reference.roots) : undefined;
  // Tools outside the shell sandbox, such as the Git history tool, also read this config, so probes must not change it.
  const probeGit = probes ? await realpath(await mkdtemp(join(tmpdir(), 'foreman-probe-git-'))) : undefined;
  if (probeGit) denyWrite.push(probeGit);
  if (restrictHistory && options.gitDir) denyWrite.push(resolve(options.gitDir, 'objects'));
  const claudeSettings = {
    forceLoginMethod: 'claudeai', ...(mcp ? { disableAllHooks: true } : {}),
    permissions,
    sandbox: {
      enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false,
      ...(alsoRead.length || probes ? { failIfUnavailable: true } : {}),
      ...(probes ? { network: { allowedDomains: [] } } : {}),
      filesystem: {
        denyRead: probeRoots ? [...denyRead, ...probeRoots.blocked] : denyRead,
        ...(probeRoots ? { allowRead: [...probeRoots.write, ...probeRoots.read] } : {}),
        allowWrite: options.gitDir && !probes ? [options.gitDir] : [],
        ...(denyWrite.length ? { denyWrite } : {}),
      },
    },
  };
  const args = options.agent === 'claude' ? ['-p', '--output-format', 'stream-json', '--verbose', ...(mcp ? [] : ['--safe-mode']),
    '--restricted', '--disable-slash-commands', '--permission-mode', !shell && !mcp ? 'plan' : 'dontAsk',
    '--permission-prompts', 'none', '--setting-sources', '', '--strict-mcp-config', '--mcp-config', mcpConfig,
    '--settings', JSON.stringify(claudeSettings), '--tools', claudeTools, '--allowedTools', allowedTools] :
    ['-a', 'never', 'exec',
      ...(options.codexOutsideRepo ? ['--skip-git-repo-check'] : []),
      ...(options.noTools || readOnlyShell || probes || options.research && options.web === false ? ['-c', 'web_search="disabled"']
        : research && options.readonly && web ? ['-c', 'web_search="live"'] : []),
      '--json', ...(options.codexResumable ? [] : ['--ephemeral']), '--ignore-user-config', '--disable', 'plugins',
      ...(!shell && !noFiles ? ['-c', 'sandbox_mode="read-only"'] : []), '-c', 'approval_policy="never"', '-c', 'forced_login_method="chatgpt"'];
  if (research && !shell && options.agent === 'codex') args.push('--disable', 'shell_tool', '--disable', 'unified_exec');
  if (!noFiles && options.agent === 'codex' && (research || alsoRead.length)) {
    if (taskReadOnly) args.push('-c', 'mcp_servers.research_files.required=true');
    if (taskReadOnly && !shell) {
      prompt += '\n\nStart by calling research_files.list_files to inspect the task copy. Use research_files.read_file and research_files.search_files for source files.';
    }
    args.push(
      '-c', 'mcp_servers.research_files.tools={read_file={approval_mode="approve"},list_files={approval_mode="approve"},search_files={approval_mode="approve"}}',
      '-c', `mcp_servers.research_files.command=${JSON.stringify(helperNode)}`,
      '-c', `mcp_servers.research_files.args=${JSON.stringify(fileArgs)}`);
  }
  if (options.agent === 'codex') args.push(...reference.codex);
  if (reportGit && options.agent === 'codex') args.push(
    '-c', 'mcp_servers.foreman_git.tools={git={approval_mode="approve"}}',
    '-c', `mcp_servers.foreman_git.command=${JSON.stringify(reportGit.command)}`,
    '-c', `mcp_servers.foreman_git.args=${JSON.stringify(reportGit.args)}`);
  if (research && options.agent === 'claude') {
    const privateFiles = ['//**/' + loginFiles.foreman, '**/.env', '**/.env.*', '**/.envrc', '**/' + loginFiles.netrc, '**/.npmrc', '**/.pypirc',
      '**/*.pem', '**/*.key', '**/*credentials*', '**/.aws/**', '**/' + loginFiles.ssh + '/**', '**/.git/**', '**/docs/agent-handoff.md'];
    const deniedTools = ['Read', 'Glob', 'Grep'].flatMap(tool => privateFiles.map(path => `${tool}(${path})`));
    deniedTools.push('Glob(**/node_modules/**)', 'Grep(**/node_modules/**)', 'Glob(**/Pods/**)', 'Grep(**/Pods/**)');
    args.push('--disallowedTools', deniedTools.join(','));
  }
  if (options.agent === 'claude' && options.sessionId) args.push('--resume', options.sessionId);
  // Claude --help lists --effort <level>. Codex accepts model_reasoning_effort via -c.
  if (options.requestedEffort) {
    if (options.agent === 'claude') args.push('--effort', options.requestedEffort);
    else args.push('-c', `model_reasoning_effort=${JSON.stringify(options.requestedEffort)}`);
  }
  if (options.model) args.push('--model', options.model);
  if (options.agent === 'codex' && shell) {
    // codex 0.171 sandbox --help supports named profiles. Extending :workspace keeps
    // its write and network limits while adding filesystem read denials.
    const filesystem = new Map(denyRead.map(path => [path, 'deny']));
    if (probeRoots) {
      // Probe profiles list every readable folder instead of extending :workspace, which reads the whole disk.
      filesystem.set(':minimal', 'read');
      for (const path of probeRoots.read) if (!filesystem.has(path)) filesystem.set(path, 'read');
      for (const path of probeRoots.write) filesystem.set(path, 'write');
      // Anything a probe may otherwise write, such as the restore snapshot in a temp cache, becomes read-only. Denied folders stay denied.
      for (const path of probeReadOnly) {
        if (probeRoots.write.some(root => within(root, path)) && !denyRead.some(denied => within(denied, path))) filesystem.set(path, 'read');
      }
      filesystem.set(probeGit!, 'read');
    } else if (readOnlyShell) {
      filesystem.set(':minimal', 'read');
      for (const path of await Promise.all([...researchRoots, options.cwd].map(path => realpath(path).catch(() => path)))) {
        if (!filesystem.has(path)) filesystem.set(path, 'read');
      }
      if (options.gitDir) {
        const gitDir = await realpath(options.gitDir).catch(() => options.gitDir!);
        filesystem.set(gitDir, 'deny');
        filesystem.set(join(gitDir, '**'), 'deny');
      }
    } else for (const folder of extraFolders) if (!filesystem.has(folder)) filesystem.set(folder, 'read');
    if (options.gitDir && !probes && !readOnlyShell) filesystem.set(options.gitDir, 'write');
    if (!probes && !readOnlyShell && options.project?.share_agents && options.worktree) {
      for (const path of await readableSecretFiles(options.project)) {
        if (alsoRead.length && withheld.some(name => ('/' + path + '/').includes('/' + name + '/'))) continue;
        const file = resolve(options.worktree, options.project.subdir, path);
        // Reopen only a literal file in the copy. A folder or glob would grant access to other files.
        if (/[*?{}[\]\\]/.test(file) || await realpath(file).catch(() => '') !== file) continue;
        if ((await lstat(file)).isFile()) filesystem.set(file, 'read');
      }
    }
    for (const path of reference.locations) if (!readOnlyShell) filesystem.set(path, 'read');
    const entries = [...filesystem].map(([path, mode]) => `${JSON.stringify(path)}=${JSON.stringify(mode)}`);
    args.push('--strict-config', '-c', 'default_permissions="foreman"', ...(probes || readOnlyShell ? [] : ['-c', 'permissions.foreman.extends=":workspace"']),
      '-c', `permissions.foreman.filesystem={${entries.join(',')}}`);
  }
  if (noFiles && options.agent === 'codex') args.push('--strict-config', '--disable', 'multi_agent', '--disable', 'apps', '-c', 'tools.view_image=false',
    '-c', 'default_permissions="foreman"', '-c', 'permissions.foreman.filesystem={":root"="deny"}');
  if (options.agent === 'codex') args.push(...(options.sessionId ? ['resume', options.sessionId] : []), '-');
  const writer = createWriteStream(options.transcript, { flags: 'a' });
  const writerDone = finished(writer); writerDone.catch(() => {});
  const interrupted = new AbortController();
  const toolsInFlight = new Set<string>(); let interruptTimer: ReturnType<typeof setTimeout> | undefined;
  const requestInterrupt = () => {
    if (parser.sessionId && !toolsInFlight.size) interrupted.abort();
    else interruptTimer ??= setTimeout(() => interrupted.abort(), 19000);
  };
  options.interrupt?.addEventListener('abort', requestInterrupt, { once: true });
  if (options.interrupt?.aborted) requestInterrupt();
  let pending = ''; let stderr = ''; let reportGitMissing = false; let removedHelper = false;
  const helperFailure = (diagnostic: string) => /ENOENT|No such file/i.test(diagnostic) && (
    reference.sqlite && /\bforeman_sqlite\b/.test(diagnostic) && removedNodeHelper(reference.sqlite.command) ||
    (diagnostic.includes(helperNode) || /\b(?:research_files|foreman_git|foreman_files)\b/.test(diagnostic)) && removedNodeHelper(helperNode)
  );
  const line = (text: string) => { if (reportGitMissing) return; try { const event = JSON.parse(text); const activity = parser.push(event); options.onEvent(parser, activity);
    if (options.agent === 'codex' && ['error', 'warning', 'turn.failed'].includes(event.type) && helperFailure(text)) {
      removedHelper = reportGitMissing = true;
      interrupted.abort();
      return;
    }
    if (options.agent === 'claude' && event.type === 'system' && event.subtype === 'init' &&
        (event.mcp_servers?.some?.((server: { name: string; status: string }) =>
          server.status === 'failed' && (server.name === 'foreman_sqlite' && reference.sqlite ? removedNodeHelper(reference.sqlite.command)
            : ['foreman_git', 'foreman_files'].includes(server.name) && removedNodeHelper(helperNode))) ||
          reportGit && !event.tools?.includes?.('mcp__foreman_git__git') && removedNodeHelper(helperNode))) {
      removedHelper = reportGitMissing = true;
      interrupted.abort();
      return;
    }
    if (reportGit && options.agent === 'claude' && event.type === 'system' && event.subtype === 'init' &&
        (!Array.isArray(event.tools) || !event.tools.includes('mcp__foreman_git__git'))) {
      reportGitMissing = true;
      parser.error = 'The git history tool did not start. Foreman could not start it.';
      parser.pause = undefined;
      interrupted.abort();
      return;
    }
    if (event.type === 'item.started' && !['agent_message', 'reasoning'].includes(event.item?.type)) toolsInFlight.add(event.item?.id ?? event.item?.type);
    if (event.type === 'item.completed') toolsInFlight.delete(event.item?.id ?? event.item?.type);
    for (const block of event.message?.content ?? []) {
      if (block.type === 'tool_use') toolsInFlight.add(block.id ?? block.name);
      if (block.type === 'tool_result') toolsInFlight.delete(block.tool_use_id);
    }
    if (options.interrupt?.aborted && parser.sessionId && !toolsInFlight.size) interrupted.abort(); } catch { /* A CLI diagnostic is retained even when it isn't JSON. */ } };
  let result, referenceError, completed = false;
  const command = options.executable?.command;
  const agentNode = command === process.execPath;
  const executable = agentNode ? helperNode : command ?? options.agent;
  parser.supplied = [executable, helperNode, ...(reference.sqlite ? [reference.sqlite.command] : [])];
  try {
    const files = !noFiles && options.agent === 'codex' && (research || alsoRead.length) ? { command: helperNode, args: fileArgs } : claudeFiles;
    await preflight(options.cwd, undefined, [reportGit, files, reference.sqlite]);
    result = await runProcess(executable, [...options.executable?.args ?? [], ...args], {
      job: agentJob(options), sweepGroup: probes, env: probeGit ? { ...subscriptionEnvironment(), ...await probeGitEnvironment(probeGit) } : undefined,
      cwd: options.cwd, background: options.background, slot: options.slot, signal: AbortSignal.any([options.signal, interrupted.signal]), input: prompt, onRunning: options.onRunning,
      onSpawn: options.onSpawn && (pid => options.onSpawn!(pid, Boolean(options.sessionId))),
      stdout: chunk => { pending += chunk; let end; while ((end = pending.indexOf('\n')) >= 0) { const text = pending.slice(0, end); writer.write(text + '\n'); line(text); pending = pending.slice(end + 1); } },
      stderr: chunk => { stderr = (stderr + chunk).slice(-16384); writer.write(JSON.stringify({ type: 'foreman.stderr', text: chunk }) + '\n'); },
    });
    if (pending.trim()) { writer.write(pending + '\n'); line(pending); }
    if (!options.signal.aborted && !parser.pause && (removedHelper || result.exit && stderr)) {
      const missing = await environmentFailure(stderr + '\n' + parser.error, parser.supplied, options.cwd);
      if (missing) throw missing;
    }
    if (!removedHelper && !parser.pause && !options.signal.aborted) {
      const failure = parser.error || (parser.final?.includes('"sandbox_blocked"') ? parser.final : result.exit ? stderr : '');
      if (failure) await verifyToolFailure(failure, options.cwd, [reportGit, files, reference.sqlite]);
    }
    completed = true;
  } catch (error) {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
      const missing = await environmentFailure(error.message, parser.supplied, options.cwd);
      if (missing) throw missing;
    }
    if (agentNode && removedNodeHelper(executable, error)) removedHelper = true;
    if (removedHelper && !(error instanceof Environment)) throw new NodeRuntimeRemoved();
    throw error;
  } finally {
    clearTimeout(interruptTimer); options.interrupt?.removeEventListener('abort', requestInterrupt);
    if (probeGit) await rm(probeGit, { recursive: true, force: true });
    writer.end();
    referenceError = await referenceFailure(reference.guard);
    await writerDone;
    if (referenceError && !completed) throw new ReferenceError(referenceError);
  }
  if (!referenceError && (removedHelper || stderr.split('\n').some(helperFailure))) throw new NodeRuntimeRemoved();
  if (referenceError) {
    parser.referenceGuardFailed = true;
    parser.error = referenceError;
    parser.pause = undefined;
    return { parser, exit: 1 };
  }
  if (taskReadOnly && result.exit &&
      /(?:required MCP|MCP (?:client|server)).{0,120}research_files|research_files.{0,120}(?:failed|timed out)/i.test(stderr + "\n" + parser.error)) {
    throw new ReadOnlyToolsUnavailable('Codex could not start its read-only file tools.');
  }
  if (reportGitMissing) return { parser, exit: result.exit || 1 };
  if (result.exit !== 0) { parser.pause ??= classifyFailure(stderr); parser.error ||= oneLine(stderr) || 'The agent exited before finishing.'; }
  if (options.sessionId && !options.signal.aborted && !options.interrupt?.aborted && !parser.pause && result.exit && /no rollout found|no (?:saved )?(?:session|thread|conversation) found|(?:session|thread|conversation).*(?:not found|does not exist|unknown|cannot (?:find|resume))|unknown (?:subcommand|argument).*resume|unexpected argument.*resume/i.test(parser.error + stderr)) {
    return executeAgent({ ...options, sessionId: undefined, prompt: options.historyPrompt ?? options.prompt });
  }
  return { parser, exit: result.exit };
}
