import { packageFactStop } from '../core/stuck-reasons.ts';
import { planQuestions } from './plan-answer.ts';

export class MissingPackageFact extends Error {}

export function packageFactReason(fact: string) {
  return `${packageFactStop} ${/[.!?]$/.test(fact.trim()) ? fact.trim() : fact.trim() + '.'} Add the answer in a note and choose Try again.`
}

export function packagePlanningNote(fact: string) {
  return `The coding agent could not verify a package fact. Find this from published metadata: ${JSON.stringify(fact)}
For npm, request the exact records and any needed tarball file in "npm". If the fact is already established by the owner notes or readable evidence, put the answer and its source in "package_fact" in your plan. ` +
    `If the evidence calls for a decision or a research report, use the corresponding plan outcome. If you still cannot establish it, use the planner's structured questions format for one short question about what the owner wants or saw on screen. Do not guess.`;
}

export function checkPackagePlan(value: any, fact: string) {
  if (value?.wrong_project !== undefined) return;
  if (value?.questions !== undefined || !(value?.npm || typeof value?.package_fact === 'string' && value.package_fact.trim())) {
    let message = fact;
    if (Array.isArray(value?.questions) && value.questions.length) {
      // The stop card previews the first line. Keep the numbered actions and question together.
      try { message = planQuestions([value.questions[0]]).questions[0].replaceAll('\n', ' '); }
      catch { /* Keep the missing fact when the planner supplied no usable question. */ }
    }
    throw new MissingPackageFact(message);
  }
}
