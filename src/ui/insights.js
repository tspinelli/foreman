import { figure } from "./number-format.js";

// Usage interpretation and project model recommendations. Every bar also states its value in words.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const number = n => figure(n ?? 0);
const share = n => figure(n ?? 0, "percent");
export const stepName = (s) => ({ code: 'Coding', plan: 'Planning', critic: 'Plan check', check: 'Checks', review: 'Review', security: 'Security review', research: 'Research', chat: 'Chat', arbiter: 'Resolve review findings', mapping: 'Project mapping' })[s] || s;
export function outcomeText(group, format) {
  if (!group.tasks) return '0 finished tasks. Waiting for results.';
  if (format) return `${format(group.tasks)} finished tasks, ${format(group.accepted, "percent")} accepted, ${format(group.fixes)} fix rounds per task, ${format(group.median_tokens)} median tokens per task`;
  return `${group.tasks.toLocaleString()} finished tasks, ${Math.round(group.accepted * 100)}% accepted, ${group.fixes.toFixed(2)} fix rounds per task, ${Number(group.median_tokens || 0).toLocaleString()} median tokens per task`;
}
function bars(rows) {
  return `<ul class="ins-bars">${rows.map(r => `<li><div><span>${esc(r.label)}</span><span>${share(r.share)}, ${number(r.new_tokens)} tokens</span></div><div class="ins-track" aria-hidden="true"><span style="width:${Math.max(0, Math.min(100, r.share * 100))}%"></span></div></li>`).join('')}</ul>`;
}
export function changeSentence(c) {
  const name = ({ plan: 'Planning', critic: 'Plan check', execute: 'Coding', review: 'Review' })[c.step] || c.step;
  const before = c.from || c.was || c.before, after = c.to || c.after;
  const label = (rule) => rule?.agent !== before?.agent || after?.agent !== before?.agent ? `${rule?.agent === 'codex' ? 'Codex' : 'Claude'} ${rule?.model || 'default'}` : rule?.model || "agent's default";
  return `${name}${c.scope === 'small' ? ' on small tasks' : ''}: ${before === 'inherited' ? 'inherited setting' : label(before)} to ${label(after)}`;
}
function reworkHtml(r) {
  if (!r) return '';
  const rows = items => `<ul class="rows">${items.map(item => `<li>${item}</li>`).join('')}</ul>`;
  const gates = Object.entries(r.fix_rounds_by_gate);
  const quick = r.fast_lane, minutes = n => n == null ? "pending" : number(n) + " min";
  const stopCounts = counts => {
    const entries = Object.entries(counts).sort(([a], [b]) => a.localeCompare(b));
    const total = entries.reduce((sum, [, count]) => sum + count, 0);
    return number(total) + (total ? ` (${entries.map(([label, count]) => `${esc(label)} ${number(count)}`).join(', ')})` : '');
  };
  return `<details class="adv" id="usage-stuck"><summary>Rework (${number(r.stuck_tasks)} of ${number(r.tasks)} tasks got stuck)</summary>
    <p>${number(r.stuck_tasks)} of ${number(r.tasks)} tasks got stuck at least once (${number(r.stuck_events)} stuck events, ${number(r.retries)} retries).</p>
    ${quick ? `<p>${number(quick.tasks)} quick changes first reached Ready in this period. Median time from coding to Ready: ${minutes(quick.median_start_to_ready_minutes)}. Median queue time: ${minutes(quick.median_queue_minutes)}. ${number(quick.reopened)} reopened and ${number(quick.undone)} were undone. ${number(quick.left)} left the quick lane in this period. ${quick.other_reopen_rate == null ? "The full-process comparison is pending." : share(quick.other_reopen_rate) + " of full-process tasks were reopened or undone."}</p>` : ""}
    ${r.overlap ? `<p class="hint">Tasks held for shared files: ${number(r.overlap.held_tasks)} (${number(r.overlap.held_minutes)} minutes). Ran alongside a task changing the same files: ${number(r.overlap.parallel_tasks)}, with ${number(r.overlap.parallel_conflicts)} merge conflicts, ${number(r.overlap.parallel_resolved)} resolved automatically. Other merge conflicts: ${number(r.overlap.other_conflicts)}.</p>` : ''}
    <p>${number(r.empty_retries)} retries ran the coding agent again with nothing to change, and ${number(r.process_decisions)} agent decisions were only about running Foreman's checks.</p>
    <p class="hint">Tasks count once if they had activity in the selected period. Each stop and each retry counts separately.</p>
    ${r.operator_repairs ? `<p>Automatic repair attempts: ${number(r.operator_repairs)}. Tasks recovered without you: ${number(r.operator_recovered)}.</p><p class="hint">A task counts once when it reaches ready, landing or done after an automatic repair in this period, before it gets stuck again.</p>` : '<p class="empty">No automatic repairs in this period. Select a longer period to see earlier repairs.</p>'}
    <p class="hint">Each stop below counts once. Foreman handled it if it retried, waited for a final check or ran an automatic repair without handing that stop back to you.</p>
    ${r.hiccup_weeks?.length ? rows(r.hiccup_weeks.map(({ week, handled, handed }) => {
      const date = new Date(week + 'T00:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
      return `Week of ${esc(date)}. Foreman handled ${stopCounts(handled)}. Handed to you ${stopCounts(handed)}.`;
    })) : '<p class="empty">No stops of these kinds in this period. Select a longer period to see earlier stops.</p>'}
    ${r.stuck_events ? '' : '<p class="empty">No task got stuck in this period.</p>'}
    ${r.reasons.length ? '<h3>Reasons for rework</h3>' + rows(r.reasons.map(row => `${esc(row.label)}: ${number(row.count)}${row.previous === null ? '' : ` (last period: ${number(row.previous)}, ${row.count > row.previous ? 'up' : row.count < row.previous ? 'down' : 'same'})`}`)) : ''}
    ${r.review_counts ? `<h3>Review rounds</h3><p>${number(r.review_counts.rounds)} rounds, ${number(r.review_counts.new)} new findings, ${number(r.review_counts.repeated)} repeated findings</p><p class="hint">Each finding is compared with the previous round of the same review.</p><p>${number(r.review_counts.stalled.length)} non-converging tasks</p><p class="hint">Open a task where the blocking count stayed level or rose.</p>${rows(r.review_counts.stalled.map(id => `<a href="/t/${encodeURIComponent(id)}">${esc(id)}</a>`))}` : ''}
    ${r.reviews_by_independence ? `<h3>Review independence</h3>${rows([['Different provider', 'other-provider'], ['Different model on the same provider', 'other-model'], ['Fresh session on the same provider', 'fresh-session']].map(([label, key]) => label + ': ' + number(r.reviews_by_independence[key])))}` : ''}
    ${r.test_weakening ? `<p>${number(r.test_weakening.hits)} test weakenings were flagged in ${number(r.test_weakening.tasks)} tasks (${number(r.test_weakening.in_fix_rounds)} came from fix rounds, ${number(r.test_weakening.manual)} from changes you made yourself).</p>` : ''}
    <h3>Fix rounds by gate</h3><p class="hint">Each round is a coding run following a failed check or review.</p>
    ${gates.length ? rows(gates.map(([gate, count]) => esc(gate) + ': ' + number(count))) : '<p class="empty">No fix rounds in this period.</p>'}
    <h3>Time from first stop to done</h3><p>${r.median_hours_to_done === null ? 'No previously stuck task finished in this period.' : `Median: ${number(r.median_hours_to_done)} hours. This is the middle time among previously stuck tasks that finished in this period.`}</p>
    ${r.worst.length ? '<h3>Tasks with the most stops</h3><p class="hint">Open a task to see its history.</p>' + rows(r.worst.map(t => `<a href="/t/${encodeURIComponent(t.id)}">${esc(t.title)}</a><span class="sub">${number(t.stuck)} stops, ${esc(t.top_reason)}</span>`)) : ''}
    </details>`;
}
export function insightsHtml(data) {
  if (!data) return '';
  const r = data.rework;
  return `<details class="adv" id="usage-first-pass"><summary>First pass and rework (${number(r.new_tokens)} new tokens on rework)</summary>
      ${data.totals.runs ? bars([{ label: 'First pass', share: r.first_pass_share, new_tokens: r.first_pass_tokens }, { label: 'Fixes and owner changes', share: r.share, new_tokens: r.new_tokens }]) : '<p class="empty">Start a task to see its token breakdown here.</p>'}
      <p class="hint">Fixes follow recorded check failures. Owner changes count until the task is ready again. Retries alone do not count as rework.</p>
      ${r.push_retries > 0 ? `<p class="hint">Pushes retried because main moved: ${number(r.push_retries)}</p>` : ''}
    </details>
    ${reworkHtml(data.stuck)}`;
}

export function ruleText(rule) {
  if (!rule) return "No rule";
  if (rule === "inherited") return "Inherited setting";
  const effort = rule.effort === "auto" ? "automatic effort" : rule.effort ? rule.effort + " effort" : "agent default effort";
  return [rule.agent === "codex" ? "Codex" : "Claude", rule.model || "default", effort].join(", ");
}
