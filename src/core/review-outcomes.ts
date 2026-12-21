import type { ReviewRecord, Task } from './types.ts';

export function recordReviewOutcomes(task: Task, review: ReviewRecord,
  decide: (finding: ReviewRecord['findings'][number], index: number) => 'upheld' | 'waived' | undefined) {
  if (task.review_risk?.level !== 'high' || review.result !== 'failed' || review.gate === 'report') return;
  for (const [index, finding] of review.findings.entries()) {
    const outcome = decide(finding, index);
    if (!outcome) continue;
    const outcomes = task.review_outcomes ??= {};
    const key = finding.same_as ?? finding.id;
    outcomes[key] = { ...(outcomes[key] ?? { agent: review.agent, model: review.model }), outcome };
  }
}
