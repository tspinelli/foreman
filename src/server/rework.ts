import { postNotice } from '../core/task-notices.ts';
import { reviewRounds, stalled } from '../core/review-rounds.ts';
import type { ForemanStore } from '../core/store.ts';
import { makeAsk } from '../core/owner-asks.ts';
import { requestedStuckReason, stuckReason, stuckSuggestion } from '../core/stuck-reasons.ts';
import { hiccups, operatorHiccup, retryKind, stopHiccup } from '../core/task-stop.ts';
import type { RunReceipt, Task, TaskEvent } from '../core/types.ts';

export function reopenedRequest(task: Task, note: string) {
  return `${note}\n\nThis came back after ${task.id} ("${task.title}") was done${task.landed_commit ? `, landed in ${task.landed_commit}` : ''}.\n\n${task.request}`;
}

type History = { task: Task; events: TaskEvent[]; runs?: RunReceipt[] };
type Reason = { key: string; label: string; count: number; previous: number | null; example: string };
type Evidence = { id: string; count: number; total: number };
function median(values: number[]) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  return (values[Math.floor(values.length / 2)] + values[Math.floor((values.length - 1) / 2)]) / 2;
}

const filler = new Set('this that with when what should still again does from have into fix fixed change task work works'.split(' '));
const symptomWords = (text: string) => (text.toLowerCase().match(/\p{L}{4,}/gu) ?? []).filter(word => !filler.has(word));
function sameSymptom(note: unknown, words: Set<string>) {
  if (typeof note !== 'string' || !note.trim() || /unclear|misunderstood|not what i (meant|asked)|i meant|clarif|wrong (task|thing)/i.test(note)) return false;
  return new Set(symptomWords(note).filter(word => words.has(word))).size >= 2;
}

// Compare tasks by their lane at first Ready. A later request for changes can move a quick task to full.
function quickOutcomes(history: History[], since: number, until: number, strict = false) {
  const durations: number[] = [], queues: number[] = [];
  const sizes = { affected: [] as NonNullable<Task['change_size']>[], held: [] as NonNullable<Task['change_size']>[] };
  const fixes = new Map<string, { created: number; note: string }[]>();
  for (const { task } of history) {
    const created = Date.parse(task.created);
    if (task.title.startsWith('Fix again: ') && created <= until) {
      const [note, reference] = strict ? task.request.split('\n\nThis came back after ', 2) : [''];
      const key = strict ? reference?.split(/\s/, 1)[0] : task.project + '/' + task.title.slice('Fix again: '.length);
      if (!key) continue;
      const rows = fixes.get(key) ?? [];
      rows.push({ created, note });
      fixes.set(key, rows);
    }
  }
  let newestReopen = 0;
  let tasks = 0, left = 0, reopened = 0, undone = 0, affected = 0, others = 0, otherAffected = 0;
  for (const { task, events } of history) {
    if (task.kind || task.reverts || task.proposal_id) continue;
    const exit = events.find(e => e.type === 'lane-changed');
    const exited = exit ? Date.parse(exit.t) : Infinity;
    if (exit && exited >= since && exited <= until) left++;
    const ready = events.find(e => e.data.to === 'ready' || e.type === 'ready');
    if (!ready) continue;
    const at = Date.parse(ready.t);
    if (at < since || at > until) continue;
    const words = new Set(strict ? symptomWords(`${task.title} ${task.request}`) : []);
    let lastReopen = -Infinity;
    for (const e of events) {
      if (e.type === 'queued' && e.data.from === 'ready' && Date.parse(e.t) <= until
          && (!strict || sameSymptom(e.data.note ?? (e.text === 'Queued the task with your requested changes.' ? '' : e.text), words))) {
        lastReopen = Math.max(lastReopen, Date.parse(e.t));
      }
    }
    for (const fix of fixes.get(strict ? task.id : task.project + '/' + task.title) ?? []) {
      if (fix.created > at && (!strict || sameSymptom(fix.note, words))) lastReopen = Math.max(lastReopen, fix.created);
    }
    const again = lastReopen > -Infinity;
    const undo = events.find(e => e.type === 'undone');
    const reverted = Boolean(task.undone && (!undo || Date.parse(undo.t) <= until));
    const needsRework = again || (!strict && reverted);
    if (task.lane !== 'fast' && !(exit && exited > at)) {
      others++;
      if (needsRework) otherAffected++;
      continue;
    }
    tasks++;
    if (again) { reopened++; newestReopen = Math.max(newestReopen, lastReopen); }
    if (reverted) undone++;
    if (needsRework) affected++;
    if (strict && task.change_size && (again || !reverted)) sizes[again ? 'affected' : 'held'].push(task.change_size);
    const start = Date.parse(task.started_at ?? events.find(e => e.data.to === 'running' || e.type === 'run-started')?.t ?? '');
    const created = Date.parse(task.created);
    if (start <= at) durations.push((at - start) / 60000);
    if (created <= start && start <= at) queues.push((start - created) / 60000);
  }
  return { tasks, left, reopened, undone, affected, sizes, newestReopen, other_reopen_rate: others ? otherAffected / others : null,
    median_start_to_ready_minutes: median(durations), median_queue_minutes: median(queues) };
}

export function reworkReport(history: History[], since: number, until: number, days: number, gates: Map<string, number>, evidence?: Map<string, Evidence[]>, newest?: Map<string, number>) {
  const prior = new Date(since);
  prior.setDate(prior.getDate() - days);
  const reasons = new Map<string, Reason>(), hours: number[] = [];
  const worst: { id: string; title: string; project: string; stuck: number; top_reason: string }[] = [];
  const review_counts = { rounds: 0, new: 0, repeated: 0, stalled: [] as string[] };
  const weakening = { hits: 0, tasks: 0, in_fix_rounds: 0, manual: 0 };
  const overlap = { held_tasks: 0, held_minutes: 0, parallel_tasks: 0, parallel_conflicts: 0, parallel_resolved: 0, other_conflicts: 0 };
  const hiccupWeeks = new Map<string, { week: string; handled: Record<string, number>; handed: Record<string, number> }>();
  function countStop(time: number, label: string, handled: boolean) {
    const monday = new Date(time);
    monday.setDate(monday.getDate() - (monday.getDay() + 6) % 7);
    const week = `${monday.getFullYear()}-${String(monday.getMonth() + 1).padStart(2, '0')}-${String(monday.getDate()).padStart(2, '0')}`;
    const row = hiccupWeeks.get(week) ?? { week, handled: {}, handed: {} };
    const counts = handled ? row.handled : row.handed;
    counts[label] = (counts[label] ?? 0) + 1;
    hiccupWeeks.set(week, row);
  }
  let tasks = 0, retries = 0, empty_retries = 0, process_decisions = 0, stuck_events = 0, operator_repairs = 0, operator_recovered = 0;
  const reviews_by_independence = { 'other-provider': 0, 'other-model': 0, 'fresh-session': 0 };
  for (const { task, events, runs } of history) {
    for (const run of runs ?? []) {
      const time = Date.parse(run.started);
      const step = run.step === 'chat' ? run.chat_step : run.step;
      if (run.exit === 0 && run.independence && (step === 'review' || step === 'security') && time >= since && time <= until) reviews_by_independence[run.independence]++;
    }
    for (const gate of ['review', 'security']) {
      const rounds = reviewRounds(events, gate);
      for (const [i,r] of rounds.entries()) {
        const at = Date.parse(r.at);
        if (at < since || at > until) continue;
        review_counts.rounds++; review_counts.new += r.new; review_counts.repeated += r.repeated;
        if (stalled(rounds.slice(Math.max(0,i-1),i+1)) && !review_counts.stalled.includes(task.id)) review_counts.stalled.push(task.id);
      }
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
    let pendingStop: { time: number; kind: string; label: string; handled: boolean } | undefined;
    function finishStop() {
      if (pendingStop) countStop(pendingStop.time, pendingStop.label, pendingStop.handled);
    }
    for (const e of events) {
      const time = Date.parse(e.t);
      if (time > until) continue;
      const current = time >= since;
      if (e.type === 'stuck') {
        finishStop();
        const row = current && (stopHiccup(e.text) ?? operatorHiccup(e.text));
        pendingStop = row ? { time, kind: row.kind, label: row.label, handled: false } : undefined;
      } else if (pendingStop && e.type === 'operator-repair' && e.data.auto === true && (e.data.hiccup ?? pendingStop.kind) === pendingStop.kind) {
        pendingStop.handled = true;
      } else if (pendingStop && e.type === 'operator-stopped') {
        pendingStop.handled = false;
      }
      if (current && ['hiccup-retried', 'landing-retry', 'base-check-wait'].includes(e.type) && e.data.auto === true && e.data.hiccup) {
        const kind = retryKind(e);
        const row = hiccups.find(row => row.kind === kind);
        if (row) countStop(time, row.label, true);
      }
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
      const retry = e.data.load_related;
      const loadRelated = e.type === 'load-related-check' && retry !== null && typeof retry === 'object'
        && 'retried' in retry && retry.retried === true && 'passed' in retry && retry.passed === true;
      if (e.type !== 'stuck' && !loadRelated) continue;
      if (!loadRelated) first = Math.min(first, time);
      if (!current && time < +prior) continue;
      const { key, label } = loadRelated ? { key: 'load-related', label: 'Check recovered on retry after machine pressure' } : stuckReason(e.text);
      const row = reasons.get(key) ?? { key, label, count: 0, previous: days ? 0 : null, example: e.text };
      reasons.set(key, row);
      if (current) {
        newest?.set(key, Math.max(newest.get(key) ?? 0, time));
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
    finishStop();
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
  const { affected, sizes, newestReopen, ...fast_lane } = quickOutcomes(history, since, until);
  return { review_counts, fast_lane, overlap, reviews_by_independence, test_weakening: weakening, tasks, empty_retries, process_decisions, operator_repairs, operator_recovered, stuck_tasks: worst.length, stuck_events, retries, reasons: [...reasons.values()].sort((a,b) => b.count - a.count || a.label.localeCompare(b.label)),
    hiccup_weeks: [...hiccupWeeks.values()].sort((a, b) => b.week.localeCompare(a.week)),
    median_hours_to_done: hours.length ? (hours[mid] + hours[Math.floor((hours.length - 1) / 2)]) / 2 : null,
    fix_rounds_by_gate: Object.fromEntries(gates), worst: worst.sort((a,b) => b.stuck - a.stuck || a.id.localeCompare(b.id)).slice(0, 5) };
}

const hints: Record<string, string> = {
  prepare: 'Identify the first failing preparation step.', 'no-change': 'Check how the expected change is communicated to the agent.',
  push: 'Check why the remote rejected the push.', merge: 'Check whether conflicts can be resolved before the task stops.',
  'merge-sensitive': 'Check why Foreman could not prepare a resolution for Merge review. Keep files marked sensitive unless the owner decides otherwise.',
  'landing-git': 'Check the remote address and SSH settings reported in the linked tasks.',
  'fix-no-change': 'Check why the agent could not make the change, using its explanation.',
  'fix-rounds': 'Identify the recurring failure the fix rounds missed.', 'after-merge': 'Check how newer work invalidated earlier checks.',
  budget: 'Identify the step exhausting its budget.', waiting: 'Check how cancelled dependencies are handled.',
  proposals: 'Check whether the approved change still matches its target.',
};

export async function proposeStuckFixes(store: ForemanStore, self: string, now = new Date()) {
  const start = new Date(now); start.setHours(0, 0, 0, 0); start.setDate(start.getDate() - 6);
  const tasks = await store.listTasks();
  const fixes = new Map<string, number>();
  const covered = new Set<string>();
  for (const task of tasks) {
    if (task.project !== self) continue;
    const key = task.fixes_stuck_reason ?? requestedStuckReason(task.request) ??
      (/^Systemic fix: /i.test(task.title) ? task.title.toLowerCase() : undefined);
    if (!key) continue;
    if (task.state !== 'done') {
      if (task.state !== 'cancelled' || Date.parse(task.created) >= +start) covered.add(key);
      continue;
    }
    if (!task.landed_commit || task.undone) continue;
    const events = await store.readEvents(task.id);
    const done = events.findLast(e => e.type === 'done' || e.data.to === 'done');
    fixes.set(key, Math.max(fixes.get(key) ?? 0, Date.parse(done?.t ?? task.updated)));
  }
  // A prepared merge awaiting owner review is expected. Keep it in Insights but
  // leave it out of the evidence used to draft fixes for recurring failures.
  const history = await Promise.all(tasks.map(async task => ({
    task,
    events: (await store.readEvents(task.id)).filter(event => {
      const reason = event.type === 'stuck' ? stuckReason(event.text) :
        event.type === 'load-related-check' ? { key: 'load-related', label: 'Check recovered on retry after machine pressure' } : undefined;
      if (reason && Date.parse(event.t) <= Math.max(fixes.get(reason.key) ?? 0,
        fixes.get('systemic fix: ' + reason.label.toLowerCase()) ?? 0)) return false;
      return !(event.type === 'stuck' && event.text.includes(' Open Merge review below to choose what happens next') &&
        reason?.key === 'merge-sensitive');
    }),
  })));
  const evidence = new Map<string, Evidence[]>();
  const newest = new Map<string, number>();
  const report = reworkReport(history, +start, +now, 7, new Map(), evidence, newest);
  const projects = new Map(tasks.map(task => [task.id, task.project]));
  const titles = new Map(tasks.map(task => [task.id, task.title]));
  for (const reason of report.reasons) {
    const rows = evidence.get(reason.key) ?? [];
    if (reason.count < 5 || reason.count <= (reason.previous ?? 0) || rows.length < 3) continue;
    const title = 'Systemic fix: ' + reason.label;
    if (covered.has(reason.key) || covered.has(title.toLowerCase())) continue;
    const newestEvent = newest.get(reason.key)!;
    const linked = rows.sort((a,b) => b.total - a.total).slice(0, 10);
    const links = linked.map(r => `- [${r.id}](/t/${r.id}) (${projects.get(r.id)}): ${r.count} for this reason${r.total > r.count ? ` (${r.total} stuck events overall)` : ''}`);
    const request = `Stuck reason: ${reason.key}\n\nCause\n${reason.label}. Recorded example: ${reason.example}\n\n`
      + `Evidence\n${reason.count} events in the last seven local days, compared with ${reason.previous} in the preceding seven.\n${links.join('\n')}\n\n`
      + `Smallest fix\n${hints[reason.key] ?? 'Trace the repeated failure in the linked tasks.'} Confirm the cause and propose the smallest systemic fix.`;
    await postNotice(store, self, { title, request, backlog: true }, title, undefined, newestEvent, {
      kind: 'systemic', level: 'suggestion', weeklyCount: reason.count,
      sources: linked.map(({ id }) => ({ id, title: titles.get(id)! })),
      plain: stuckSuggestion(reason.key, reason.label, reason.count),
    });
    covered.add(title.toLowerCase());
  }
}

export async function proposeLaneTightening(store: ForemanStore, self: string, now = new Date()) {
  const tasks = await store.listTasks();
  const start = +now - 7 * 86400000;
  const coveredTitles = new Set(tasks.filter(t => t.project === self &&
    (!['done', 'cancelled'].includes(t.state) || Date.parse(t.created) >= start)).map(t => t.title));
  for (const project of await store.listProjects()) {
    const title = 'Tighten quick-change limits for ' + project.id;
    const members = tasks.filter(t => t.project === project.id);
    if (project.fast_lane?.off || coveredTitles.has(title) || !members.some(t => t.lane === 'fast' || t.lane_exit)) continue;
    const history = await Promise.all(members.map(async task => ({ task, events: await store.readEvents(task.id) })));
    const r = quickOutcomes(history, start, +now, true);
    const { affected, held } = r.sizes;
    const sized = affected.length + held.length;
    if (r.tasks < 10 || sized < 10 || affected.length < 2 || !held.length || r.other_reopen_rate === null || r.affected / r.tasks < r.other_reopen_rate + 0.15) continue;
    const average = (group: typeof affected, key: 'lines' | 'files') => group.reduce((sum, size) => sum + size[key], 0) / group.length;
    const reopenedLines = average(affected, 'lines'), heldLines = average(held, 'lines');
    if (reopenedLines <= heldLines) continue;
    const lines = Math.max(1, Math.floor((project.fast_lane?.lines ?? 40) / 2));
    const files = Math.max(1, (project.fast_lane?.files ?? 3) - 1);
    const otherRate = Math.round(r.other_reopen_rate * 100);
    const request = [
      `Among tasks first ready in the last seven days, ${r.affected} of ${r.tasks} quick changes reopened on the same symptom, compared with ${otherRate}% of full-process tasks.`,
      'The reopen counts exclude unclear requests, unrelated or empty notes, and undos.',
      `Of the ${sized} quick changes with measured sizes, ${affected.length} reopened and averaged ${reopenedLines.toFixed(1)} lines and ${average(affected, 'files').toFixed(1)} files.`,
      `The ${held.length} that held averaged ${heldLines.toFixed(1)} lines and ${average(held, 'files').toFixed(1)} files.`,
      `Review the outcomes for ${project.name} and consider limits of ${lines} changed lines and ${files} files.`,
    ].join(' ');
    const scope = project.id === self ? `In ${project.name}` : `In another project, ${project.name},`;
    await postNotice(store, self, { title, request, backlog: true, lane: 'full' }, title, undefined, r.newestReopen, {
      kind: 'lane', level: 'suggestion', plain: {
        title: `Quick changes in ${project.name} keep reopening`,
        why: `${scope} ${r.affected} of ${r.tasks} quick changes reopened in the last seven days, compared with ${otherRate}% of tasks that used the full process.`,
        action: 'Add to backlog',
      },
    });
  }
}

// Only recommend a specific action when a majority of recent comparable stops
// recovered after that action. Keep a repeated stop as a failed attempt.
export function stopRecommendation(task: Task, history: Pick<History, 'events'>[]) {
  const decision = task.state === 'decision' && task.decision;
  const decisionKey = decision ? makeAsk('decide', task, '', { head: '', base: '', dirty: false }).key : undefined;
  const reason = stuckReason(task.needs_you_reason).key;
  const matches = (event: TaskEvent) => decision
    ? event.data.ask?.key === decisionKey
    : event.type === 'stuck' && stuckReason(event.text).key === reason;
  const attempts = history.flatMap(({ events }) => {
    const stops = [];
    for (const [i, stop] of events.entries()) {
      if (!matches(stop)) continue;
      const next = events.slice(i + 1).find(event => matches(event) || (event.data.from === task.state && event.data.to && event.data.to !== task.state));
      if (!next || matches(next)) continue;
      const outcome = events.slice(events.indexOf(next)).find(event =>
        ['ready', 'done', 'stuck', 'decision', 'cancelled'].includes(String(event.data.to)));
      if (!outcome) continue;
      const action = next.data.action;
      const note = String(next.data.note ?? '').replace(/^For the (?:adversarial|security) review only: /, '').split('\n', 1)[0];
      const choice = decision && action === 'choose'
        ? decision.choices.findIndex(({ label, effect }) => note === label + ' — ' + effect) : -1;
      const key = choice >= 0 ? 'choose-' + choice : !decision && action === 'retry' && !note ? 'retry'
        : !decision && ['more-budget', 'use-resolution'].includes(String(action)) ? String(action) : '';
      stops.push({ at: stop.t, key, recovered: !next.data.auto && ['ready', 'done'].includes(String(outcome?.data.to)) });
    }
    return stops;
  }).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 5);
  if (attempts.length < 3) return null;
  for (const { key } of attempts) {
    if (!key) continue;
    const recovered = attempts.filter(attempt => attempt.key === key && attempt.recovered).length;
    if (recovered > attempts.length / 2) return { key, recovered, total: attempts.length };
  }
  return null;
}

export async function recentStopRecommendation(store: ForemanStore, task: Task, events: TaskEvent[]) {
  const recent = (await store.listTaskSummaries(task.project, ({ id, updated }) => ({ id, updated })))
    .filter(other => other.id !== task.id).sort((a, b) => b.updated.localeCompare(a.updated)).slice(0, 20);
  const history = await Promise.allSettled(recent.map(async ({ id }) => ({ events: await store.readEvents(id) })));
  return stopRecommendation(task, [{ events }, ...history.flatMap(item => item.status === 'fulfilled' ? [item.value] : [])]);
}
