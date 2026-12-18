import { packageFactStop } from '../core/stuck-reasons.ts';

export class MissingPackageFact extends Error {}

export function packageFactReason(fact: string) {
  return `${packageFactStop} ${/[.!?]$/.test(fact.trim()) ? fact.trim() : fact.trim() + '.'} Add the answer in a note and choose Try again.`
}

export function packagePlanningNote(fact: string) {
  return `The coding agent could not verify a package fact. Find this from published metadata: ${JSON.stringify(fact)}
For npm, request the exact records and any needed tarball file in "npm". If the fact is already established by the owner notes or readable evidence, put the answer and its source in "package_fact" in your plan. ` +
    `If the evidence calls for a decision or a research report, use the corresponding plan outcome. If you still cannot establish it, return {"questions":["a plain-language question naming the exact missing package fact"]}. Do not guess.`;
}

export function checkPackagePlan(value: any, fact: string) {
  if (value?.wrong_project !== undefined) return;
  const question = value?.questions?.[0];
  if (value?.questions !== undefined || !(value?.npm || typeof value?.package_fact === 'string' && value.package_fact.trim())) {
    throw new MissingPackageFact(typeof question === 'string' && question.trim() ? question : fact);
  }
}
