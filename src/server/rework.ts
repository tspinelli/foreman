import type { ForemanStore } from '../core/store.ts';
import { stuckReason } from '../core/stuck-reasons.ts';
import type { RunReceipt, Task, TaskEvent } from '../core/types.ts';

type History = { task: Task; events: TaskEvent[]; runs?: RunReceipt[] };
type Reason = { key: string; label: string; count: number; previous: number | null; example: string };
type Evidence = { id: string; count: number; total: number };
export function reworkReport(history: History[], since: number, until: number, days: number, gates: Map<string, number>, evidence?: Map<string, Evidence[]>) {
  const prior = new Date(since);
  prior.setDate(prior.getDate() - days);
  const reasons = new Map<string, Reason>(), hours: number[] = [];
  const worst: { id: string; title: string; project: string; stuck: number; top_reason: string }[] = [];
  const weakening = { hits: 0, tasks: 0, in_fix_rounds: 0, manual: 0 };
  const overlap = { held_tasks: 0, held_minutes: 0, parallel_tasks: 0, parallel_conflicts: 0, parallel_resolved: 0, other_conflicts: 0 };
  let tasks = 0, retries = 0, empty_retries = 0, process_decisions = 0, stuck_events = 0, operator_repairs = 0, operator_recovered = 0;
  const reviews_by_independence = { 'other-provider': 0, 'other-model': 0, 'fresh-session': 0 };
  for (const { task, events, runs } of history) {
    for (const run of runs ?? []) {
      const time = Date.parse(run.started);
      const step = run.step === 'chat' ? run.chat_step : run.step;
      if (run.exit === 0 && run.independence && (step === 'review' || step === 'security') && time >= since && time <= until) reviews_by_independence[run.independence]++;
    }
    let holdStart: number | undefined, held = false, parallel = false, countedParallel = false;
    function finishHold(end: number) {
      if (holdStart === undefined) return;
      if (end >= since) {
        held = true;
        overlap.held_minutes += (end - Math.max(since, holdStart)) / 60000;
      }
      holdStart = undefined;
    }
    let flagged = false;
    const counts = new Map<string, number>();
    let awaitingRecovery = false, recovered = false, active = false, stuck = 0, first = Infinity, done = -Infinity;
    for (const e of events) {
      const time = Date.parse(e.t);
      if (time > until) continue;
      const current = time >= since;
      if (e.type === 'overlap-wait') holdStart ??= time;
      else if (e.type === 'overlap-clear' || e.type === 'backlogged' || e.data.to && e.data.to !== e.data.from || e.type === 'edited' && e.text.includes('Start anyway')) finishHold(time);
      if (e.type === 'overlap-parallel') {
        parallel = true;
        if (current && !countedParallel) overlap.parallel_tasks++;
        countedParallel ||= current;
      }
      if (current) {
        // Owner-approved sensitive resolutions already counted at the merge-sensitive stop.
        const resolved = e.type === 'landing-resolved' && !e.text.startsWith('Staged the approved resolution');
        if (resolved || e.type === 'stuck' && ['merge', 'merge-sensitive'].includes(stuckReason(e.text).key)) {
          if (parallel) {
            overlap.parallel_conflicts++;
            if (resolved) overlap.parallel_resolved++;
          } else overlap.other_conflicts++;
        }
        active = true;
        if (e.type === 'test-weakening' && Array.isArray(e.data.keys) && e.data.keys.length) {
          weakening.hits += e.data.keys.length;
          if (!flagged) weakening.tasks++;
          flagged = true;
          if (e.data.round) weakening.in_fix_rounds += e.data.keys.length;
          if (e.data.source === 'manual') weakening.manual += e.data.keys.length;
        }
        if (e.type === 'operator-repair' && e.data.auto === true) {
          operator_repairs++;
          awaitingRecovery = true;
        } else if (e.type === 'stuck' || e.type === 'operator-stopped') awaitingRecovery = false;
        else if (awaitingRecovery && ['ready', 'landing', 'done'].includes(String(e.data.to))) recovered = true;
        if (e.type === 'process-decision') process_decisions++;
        if (e.type === 'rechecking' && e.data.retry === true) empty_retries++;
        if (e.type === 'retried') retries++;
        if (e.type === 'done' || e.data.to === 'done') done = Math.max(done, time);
      }
      const loadRelated = e.type === 'load-related-check' && Boolean(e.data.load_related);
      if (e.type !== 'stuck' && !loadRelated) continue;
      if (!loadRelated) first = Math.min(first, time);
      if (!current && time < +prior) continue;
      const { key, label } = loadRelated ? { key: 'load-related', label: 'Check failed under machine pressure' } : stuckReason(e.text);
      const row = reasons.get(key) ?? { key, label, count: 0, previous: days ? 0 : null, example: e.text };
      reasons.set(key, row);
      if (current) {
        if (!row.count) row.example = e.text;
        row.count++;
        if (loadRelated) {
          if (evidence) {
            const rows = evidence.get(key) ?? [];
            const found = rows.find(row => row.id === task.id);
            if (found) { found.count++; found.total++; } else rows.push({ id: task.id, count: 1, total: 1 });
            evidence.set(key, rows);
          }
          continue;
        }
        stuck++; stuck_events++;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      } else row.previous = (row.previous ?? 0) + 1;
    }
    finishHold(until);
    if (held) overlap.held_tasks++;
    if (recovered) operator_recovered++;
    if (active) tasks++;
    if (done >= first) hours.push((done - first) / 3600000);
    if (!stuck) continue;
    const [top] = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0];
    worst.push({ id: task.id, title: task.title, project: task.project, stuck, top_reason: reasons.get(top)!.label });
    if (evidence) for (const [key, count] of counts) {
      const rows = evidence.get(key) ?? [];
      rows.push({ id: task.id, count, total: key === top ? stuck : count });
      evidence.set(key, rows);
    }
  }
  hours.sort((a, b) => a - b);
  const mid = Math.floor(hours.length / 2);
  overlap.held_minutes = Math.round(overlap.held_minutes);
  return { overlap, reviews_by_independence, test_weakening: weakening, tasks, empty_retries, process_decisions, operator_repairs, operator_recovered, stuck_tasks: worst.length, stuck_events, retries, reasons: [...reasons.values()].sort((a,b) => b.count - a.count || a.label.localeCompare(b.label)),
    median_hours_to_done: hours.length ? (hours[mid] + hours[Math.floor((hours.length - 1) / 2)]) / 2 : null,
    fix_rounds_by_gate: Object.fromEntries(gates), worst: worst.sort((a,b) => b.stuck - a.stuck || a.id.localeCompare(b.id)).slice(0, 5) };
}

const hints: Record<string, string> = {
  prepare: 'Identify the first failing preparation step.', 'no-change': 'Check how the expected change is communicated to the agent.',
  push: 'Check why the remote rejected the push.', merge: 'Check whether conflicts can be resolved before the task stops.',
  'merge-sensitive': 'Foreman holds tasks that change the same files and asks an agent to propose a resolution for sensitive-file conflicts. Check whether these stops occurred before that workflow was added, or why a proposal was unavailable. Keep files marked sensitive unless the owner decides otherwise.',
  'landing-git': 'Check the remote address and SSH settings reported in the linked tasks.',
  'fix-no-change': 'Check why the agent could not make the change, using its explanation.',
  'fix-rounds': 'Identify the recurring failure the fix rounds missed.', 'after-merge': 'Check how newer work invalidated earlier checks.',
  budget: 'Identify the step exhausting its budget.', waiting: 'Check how cancelled dependencies are handled.',
  proposals: 'Check whether the approved change still matches its target.',
};

export async function proposeStuckFixes(store: ForemanStore, self: string, now = new Date()) {
  const start = new Date(now); start.setHours(0, 0, 0, 0); start.setDate(start.getDate() - 6);
  const tasks = await store.listTasks();
  const history = await Promise.all(tasks.map(async task => ({ task, events: await store.readEvents(task.id) })));
  const evidence = new Map<string, Evidence[]>();
  const report = reworkReport(history, +start, +now, 7, new Map(), evidence);
  const coveredTitles = new Set(tasks.filter(t => t.project === self &&
    (!['done', 'cancelled'].includes(t.state) || Date.parse(t.created) >= +start)).map(t => t.title.toLowerCase()));
  for (const reason of report.reasons) {
    const rows = evidence.get(reason.key) ?? [];
    if (reason.count < 3 && !rows.some(row => row.total >= 3)) continue;
    const title = 'Systemic fix: ' + reason.label;
    if (coveredTitles.has(title.toLowerCase())) continue;
    const links = rows.sort((a,b) => b.total - a.total).slice(0, 10).map(r => `- [${r.id}](/t/${r.id}): ${r.count} for this reason${r.total > r.count ? ` (${r.total} stuck events overall)` : ''}`);
    const request = `Cause\n${reason.label}. Recorded example: ${reason.example}\n\nEvidence\n${reason.count} events in the last seven local days, compared with ${reason.previous} in the preceding seven.\n${links.join('\n')}\n\nSmallest fix\n${hints[reason.key] ?? 'Trace the repeated failure in the linked tasks.'} Confirm the cause and propose the smallest systemic fix.`;
    await store.createTask(self, { title, request, backlog: true });
    coveredTitles.add(title.toLowerCase());
  }
}
