import type { ReviewFinding } from './review-rounds.ts';

export const normalUseExamples = 'Normal use includes restarts, lost network, failed commands, several tasks at once and two synced devices.';
export const rareFaultCases = 'a file or folder swapped between two of our own steps, a second Foreman board, hand-damaged data or a version we do not run';

export const normalUseReviewRule = 'Block only on a fault met in normal use by the people who use this product. '
  + normalUseExamples + ' Name the ordinary steps that cause it. '
  + 'If it needs ' + rareFaultCases + ', put it in notes.';

export const fixReviewInstructions = 'This is a fix review. Check each numbered open finding. Return its number in resolved if fixed, in withdrawn if it no longer applies, or as previous on a blocking finding if still open. Do not review the rest of the task again or return plan_wrong. A new blocker must be a serious fault (wrong behaviour, data loss or security) introduced by the fix. Mark it P1, cite the changed line and give introduced_by_fix explaining what the fix did and why the fault could not have been seen in the first review. Put minor observations in notes as suggested follow-up tasks.'
  + ' If closing a finding needs new machinery for a rare case, withdraw it and suggest the simpler code in notes.';

export const blockingRule = 'Permanent loss or silent overwrite of user data, a regression from behaviour that previously kept data, a security exposure, or a test changed to assert a worse outcome is BLOCKING. Return each such finding in blocking, never as a note after "No blocking findings".';

export function describedDefect(note: ReviewFinding) {
  return note.priority === 'P1' || /\b(permanently lost|data loss|overwritten|is lost|cannot be recovered)\b/i.test(note.text);
}

export function seriousFixFinding(item: ReviewFinding, changedLine: boolean) {
  return item.priority === 'P1' && changedLine && !!item.introduced_by_fix;
}
