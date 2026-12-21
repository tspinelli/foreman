import { glob, realpath, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { RunReceipt } from '../core/types.ts';

const threadId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export function codexFixSession(runs: RunReceipt[], next: Pick<RunReceipt, 'agent' | 'model' | 'effort_requested'>) {
  const previous = runs.findLast(run => !run.instructions_only && (run.step === 'code' || run.step === 'chat' && run.chat_step === 'code'));
  return next.agent === 'codex' && previous?.agent === next.agent &&
    previous.codex_resumable && previous.ended && threadId.test(previous.session_id) &&
    previous.model === next.model && (previous.effort_requested ?? null) === (next.effort_requested ?? null)
    ? previous.session_id : undefined;
}

export function codexFixTokens(
  runs: RunReceipt[], requestedSession: string | undefined, actualSession: string, tokens: RunReceipt['tokens'],
) {
  if (!requestedSession || requestedSession !== actualSession) return tokens;
  const own = { ...tokens };
  for (const run of runs) {
    if (run.agent !== 'codex' || run.session_id !== actualSession) continue;
    own.input -= run.tokens.input;
    own.cached -= run.tokens.cached;
    own.output -= run.tokens.output;
  }
  return { input: Math.max(0, own.input), cached: Math.max(0, own.cached), output: Math.max(0, own.output) };
}

export function codexFixPrompt(failure: string) {
  const diff = failure.lastIndexOf('\nDiff against the base commit:\n');
  return `FOREMAN_STEP: fix
Fix only the failing check or findings below in the current task copy. Follow the coding run's boundaries and strict JSON result format. Describe the whole task in the result and update the check steps and watch list if behaviour changed.

${diff < 0 ? failure : failure.slice(0, diff)}`;
}

export async function removeCodexFixSessions(runs: RunReceipt[], home = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  const ids = new Set(runs.filter(run => run.agent === 'codex' && run.codex_resumable &&
    threadId.test(run.session_id)).map(run => run.session_id));
  if (!ids.size) return;
  const root = await realpath(home).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!root) return;
  for await (const entry of glob(['sessions/*/*/*/rollout-*.jsonl', 'archived_sessions/rollout-*.jsonl'], { cwd: root })) {
    if (!ids.has(entry.slice(-42, -6))) continue;
    const file = join(root, entry);
    const target = await realpath(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (file === target) await rm(file, { force: true });
  }
}
