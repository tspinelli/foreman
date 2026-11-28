import { isCodeTask, parseDecision } from '../core/decision.ts';
import type { ForemanStore, Task } from '../core/index.ts';

const reply = 'Build the plan as approved';
const eventType = 'approved-decision-answered';

async function approvalEvents(store: ForemanStore, task: Task) {
  const events = await store.readEvents(task.id);
  const approval = events.findLastIndex(event => event.type === 'approved' || event.type === 'plan-ready');
  if (events[approval]?.type === 'approved') return events.slice(approval + 1);
}

export async function approvedDecisionReply(store: ForemanStore, task: Task) {
  const latest = (await approvalEvents(store, task))?.findLast(event => event.type === eventType || event.type === 'decided');
  return latest?.type === eventType ? reply : '';
}

export async function answerApprovedDecision(store: ForemanStore, task: Task, value: unknown) {
  if (!isCodeTask(task) || task.state !== 'running' || !value || typeof value !== 'object' || !('findings' in value)) return false;
  const findings = value.findings;
  const section = /^#{1,6}[ \t]+Before you approve[ \t]*\r?\n([\s\S]*)/im.exec(task.plan);
  if (!section || !Array.isArray(findings) || !findings.length) return false;
  const approved = new Set([...section[1].split(/^#{1,6}[ \t]/m, 1)[0].matchAll(/^[ \t]*[-*+][ \t]+(.+)$/gm)].map(([, line]) =>
    line.split(' — Suggested fix:', 1)[0].trim()));
  if (!findings.every(finding => typeof finding === 'string' && approved.has(finding.trim()))) return false;

  const events = await approvalEvents(store, task);
  if (!events || events.some(event => event.type === eventType)) return false;
  parseDecision(value);
  await store.appendEvent(task.id, { t: new Date().toISOString(), type: eventType, text: reply, data: {} });
  return true;
}
