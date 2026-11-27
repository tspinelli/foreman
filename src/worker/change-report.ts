import type { ChangeReport } from '../core/types.ts';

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
