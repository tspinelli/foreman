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
export const suggestionKey = (s) => s.apply ? `${s.apply.project}:${s.review ? "review:" : ""}${s.apply.key}` : '';
export function changeSentence(c) {
  const name = ({ plan: 'Planning', critic: 'Plan check', execute: 'Coding', review: 'Review' })[c.step] || c.step;
  const before = c.from || c.was || c.before, after = c.to || c.after;
  const label = (rule) => rule?.agent !== before?.agent || after?.agent !== before?.agent ? `${rule?.agent === 'codex' ? 'Codex' : 'Claude'} ${rule?.model || 'default'}` : rule?.model || "agent's default";
  return `${name}${c.scope === 'small' ? ' on small tasks' : ''}: ${before === 'inherited' ? 'inherited setting' : label(before)} to ${label(after)}`;
}
export function suggestionHtml(s, index, state = {}, chip = '', allowDismiss = false, quietApply = false, flat = false) {
  if (s.hint) return `<article class="card prose" data-tuning-card="${index}">${chip}<p class="hint">${esc(s.title)}. ${esc(s.why)}</p></article>`;
  const heading = s.review ? 'h4' : 'h3';
  return `<article class="${flat ? 'usage-suggestion' : s.review ? 'prose' : 'card prose'}" data-tuning-card="${index}">${flat ? '<div>' : ''}${chip}<${heading}>${esc(s.title)}</${heading}><p>${esc(s.why)}</p>
    ${s.review ? `<details class="adv"><summary>Two example tasks</summary><ul class="rows">${s.review.examples.map(t => `<li><a href="/t/${encodeURIComponent(t.id)}">${esc(t.title)}</a></li>`).join('')}</ul></details><p class="hint">${esc(s.apply.description)}</p>` : ''}
    ${(s.apply?.changes || []).map(c => `<p>${esc(changeSentence(c))}</p>`).join('')}
    ${flat ? "</div>" : ""}<div class="actions">${s.apply ?
      (state.appliedId || s.apply.proposalId) ? `<span class="ok-line" role="status">${s.review && !s.apply.planCheck ? `Proposed. <a href="/p/${encodeURIComponent(s.project)}/context">Open Context to approve</a>.` : 'Applied.'}</span><button type="button" class="quiet" data-tuning-action="undo" ${state.busy ? 'disabled' : ''}>${state.busy ? 'Undoing…' : 'Undo'}</button>`
      : `<button type="button" class="${quietApply ? 'quiet' : 'primary'}" data-tuning-action="apply" ${state.busy ? 'disabled' : ''}>${state.busy && state.action !== 'dismiss' ? 'Applying…' : 'Apply'}</button>${allowDismiss && !s.review ? `<button type="button" class="quiet" data-tuning-action="dismiss" ${state.busy ? 'disabled' : ''}>${state.busy && state.action === 'dismiss' ? 'Dismissing…' : 'Dismiss'}</button>` : ''}${state.undone ? '<span role="status">Undone.</span>' : ''}` : ''}${s.action?.href ? `<a href="${esc(s.action.href)}">${esc(s.action.label)}</a>` : ''}</div>
    ${state.error ? `<p class="inline-error" role="alert">${esc(state.error)}</p>` : ''}</article>`;
}
export function projectMapHtml(map) {
  if (!map) return '';
  const opening = '<details class="adv" id="usage-project-map"><summary>Project map (' + number(map.mapping_runs) + ' mapping runs)</summary>';
  const cost = `<p>Mapping used ${number(map.mapping_tokens)} new tokens and ${number(map.mapping_minutes)} minutes across ${number(map.mapping_runs)} mapping runs (0 task runs).</p>`;
  if (!map.approved) return `${opening}<p class="empty">No agent has been shown this map yet; approve it to start measuring</p>${cost}</details>`;
  const opened = map.groups.reduce((sum, g) => sum + (g.opened?.n || 0), 0);
  const cells = (a) => {
    const c = a.comparison;
    if (!c) return `<td class="num">${number(a.n)}</td><td colspan="5" class="hint" style="padding-left:0.9rem">Not enough tasks yet</td>`;
    return `<td class="num">${number(a.n)}</td><td class="num">${c.exploration === null ? 'not measured' : number(c.exploration)}</td><td class="num">${number(c.tokens)}</td><td class="num">${number(c.minutes)}</td><td class="num">${number(c.fixes)}</td><td class="num">${share(c.stuck)}</td>`;
  };
  const sizeTable = (g) => {
    const rows = [['Before the map', g.before], ['After the map', g.after], ['After, a map note opened', g.opened], ['After, no map note opened', g.unopened]];
    const stored = rows.filter(([, a]) => a.backfilled).map(([label, a]) => `${label}: ${number(a.backfilled)} runs`).join(', ');
    return `<h3 style="margin-top:var(--s5)">${esc(g.size[0].toUpperCase() + g.size.slice(1))} tasks</h3>
      <div class="table-wrap"><table><thead><tr><th>Period</th><th class="num">Tasks</th><th class="num">Exploration steps, median</th><th class="num">New tokens, median</th><th class="num">Minutes, median</th><th class="num">Fix rounds</th><th class="num">Got stuck</th></tr></thead>
      <tbody>${rows.map(([label, a]) => `<tr><td>${label}</td>${cells(a)}</tr>`).join('')}</tbody></table></div>
      ${stored ? `<p class="hint">Measured from stored transcripts. ${stored}.</p>` : ''}`;
  };
  return `${opening}
    <p class="hint">A comparison, not a controlled test. Research and chat runs are excluded. The period selects tasks by the date of their first run, using the date the map was approved as the dividing date. Exploration counts reads and searches before each run’s first edit.</p>
    ${map.pending ? '<p class="hint">Backfilling stored transcripts. Refresh to see updated counts.</p>' : ''}
    ${map.approval_recorded ? map.groups.map(sizeTable).join('') : '<p class="hint">The approval date was not recorded for this map. The before-and-after comparison is unavailable.</p>'}
    <h3 style="margin-top:var(--s5)">Mapping cost and estimated savings</h3>${cost}
    ${map.approval_recorded ? `<p>Estimated net tokens saved: ${opened < 10 ? `can’t tell yet. Only ${number(opened)} ${opened === 1 ? 'task has' : 'tasks have'} opened a map note, so the difference between before and after comes from the tasks themselves, not from the map` : map.net === null ? 'not enough tasks yet' : map.net < 0 ? `none. Tasks after the map used an estimated ${number(-map.net)} more` : number(map.net)}. Eligible size groups contributed ${number(map.before_n)} tasks before and ${number(map.after_n)} after, including ${number(map.backfilled)} backfilled runs.</p>
    <p class="hint">For each eligible size, the drop in median new tokens is multiplied by its after-task count. The estimate subtracts all mapping tokens in the period.</p>` : ''}
    <h3 style="margin-top:var(--s5)">Map notes</h3>${map.notes.length ? `<div class="table-wrap"><table><thead><tr><th>Note</th><th class="num">Runs that opened it</th><th class="num">Tasks</th><th class="num">New tokens to build</th><th class="num">Mapping runs</th><th style="padding-left:1.5rem">Used in the last 30 days</th></tr></thead>
      <tbody>${map.notes.map(n => `<tr><td>${esc(n.id)}</td><td class="num">${number(n.opens)}</td><td class="num">${number(n.n)}</td><td class="num">${number(n.tokens)}</td><td class="num">${number(n.runs)}</td><td style="padding-left:1.5rem">${n.not_used ? 'No' : 'Yes'}</td></tr>`).join('')}</tbody></table></div>` : '<p class="empty">No map notes recorded.</p>'}</details>`;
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
function contextTrialsHtml(trials, project) {
  if (!trials) return '';
  const phase = {
    trial: 'Foreman leaves this list out for about 1 in 5 new tasks when notes are available.',
    monitoring: 'Foreman leaves this list out for about 1 in 20 new tasks to keep checking.',
    stopped: 'The trial stopped. The list stays on unless you approve turning it off.',
    off: 'You approved leaving this list out of future prompts.',
  };
  const value = (n, format = number) => n == null ? '—' : format(n);
  const side = (label, a) => `<div class="card"><h4>${label} (${number(a.n)} tasks)</h4>
    <dl class="totals"><div><dt>Exploration steps</dt><dd>${value(a.exploration)} (${number(a.exploration_n)} measured)</dd></div>
    <div><dt>New tokens</dt><dd>${value(a.tokens)}</dd></div>
    <div><dt>Agent minutes</dt><dd>${value(a.minutes)}</dd></div><div><dt>Fix rounds</dt><dd>${value(a.fixes)}</dd></div>
    <div><dt>Got stuck</dt><dd>${value(a.stuck, share)}</dd></div></dl></div>`;
  return `<details class="adv" id="usage-context-trials"><summary>Notes and map trials (${number(trials.length)} comparisons)</summary>
    <p class="hint">Each list is assigned independently when a task is created. Tasks assigned to receive a list still get only the notes relevant to their work. Foreman compares finished tasks across the whole trial. Cancelled tasks are excluded. A stuck task counts after it finishes, with its full usage and a mark that it got stuck. The numbers are per-task averages by size.</p>
    <p class="hint">The verdict compares sizes represented on both sides and weighs exploration, tokens, agent minutes, fix rounds and stuck rates equally. A verdict needs a gap of at least 10% that would be unusual if tasks of the same size were randomly swapped between the two groups.</p>
    ${trials.map(t => {
      const active = t.phase === 'trial' || t.phase === 'monitoring';
      const holdout = t.phase === 'monitoring' ? 20 : 5;
      const more = Math.ceil(Math.max(0, holdout * (15 - t.withoutCount), (15 - t.withCount) / (1 - 1 / holdout)));
      return `<details class="adv"><summary>${t.list === 'map' ? 'Map notes' : 'Notes index'}: ${t.verdict || 'No measurable difference yet'}${!t.verdict && active ? `, about ${number(more || holdout)} more tasks needed` : ''}</summary>
        <p>${number(t.withCount)} tasks with the list and ${number(t.withoutCount)} without.</p>
        ${!t.verdict && active ? '<p class="hint">This estimate is for reaching 15 finished tasks on each side or, once there, adding about one more task without the list. A verdict may take longer and needs tasks of the same size on both sides.</p>' : ''}
        <p class="hint">${phase[t.phase]} ${t.phase === 'stopped' ? `<a href="/p/${esc(project)}/context">Open Context to review the recommendation</a>.` : ''}</p>
        ${t.groups.map(g => `<details class="adv"><summary>${esc(g.size)} tasks (${number(g.with.n)} with, ${number(g.without.n)} without)</summary>
          ${side('With the list', g.with)}${side('Without the list', g.without)}</details>`).join('')}</details>`;
    }).join('')}</details>`;
}

export function suggestionsHtml(suggestions, options) {
  const cards = [], reviews = new Map();
  suggestions.forEach((s, i) => {
    if (!s.apply && !(s.action?.href && s.action?.label)) return;
    const chip = options.projectChip?.(s) || '';
    const card = suggestionHtml(s, i, options.states?.get(suggestionKey(s)), s.review && !options.flat ? '' : chip, options.allowDismiss, options.quietApply, options.flat);
    if (options.flat || !s.review) { cards.push(card); return; }
    if (!reviews.has(s.project)) reviews.set(s.project, { chip, review: s.review, cards: [] });
    reviews.get(s.project).cards.push(card);
  });
  for (const { chip, review, cards: groups } of reviews.values()) {
    cards.push(`<section class="card stack">${chip}<h3>What the review keeps finding</h3><p>The review prompted ${number(review.rounds)} of ${number(review.total)} fix rounds in this project.</p>${groups.join('')}</section>`);
  }
  return cards.length ? `<div class="${options.flat ? "stack" : "ins-suggestions"}">${cards.join('')}</div>` : '<p class="empty">No suggestions with a change you can make for this period. Try choosing a longer period.</p>';
}

export function insightsHtml(data, options = {}) {
  if (!data) return '';
  const r = data.rework;
  return `<details class="adv" id="usage-first-pass"><summary>First pass and rework (${number(r.new_tokens)} new tokens on rework)</summary>
      ${data.totals.runs ? bars([{ label: 'First pass', share: r.first_pass_share, new_tokens: r.first_pass_tokens }, { label: 'Fixes and owner changes', share: r.share, new_tokens: r.new_tokens }]) : '<p class="empty">Start a task to see its token breakdown here.</p>'}
      <p class="hint">Fixes follow recorded check failures. Owner changes count until the task is ready again. Retries alone do not count as rework.</p>
      ${r.push_retries > 0 ? `<p class="hint">Pushes retried because main moved: ${number(r.push_retries)}</p>` : ''}
    </details>
    ${reworkHtml(data.stuck)}
    ${contextTrialsHtml(data.context_trials, options.project)}
    ${projectMapHtml(data.project_map)}`;
}

export function ruleText(rule) {
  if (!rule) return "No rule";
  if (rule === "inherited") return "Inherited setting";
  const effort = rule.effort === "auto" ? "automatic effort" : rule.effort ? rule.effort + " effort" : "agent default effort";
  return [rule.agent === "codex" ? "Codex" : "Claude", rule.model || "default", effort].join(", ");
}
