// Shared category settings for the global and project Settings pages.
import { patch } from "./app.js";
import { api, esc } from "./view-helpers.js";
import { changeSentence, ruleText } from "./insights.js";
import { comparisonHtml, proposalsHtml } from "./model-proposals.js";
import { describe } from "./model-table.js";

const steps = { plan: "Planning", execute: "Coding", review: "Review" };

function evidence(row) {
  const percent = value => value == null ? "unavailable" : Math.round(value * 100) + "%";
  if (!row.groups.length) return '<p class="empty">No qualifying tasks in the last 30 days. Check back after more tasks finish.</p>';
  return `<ul class="rows">${row.groups.map(g => `<li><div><strong>${esc(ruleText(g.rule))}</strong>
    <p>${esc(g.tasks)} tasks, ${percent(g.accepted)} accepted without changes, ${percent(g.stuck)} stuck, ${g.fixes.toFixed(2)} fix rounds per task</p><p>Review findings fixed: ${percent(g.review_fixed)}. Findings overruled: ${percent(g.overruled)}.</p>
    <p>Median first-run duration ${g.duration_ms == null ? "unavailable" : Math.round(g.duration_ms / 1000) + " seconds"}</p></div></li>`).join("")}</ul>`;
}

function sentences(text) {
  return text.trim().split(/(?<=[.!?])\s+|[\r\n]+/).filter(Boolean);
}

function historyDetails(entry, rows) {
  const firstReason = entry.changes[0]?.why;
  const sharedReason = firstReason && entry.changes.every(c => c.why === firstReason) ? firstReason : "";
  const changes = entry.changes.map(c => {
    const label = rows.find(r => r.category === c.category)?.label || c.category;
    const before = c.was ?? c.before;
    const proposed = `${before === "inherited" ? "Inherited setting" : describe(before)}${entry.repeatCount ? " would change to " : " changed to "}${describe(c.after)}`;
    const change = c.category ? `${label} ${steps[c.step].toLowerCase()}: ${proposed}` : changeSentence(c);
    return `<p>${esc(change)}</p>${c.why && !sharedReason ? `<p class="hint">${esc(c.why)}</p>` : ""}`;
  }).join("");
  const reason = entry.trial ? entry.why : sharedReason || (entry.changes.some(c => c.why) ? "" : [...new Set(sentences(entry.why))].join(" "));
  return `<div class="prose">${changes}${reason ? `<p class="hint">${esc(reason)}</p>` : ""}</div>`;
}

function availableKeys(data) {
  return data.rows.map(r => r.key).filter(Boolean);
}

function rowHtml(r, actions) {
  const id = `${r.category}:${r.step}`;
  const small = r.smallCurrent;
  const smallHint = small && ruleText(small) !== ruleText(r.current)
    ? `<p class="hint">Small tasks currently use ${esc(ruleText(small))}.</p>` : "";
  return `<li><div><h3>${esc(steps[r.step])}</h3>
    ${r.key ? comparisonHtml(r, ruleText) : `<p>Current: ${esc(ruleText(r.current))} (${esc(r.source)})</p>${smallHint}`}
    <p class="hint">${esc(r.reason)}</p>${actions(r.key, "outcome:" + id)}
    <details class="adv" id="evidence-${esc(r.category)}-${esc(r.step)}"><summary>Local evidence</summary>${evidence(r)}</details>
    </div></li>`;
}

export async function mountKindModels(host, project, initial, changed) {
  if (!host) return;
  const base = project ? `/api/projects/${encodeURIComponent(project)}/tuning` : "/api/tuning";
  let data, busy = false, feedback;
  const status = msg => { host.querySelector("[data-kind-status]").textContent = msg; };
  const feedbackHtml = id => `<span class="hint" role="status" data-proposal-status="${esc(id)}" tabindex="-1">${feedback?.id === id ? esc(feedback.message) : ""}</span>`;
  const actions = (key, id) => key || feedback?.id === id ? `<div class="actions">
    ${key ? `<button type="button" data-action="apply" data-key="${esc(key)}">Apply</button>
    <button type="button" class="quiet" data-action="dismiss" data-key="${esc(key)}">Dismiss</button>` : ""}
    ${feedbackHtml(id)}</div>` : "";
  function paint(immediate = false) {
    const categories = [...new Set(data.rows.map(r => r.category))];
    patch(host, `<h2>Models by kind of task</h2>
      <p class="hint">${project ? "These rules apply to this project." : "These rules apply across projects unless a project has its own rule."}</p>
      <p class="hint">Each rule needs 15 finished tasks with a confirmed kind in the last 30 days. A weaker model or lower effort needs 25 each and a 15 percentage point lead in unchanged acceptance.</p>
      <details class="adv" id="reviewer-uphold"><summary>Blocking findings upheld by reviewer model</summary>
      <p class="hint">For high-risk reviews, this is the share of findings you chose to keep blocking out of those you decided on.</p>
      ${data.reviewer_uphold?.length ? `<ul class="rows">${data.reviewer_uphold.map(row => `<li><div><strong>${esc(row.agent)} ${esc(row.model || "default model")}</strong>
        <p>${Math.round(row.share * 100)}% upheld (${row.upheld} of ${row.decided})</p></div></li>`).join("")}</ul>`
        : '<p class="empty">No owner decisions recorded yet. Results appear after you decide on a high-risk finding.</p>'}</details>
      ${proposalsHtml(data.rows, { project, steps, ruleText, evidence, actions, feedback: feedback?.id })}
      ${availableKeys(data).length || feedback?.id === "all" ? `<div class="actions">
        ${availableKeys(data).length ? '<button type="button" data-action="all">Apply all</button><p class="hint">Apply all listed recommendations.</p>' : ""}
        ${feedbackHtml("all")}</div>` : ""}
      <div class="ins-suggestions">${categories.map(category => {
        const rows = data.rows.filter(r => r.category === category);
        return `<details class="adv" id="kind-${esc(category)}"><summary>${esc(rows[0].label)}</summary><ul class="rows">${rows.map(r => rowHtml(r, actions)).join("")}</ul></details>`;
      }).join("")}</div>
      <details class="adv" id="kind-history"><summary>Changes made (${data.history.length})</summary>
      ${data.history.length ? `<ul class="rows">${[...data.history].reverse().map(h => `<li><div><strong>${esc(h.title)}</strong><p class="hint">${esc(new Date(h.when).toLocaleString())}, ${h.by === "auto" ? "Foreman" : "You"}</p>
        ${historyDetails(h, data.rows)}
        ${h.repeatCount ? `<p class="hint">Setting already in place. Recorded ${esc(h.repeatCount)} ${h.repeatCount === 1 ? "time" : "times"}.</p>` : ""}
        ${h.undone ? '<span class="soft">Undone</span>' : h.trial || h.repeatCount ? "" : `<button type="button" class="quiet" data-action="undo" data-id="${esc(h.id)}">Undo</button>`}</div></li>`).join("")}</ul>` : '<p class="empty">No changes recorded.</p>'}</details><p class="hint" role="status" data-kind-status></p>`, undefined, immediate);
  }
  host.textContent = "Loading models by kind of task…";
  try { data = initial || await api(base); paint(); }
  catch (e) { host.innerHTML = `<p class="hint" role="alert">${esc(e.message)} Reopen Settings to try again.</p>`; return; }
  host.onclick = async e => {
    const button = e.target.closest("button[data-action]");
    if (!button || busy) return;
    busy = true;
    const hadFocus = document.activeElement === button;
    button.disabled = true;
    const action = button.dataset.action;
    const local = button.closest(".actions")?.querySelector("[data-proposal-status]");
    const report = message => {
      if (!local) { status(message); return; }
      if (feedback) {
        const previous = host.querySelector(`[data-proposal-status="${CSS.escape(feedback.id)}"]`);
        if (previous && previous !== local) previous.textContent = "";
      }
      feedback = { id: local.dataset.proposalStatus, message };
      local.textContent = message;
    };
    try {
      let endpoint = action, body = {};
      if (action === "apply" || action === "dismiss") body.key = button.dataset.key;
      if (action === "undo") body.id = button.dataset.id;
      if (action === "all") { endpoint = "apply"; body.keys = availableKeys(data); }
      report("Saving…");
      const result = await api(base + "/" + endpoint, { method: "POST", body });
      data = result.rows ? result : await api(base);
      changed?.(data);
      if (local) report(result.message || (action === "dismiss" ? "Proposal dismissed." : action === "all" ? "Recommendations applied." : "Recommendation applied."));
      paint(Boolean(local));
      if (!local) status("Saved.");
    } catch (error) { report(error.message); }
    finally {
      busy = false;
      button.disabled = false;
      if (local && hadFocus && document.activeElement === document.body) {
        const target = button.isConnected ? button : host.querySelector(`[data-proposal-status="${CSS.escape(local.dataset.proposalStatus)}"]`);
        target?.focus({ preventScroll: true });
      }
    }
  };
  return async state => {
    if (busy || !host.isConnected) return;
    const previous = data;
    try {
      const next = state || await api(base);
      if (busy || data !== previous || !host.isConnected) return;
      if (JSON.stringify(next) !== JSON.stringify(data)) {
        data = next;
        paint();
      }
    } catch (error) { status(error.message); }
  };
}
