import { hiccup } from './task-stop.ts';
import { checkSetupStop, packageFactStop, stuckReason, testsBudgetStop } from './stuck-reasons.ts';
import type { Task } from './types.ts';

export const needsStopAdvice = (t: Task) => t.state === 'stuck' || t.state === 'decision' && !t.decision?.choices?.length;
const press = (label: string, why: string) => `Press ${label} because ${why}.`;
const checkUnavailable = "The check itself couldn't run:";

// Keeps the cause and any step Foreman recorded before its button.
function recordedStep(reason: string, retry: string) {
  const sentences = reason.split('\nFailing tests:')[0].split(/(?<=[.!?])\s+(?=[A-Z])/);
  const at = sentences.findIndex(sentence => /\b(?:Try|Push) again\b|\bstart the task again\b/.test(sentence));
  if (at < 0) return;
  let step = sentences[at].replace(/^Try again continues .*/, 'Try again to continue the merge.').replace(/, or cancel it\.$/, '.')
    .replace(/^Or rewrite /, 'Rewrite ').replace(/^Rewrite them /, 'Rewrite the commits ')
    .replace(/^The agent's explanation is shown below; reply with what it needs/, 'Reply with what the agent needs')
    .replace(/^(?:(?:Choose|Press|Use) )?(?:Try|Push) again\b/, 'Press ' + retry)
    .replace(/\busing Push again\b/, 'pressing ' + retry)
    .replace(/\b(?:(?:choose|press|use) (?:Try|Push) again|then Try again|start the task again)\b/, match => (match.startsWith('then') ? 'then ' : '') + 'press ' + retry);
  if (!/\bpress(?:ing)? (?:Try|Push) again\b/i.test(step)) step = `Press ${retry}.`;
  if (!at && !step.startsWith('Press ')) return step;
  return `${at && sentences[0].length <= 160 ? sentences[0] : stuckReason(reason).label + '.'} ${step}`;
}

function unavailableAdvice(reason: string, retry: string, knownPort?: number) {
  const port = knownPort ?? reason.match(/^The check itself couldn't run: port (\d+) is already in use/)?.[1];
  if (port) return `Stop the server on port ${port}, then press ${retry} so the check can use that port.`;
  return recordedStep(reason, retry) ?? `Fix the missing setup on the Mac, then press ${retry} so the check can run.`;
}

export function recordedStopAdvice(t: Task, fixed?: string) {
  if (!needsStopAdvice(t)) return;
  if (t.state === 'decision') return press('Answer in my own words', 'Foreman needs your instructions to continue');
  const reason = t.needs_you_reason;
  if (t.feature_work?.action === 'try') return press('Add a note', 'the feature trial stopped and needs your instructions');
  if (/update background assets/i.test(t.title)) return press('Cancel and clean up', 'this task cannot be retried');
  if (t.plan_risk_pending) return press('Approve to continue', 'the change touches higher-risk work than the plan covered');
  if (reason.startsWith('Secrets found before landing:') && t.secrets?.found?.length)
    return press(t.feature_work ? 'Scan again' : 'Ask for changes', t.feature_work ? 'the branch needs another scan after you remove the flagged values' : 'the scan found a flagged value');
  if (t.proposal_id && reason.includes('changed since this proposal')) {
    const advice = press('Apply the proposals that still fit and refresh the others', 'the proposed changes are out of date');
    return reason.includes('set aside your changes') ? advice.replace('Press', 'Set aside your changes in the task copy, then press') : advice;
  }
  const unavailable = reason.indexOf(checkUnavailable);
  if (t.merge_review?.checks?.failed?.length && unavailable >= 0) return unavailableAdvice(reason.slice(unavailable), 'Try again');
  if (t.merge_review && reason.includes('Press Try again to regenerate the lockfile')) return press('Try again', 'the lockfile needs to be regenerated on the latest base');
  if (t.merge_review && reason.includes('Press Try again for a new proposal')) return press('Try again', 'the proposed resolution changed after your review');
  const interrupted = hiccup(reason) || reason.startsWith('The Mac stayed busy for ');
  if (t.merge_review?.approved && !interrupted && reason.includes(' Try again continues from the prepared resolution')) return recordedStep(reason, 'Try again');
  if (t.merge_review?.approved && !interrupted) return press("I'll resolve it myself", 'the approved merge still needs a resolution');
  if (t.merge_review && !interrupted) {
    const checks = t.merge_review.checks;
    if (checks?.passed && !checks.failed?.length) return press(t.check_merge ? 'Accept' : 'Accept and land', checks.passed.length
      ? 'the merge passed its checks and is ready for your review before landing' : 'the merge is prepared and ready for review');
    return press('Ask for changes', 'the merge needs your instructions');
  }
  if (reason.startsWith("Couldn't merge:") && reason.includes('. Press Cancel task,'))
    return press('Cancel and clean up', 'the change needs to be filed again on the latest base');
  if (reason.endsWith(' Try again starts the merge again.')) return press('Try again', 'Foreman undid the unfinished merge');
  if (reason.startsWith(testsBudgetStop)) {
    const tests = t.gates?.find(g => g.key === 'tests');
    return press('Give tests 45 more minutes', tests?.tests_result?.busy || tests?.load_related ? 'the tests ran out of time while the Mac was busy' : 'the tests ran out of time');
  }
  if (reason.startsWith('Wrong project') && t.mismatch && !t.mismatch.handoff) return t.mismatch.data_file
    ? `Edit ${t.mismatch.data_file} on your Mac. No task can change it.` : press('Hand off to ' + t.mismatch.project, 'the work belongs in that project');
  const retry = t.landing && reason.startsWith('The push was rejected:') ? 'Push again' : 'Try again';
  if (fixed) return `Press ${reason.startsWith(checkSetupStop) ? 'Run checks again' : retry}. ${fixed}`;
  const build = reason.match(/^Foreman's check failed at Build: ([\s\S]+?) (?:Use the repair shown on this task or press|Press Restart the simulator service, then) Run check again\./)?.[1];
  if (reason.includes('Use Accept CocoaPods lockfile'))
    return press('Accept CocoaPods lockfile' + (build ? ', then Run check again' : ''), "this task's Podfile.lock does not match its dependencies");
  if (build && reason.includes('Press Restart the simulator service'))
    return press('Restart the simulator service, then Run check again', 'the build cannot reach the simulator service on this Mac');
  if (build) return `${build.slice(0, 240).replace(/(?<![.!?])$/, '.')} Use the repair shown on this task or press Run check again.`;
  if (reason.startsWith(packageFactStop)) return packageFactStop + ' Press Try again with a note and put the answer in the note.';
  if (reason.includes('choose Finish feature again')) return 'Press Cancel and clean up, then choose Finish feature again because the feature branch moved.';
  if (reason.startsWith(checkSetupStop)) return press('Run checks again', 'the same check failed before this change, so fix the base first');
  if (reason.includes('Some failures here also fail without this change or passed when re-run')) return press(retry, 'some failures also occurred before this change or passed on a second run');
  if (reason.startsWith('The Mac stayed busy for ')) return 'When the Mac is quieter, press Try again because the tests could not start.';
  if (t.resolve_files?.length || reason.includes('stage them with git add and press Try again')) return press('Try again', 'the merge can continue once you stage the resolved files');
  if (reason.startsWith('The model was still at capacity after retries')) return 'Press Try again later because both providers were unavailable.';
  switch (hiccup(reason)) {
    case 'time-budget': return press('Give it more time', 'the agent reached its time limit');
    case 'token-budget': return press('Give it more time', 'the agent reached its token limit');
    case 'busy': return 'When the Mac is quieter, press Try again because it was too busy to run the check.';
    case 'restart': return press(retry, 'Foreman restarted before the task finished');
    case 'agent-capacity': return 'Press Try again later because the model was still busy after the automatic retries.';
    case 'agent-network':
    case 'network': return `Check the connection, then press ${retry} because the network stopped responding.`;
    case 'base-moved':
    case 'push-moved': return press(retry, 'the base branch changed during the run');
    case 'landing-check-fix': return press(t.feature_work?.action === 'finish' && !reason.includes('Choose Try again') ? 'Run checks again' : 'Try again', 'the checks on the merged work still need a fix');
  }
  const environment = t.worker?.environment;
  if (environment?.port) return unavailableAdvice(reason, retry, environment.port);
  if (environment?.folder) return `Restore the missing task folder, then press ${retry} so Foreman can reopen the copy.`;
  if (environment?.browser) return `Install the missing Playwright browser, then press ${retry} so the browser checks can run.`;
  if (unavailable === 0 || environment) return unavailableAdvice(reason, retry);
  const step = recordedStep(reason, retry);
  if (step) return step;
  switch (stuckReason(reason).key) {
    case 'no-change':
    case 'fix-no-change': return press('Try again with a note', 'the agent made no changes and needs more specific instructions');
    case 'merge':
    case 'merge-sensitive': return press('Try again with a note', 'the conflicting changes need instructions');
    case 'fix-rounds':
    case 'layout': return press('Try again with a note', 'the failed check still needs a correction');
    case 'push': return press(retry, 'the previous push was rejected');
  }
}
