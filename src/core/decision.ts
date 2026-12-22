import type { Task } from './types.ts';

type Decision = NonNullable<Task['decision']>;
export const isCodeTask = (task: Task) => !task.kind && (task.outcome ?? 'code') === 'code';
const nonempty = (value: unknown): value is string => typeof value === 'string' && !!value.trim();

export function parseDecision(value: any): Decision {
  if (!nonempty(value?.report) || (value.headline !== undefined && !nonempty(value.headline)) ||
      !Array.isArray(value.choices) || value.choices.length < 2 || value.choices.length > 6 ||
      !value.choices.every((choice: any) => nonempty(choice?.label) && nonempty(choice.effect))) {
    throw new Error('A decision needs a report and two to six choices with labels and effects.');
  }
  const multi = value.multi === true && !value.choices.some((choice: Decision['choices'][number]) => choice.action === 'none');
  return { report: value.report.trim(), ...(multi ? { multi: true } : {}), ...(value.headline ? { headline: value.headline.trim() } : {}),
    choices: value.choices.map(({ label, effect, action }: Decision['choices'][number]) => ({
      label: label.trim(), effect: effect.trim(), ...(typeof action === 'string' ? { action } : {}),
    })) };
}

export function wellFormedDecision(value: unknown): boolean {
  try { parseDecision(value); return true; } catch { return false; }
}

export const FOREMAN_ACTIONS = ['code', 'report', 'none'];
export function usableChoices(decision: Decision) {
  const choices = decision.choices.filter(choice => choice.action && FOREMAN_ACTIONS.includes(choice.action));
  if (choices.length >= 2) return { kind: 'decide' as const, decision: { ...decision, choices } };
  if (choices.length === 1) return { kind: 'one' as const, choice: choices[0] };
  return { kind: 'none' as const };
}

export function sandboxReport(text: unknown): string | undefined {
  if (!nonempty(text)) return;
  const limit = /\b(?:sandbox(?:ed)?|permission profile)\b|\.git\/objects/gi;
  const failure = /\b(?:cannot|can['’]t|could not|couldn['’]t|unable|blocked|denied|not permitted|unavailable|disabled|does not allow|won['’]t start|will not start|forbids?|prevents?|restricts?)\b/i;
  return text.split(/(?<=[.!?])\s+|\n+/).map(line => line.trim()).find(line =>
    /\b(?:EPERM|EACCES|operation not permitted|no (?:network|git history) access)\b/i.test(line) ||
    [...line.matchAll(limit)].some(match =>
      failure.test(line.slice(Math.max(0, match.index - 80), match.index + match[0].length + 80))));
}

export function alreadyDoneDecision(decision: Decision) {
  const actions = decision.choices.map(choice => choice.action);
  const keepsCurrentWork = actions.includes('none');
  if (keepsCurrentWork && /\b(?:blocked|ambiguous|not yet (?:implemented|done|finished|complete)|(?:work|implementation) (?:is missing|remains)|(?:need|needs|requires) (?:your|the owner['’]s) (?:answer|decision|approval))\b/i.test(decision.report)) return false;
  const finished = /(?<!not )(?<!n['’]t )\balready (?:present|in place|implemented|done|finished|completed?|committed|on (?:the |this )?(?:task )?branch|in (?:the |this )?task copy)\b|\bno (?:further|more) (?:edits?|changes?) (?:(?:are|were) )?(?:needed|required)\b|\bnothing (?:is |was )?(?:left|more) to (?:change|do)\b/i;
  const firstSentence = decision.report.split(/(?<=[.!?])\s+|\n\s*\n/, 1)[0].replace(/\s+/g, ' ');
  if ([decision.headline, firstSentence].some(text => text && !text.includes('?') &&
      (finished.test(text) || (keepsCurrentWork && /(?<!not )(?<!n['’]t )\balready contains? (?:the )?(?:requested|approved)\b/i.test(text))))) return true;
  // However it is worded: when no choice would change the code and one keeps things as they are, there is nothing to decide.
  return keepsCurrentWork && actions.every(action => action === 'none' || action === 'report');
}

export function optionalDecisionTasks(decision: Decision, existing: NonNullable<Task['options']> = []) {
  return [...existing, ...decision.choices
    .filter(choice => (choice.action === 'code' || choice.action === 'report') && !existing.some(option => option.title === choice.label))
    .map(choice => ({ title: choice.label, request: choice.label + ' — ' + choice.effect, size: 'small' as const }))];
}

export function processOnlyDecision(decision: Decision) {
  const check = /^(?:run|rerun|re-run|validate|verify)\s+(?:(?:the|configured|foreman(?:['’]s)?|project|automated|all)\s+)*(?:checks|gates)(?: (?:against|on|for) .+)?[.!]?$/i;
  const skip = /^(?:accept(?: anyway)?|close(?: the task)?|finish|stop here|mark (?:it |the task )?done)(?: without (?:running )?(?:the )?checks)?[.!]?$/i;
  const completed = /^(?:close using (?:the )?existing .+ validation|accept (?:the )?(?:work|update|changes?) already on (?:the |this )?branch and close the task)\b/i;
  const checks = ({ label, effect }: Decision['choices'][number]) => check.test(label) || check.test(effect);
  return decision.choices.some(checks) && decision.choices.every(choice =>
    checks(choice) || [choice.label, choice.effect].some(text => skip.test(text) || completed.test(text)));
}

export function choicesFromNote(report?: string): Decision | undefined {
  if (!nonempty(report)) return;
  const choices = [];
  const inline = /(?:owner )?choices:\s*\(1\)\s*(.+)/i.exec(report);
  if (inline) {
    for (const option of inline[1].split(/\s+\(\d+\)\s+/)) {
      const [sentence, ...rest] = option.split(/(?<=[.!?])\s+/);
      choices.push({ label: sentence, effect: rest.join(' ') || sentence });
    }
  } else {
    const lines = report.replace(/\*\*/g, '').split('\n');
    const marker = lines.findIndex(line => /^\s*(?:#{1,6}\s+)?(?:owner\s+)?(?:choices|options):?\s*$/i.test(line));
    const start = marker >= 0 ? marker : lines.findIndex(line => /^\s*(?:#{1,6}\s+)?recommendation:/i.test(line));
    if (start < 0) return;
    for (const line of lines.slice(start + 1)) {
      if (!line.trim()) continue;
      const option = /^\s*(?:[-*]|\d+[.)])\s+(.+?)(?:\s+[—–-]\s+|:\s+)(.+)$/.exec(line);
      if (!option) break;
      choices.push({ label: option[1].trim(), effect: option[2].trim() });
    }
  }
  if (choices.length < 2 || choices.length > 6 || choices.some(choice => !nonempty(choice.label) || !nonempty(choice.effect))) return;
  const headline = /^(?:Recommendation|Conclusion):\s*(.+)$/im.exec(report)?.[1].split(/(?<=[.!?])\s+/)[0];
  return parseDecision({ report, choices, headline });
}
