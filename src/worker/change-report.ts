import { wellFormedDecision } from '../core/decision.ts';
import type { ChangeReport, CodeResult, Task } from '../core/types.ts';

export function parseChangeReport(value: unknown): ChangeReport | undefined {
  if (!value || typeof value !== 'object') return;
  const { plain_words, file_reasons, tests_added, outside_request } = value as Partial<ChangeReport>;
  if (typeof plain_words !== 'string' || !plain_words.trim()) return;
  return {
    plain_words: plain_words.trim(),
    file_reasons: Array.isArray(file_reasons) ? file_reasons.filter(entry =>
      typeof entry?.file === 'string' && entry.file.trim() && typeof entry.reason === 'string' && entry.reason.trim()) : [],
    ...(typeof tests_added === 'number' && Number.isSafeInteger(tests_added) && tests_added >= 0 ? { tests_added } : {}),
    ...(typeof outside_request === 'string' ? { outside_request: outside_request.trim() } : {}),
  };
}

export const hasCheckSteps = (value: any) => Array.isArray(value?.check_steps) && value.check_steps.length > 0 && value.check_steps.every((step: any) => typeof step === 'string' && step.trim()) && Array.isArray(value.watch_for) && value.watch_for.every((step: any) => typeof step === 'string' && step.trim());
export const codeResult = (value: any, requireSteps = true): CodeResult => {
  if (!value || typeof value.summary !== 'string' || !value.summary.trim() || typeof value.how_to_test !== 'string' || !Array.isArray(value.learned) || !value.learned.every((s: unknown) => typeof s === 'string')) throw new Error('The agent did not return the required result JSON.');
  if (requireSteps && !hasCheckSteps(value)) throw new Error('The agent did not supply steps for checking the app.');
  const updates = Array.isArray(value.test_updates) ? value.test_updates.filter((u: any) =>
    u && [u.file, u.test, u.reason].every(field => typeof field === 'string')) : undefined;
  const change_report = parseChangeReport(value.change_report);
  const screen_proof_flow = typeof value.screen_proof_flow === 'string' ? value.screen_proof_flow.trim() || undefined : undefined;
  return {
    ...(change_report ? { change_report } : {}),
    ...(typeof value.screenshot_path === 'string' ? { screenshot_path: value.screenshot_path } : {}),
    ...(screen_proof_flow ? { screen_proof_flow } : {}),
    ...(updates?.length ? { test_updates: updates } : {}),
    summary: value.summary, how_to_test: value.how_to_test, learned: value.learned, check_steps: value.check_steps, watch_for: value.watch_for,
  };
};

export function agentResult(value: any, text: string, task: Task): any {
  if (task.state === 'checking' && value?.decision !== undefined && !wellFormedDecision(value.decision)) {
    const previous = task.worker?.result;
    const checks = hasCheckSteps(value) ? value : previous;
    return {
      ...value,
      summary: typeof value.summary === 'string' && value.summary.trim()
        ? value.summary : 'The fix attempt returned a decision Foreman could not use.',
      how_to_test: typeof value.how_to_test === 'string' ? value.how_to_test : previous?.how_to_test ?? '',
      learned: Array.isArray(value.learned) ? value.learned.filter((item: unknown) => typeof item === 'string') : [],
      check_steps: checks?.check_steps?.length ? checks.check_steps : ['Open the task and check the review findings.'],
      watch_for: checks?.watch_for ?? [],
    };
  }
  const blocked = value?.build_blocked;
  const cannotBuild = /\b(?:could not|couldn't|cannot|can't|unable to|did not|was not able to)\b[^\n.!?]{0,100}\b(?:build|xcodebuild|gradle|simulator|emulator|device)\b/i.test(value ? `${value.summary ?? ''}\n${value.how_to_test ?? ''}` : text);
  if (!blocked && !cannotBuild) return value;
  const detail = blocked ? `${blocked.step ?? 'Device build'}: ${blocked.error ?? 'The agent could not build the app.'}` : value?.how_to_test || text;
  return { ...value,
    summary: `${value?.summary || 'The agent left device verification to the owner.'}\n\nNeeds a device check\n${detail}`,
    how_to_test: `Needs a device check. Use Try it for this task and check the requested behaviour.\n${detail}`,
    learned: value?.learned ?? [],
    check_steps: value?.check_steps?.length ? value.check_steps : ['Press Try it for this task, open the changed screen and check the requested behaviour.'],
    watch_for: value?.watch_for ?? [],
  };
}
