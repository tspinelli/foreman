import { MissingProvider } from './providers.ts';
import { Environment, environmentFailure, repeated } from './environment.ts';
import { NodeRuntimeRemoved } from '../core/node-runtime.ts';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Agent, RunReceipt, Task } from '../core/index.ts';
import { networkErrorLine } from '../core/task-stop.ts';
import type { Context } from './index.ts';
import { canResumeAfterSleep, sleepResumed, sleepTimeout } from './sleep-retry.ts';
import { sleptBetween } from './power-watch.ts';
import { BudgetStop, timeProcess } from './task-budget.ts';
import { ReferenceError } from './references.ts';

const networkFailure = /\b(?:ENOTFOUND|ENETUNREACH|EHOSTUNREACH|DNS|can't reach the API server|connection (?:reset|timed out)|workspace routing discovery failed)\b/i;
const interruptedStream = /^(?:stream disconnected before completion|(?:Connection failed: )?error sending request|Reconnecting\.\.\. waiting for network|API Error: Connection error|Unable to connect to API|Request timed out)\b/i;

export class NetworkInterruption extends Error {
  readonly agent: Agent;
  readonly snapshot: string;
  readonly afterSleep: boolean;
  constructor(agent: Agent, snapshot: string, cause: unknown, afterSleep: boolean) {
    super('The agent lost its network connection.', { cause });
    this.agent = agent;
    this.snapshot = snapshot;
    this.afterSleep = afterSleep;
  }
}

export class SleepRetryFailed extends Error {
  constructor(cause: unknown) {
    super(`The step failed after resuming from sleep: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

export function researchFollowUpSession(receipts: readonly RunReceipt[], agent: Agent) {
  return receipts.findLast(r => r.step === 'research' && r.agent === agent && r.session_id)?.session_id;
}

export function agentAttemptBudget(ctx: Context, task: Task, receipt: RunReceipt) {
  const parent = ctx.parallelParent ?? ctx;
  const tokens = ctx.tokens;
  let charged = 0, started: number | undefined;
  const sleepTimedOut = (message: string) => started !== undefined && sleepTimeout.test(message) &&
    sleptBetween(started, Date.now());
  const interrupted = (message: string, afterSleep = sleepTimedOut(message)) =>
    (!afterSleep || canResumeAfterSleep(task)) &&
    (networkFailure.test(message) || interruptedStream.test(message) || Boolean(networkErrorLine(message)) ||
      (canResumeAfterSleep(task) && started !== undefined && sleptBetween(started, Date.now())));
  const canRefund = () => !ctx.controller.signal.aborted || ctx.controller.signal.reason instanceof BudgetStop;
  const onRunning = () => {
    started ??= Date.now();
    const stop = timeProcess(ctx, task)();
    return () => {
      const before = parent.spent;
      stop();
      charged += parent.spent - before;
    };
  };
  const refund = (exit = -1) => {
    receipt.exit = exit || 1;
    if (ctx.teamTurn) parent.tokens -= ctx.tokens - tokens;
    ctx.tokens = tokens;
    parent.spent -= charged;
    if (ctx.controller.signal.reason instanceof BudgetStop) ctx.controller = new AbortController();
    // Keep actual usage in history, but exclude this turn from the task budget and fix round.
    delete receipt.budget_epoch;
    delete receipt.fix_gate;
    delete receipt.fix_round;
    charged = 0;
  };
  return {
    onRunning,
    updateTokens(error: string) {
      if (error && interrupted(error)) return;
      ctx.tokens = tokens + receipt.tokens.input - receipt.tokens.cached + receipt.tokens.output;
      if (ctx.tokens >= task.budget.tokens) ctx.controller.abort(new BudgetStop('Ran out of its token budget.'));
    },
    async run<T extends { exit: number; parser: { error: string; referenceGuardFailed?: boolean; pause?: unknown; final?: string; supplied?: string[]; cwd?: string } }>(agent: Agent, snapshot: string, run: () => Promise<T>) {
      started = undefined;
      let result: T;
      try { result = await run(); }
      catch (error) {
        if (error instanceof ReferenceError) throw error;
        const message = error instanceof Error ? error.message : String(error);
        const afterSleep = sleepTimedOut(message);
        if (error instanceof Environment && repeated(task, error)) throw new Error(error.issue.message);
        if (canRefund() && (error instanceof Environment || error instanceof MissingProvider || error instanceof NodeRuntimeRemoved)) refund();
        else if (!ctx.teamTurn && canRefund() && interrupted(message, afterSleep)) {
          refund();
          throw new NetworkInterruption(agent, snapshot, error, afterSleep);
        }
        throw error;
      }
      if (!result.parser.referenceGuardFailed && canRefund()) {
        const { error, final, pause } = result.parser;
        const afterSleep = sleepTimedOut(error);
        const failure = await environmentFailure(error || (final?.includes('"sandbox_blocked"') ? final : ''), result.parser.supplied, result.parser.cwd);
        if (failure && !pause && repeated(task, failure)) return result;
        if (pause || failure) refund(result.exit);
        if (failure && !pause) throw failure;
        if (!ctx.teamTurn && !pause && (result.exit || error) && interrupted(error, afterSleep)) {
          refund(result.exit);
          const failure = new Error(error || 'The agent exited before finishing.');
          throw new NetworkInterruption(agent, snapshot, failure, afterSleep);
        }
      }
      return result;
    },
  };
}

async function reachable(agent: Agent, signal: AbortSignal) {
  const url = agent === 'claude' ? 'https://api.anthropic.com/' : 'https://chatgpt.com/';
  try {
    const response = await fetch(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
    return response.status < 500;
  } catch { return false; }
}

export function retryAgentNetwork<Args extends unknown[], T>(
  attempt: (snapshot: string | undefined, ctx: Context, ...args: Args) => Promise<T>,
  activity: (id: string, text: string, waiting: boolean) => Promise<void>,
  probe = reachable,
  delay = (signal: AbortSignal) => sleep(30_000, undefined, { signal }),
) {
  return async (ctx: Context, ...args: Args): Promise<T> => {
    let snapshot: string | undefined;
    let reachableFailures = 0;
    let resumed = false;
    for (;;) {
      const started = Date.now();
      try { return await attempt(snapshot, ctx, ...args); }
      catch (error) {
        if (resumed && (error instanceof NetworkInterruption || error instanceof Error && sleepTimeout.test(error.message))) {
          throw new SleepRetryFailed(error instanceof NetworkInterruption ? error.cause : error);
        }
        if (!(error instanceof NetworkInterruption)) throw error;
        const signal = ctx.controller.signal;
        snapshot ??= error.snapshot;
        signal.throwIfAborted();
        await activity(ctx.id, 'Waiting for the network to come back', true);
        let firstProbe = true;
        try {
          while (!signal.aborted) {
            await delay(signal);
            signal.throwIfAborted();
            if (await probe(error.agent, signal)) break;
            firstProbe = false;
          }
        } catch (error) {
          signal.throwIfAborted();
          throw error;
        }
        signal.throwIfAborted();
        if (error.afterSleep) {
          resumed = true;
          await activity(ctx.id, sleepResumed, false);
          continue;
        }
        if (!firstProbe || sleptBetween(started, Date.now())) reachableFailures = 0;
        else if (++reachableFailures === 3) throw error.cause;
        await activity(ctx.id, 'The network is back. Trying this step again.', false);
      }
    }
  };
}
