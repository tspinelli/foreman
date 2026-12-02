import type { ChangeReport, CodeResult } from '../core/types.ts';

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
