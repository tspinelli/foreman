// Shared category settings for the global and project Settings pages.
import { patch } from "./app.js";
import { api, esc } from "./view-helpers.js";
import { changeSentence, ruleText } from "./insights.js";
import { proposalsHtml } from "./model-proposals.js";
import { describe } from "./model-table.js";

const steps = { plan: "Planning", execute: "Coding", review: "Review" };

function evidence(row) {
  const percent = value => value == null ? "unavailable" : Math.round(value * 100) + "%";
  if (!row.groups.length) return '<p class="empty">No finished tasks recorded for this step.</p>';
  return `<ul class="rows">${row.groups.map(g => `<li><div><strong>${esc(ruleText(g.rule))}</strong>
    <p>${esc(g.tasks)} tasks, ${percent(g.accepted)} accepted without changes, ${percent(g.stuck)} stuck, ${g.fixes.toFixed(2)} fix rounds per task, ${esc(g.guessed)} guessed kinds</p><p>Review findings fixed: ${percent(g.review_fixed)}. Findings overruled: ${percent(g.overruled)}.</p>
    <p>Median first-run duration ${g.duration_ms == null ? "unavailable" : Math.round(g.duration_ms / 1000) + " seconds"}</p></div></li>`).join("")}</ul>`;
}

function sourceLink(s) {
  const text = `${esc(s.title || s.url)}, ${esc(s.date)}`;
  return /^https:\/\//i.test(s.url) ? `<a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">${text}</a>` : text;
}

function guidanceFor(row, data) {
  return data.guidance?.proposals.find(p => p.category === row.category && p.step === row.step && (p.key || ruleText(p.to) === ruleText(row.current)));
}

function sentences(text) {
  return text.trim().split(/(?<=[.!?])\s+|[\r\n]+/).filter(Boolean);
}

function reviewDetails(guidance) {
  const count = guidance.proposals.filter(p => p.key).length;
  const summary = guidance.summary || (count
    ? `The review suggests ${count} ${count === 1 ? "change" : "changes"}. Each one is listed under its kind of task.`
    : "The review suggests no changes to your current settings.");
  const groups = { sources: "Sources read", inference: "What is inference", left_out: "Left out and why", vendor_changes: "Recent vendor changes", caveats: "Caveats" };
  let notes = "";
  if (typeof guidance.notes === "string") {
    const lines = sentences(guidance.notes);
    for (let i = 0; i < lines.length; i += 2) notes += `<p>${esc(lines.slice(i, i + 2).join(" "))}</p>`;
  } else {
    for (const [key, label] of Object.entries(groups)) {
      const items = guidance.notes?.[key];
      if (items?.length) notes += `<h4>${label}</h4><ul>${items.map(item => `<li>${esc(item)}</li>`).join("")}</ul>`;
    }
  }
  return `<div class="prose"><p>${esc(summary)}</p></div>
    ${notes ? `<details class="adv" id="kind-review-notes"><summary>Review notes</summary><div class="prose">${notes}</div></details>` : ""}`;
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
  return data.rows.map(r => r.key || (!r.recommended && guidanceFor(r, data)?.key)).filter(Boolean);
}

function rowHtml(r, data, project, canCompare, actions) {
  const guidance = guidanceFor(r, data);
  const id = `${r.category}:${r.step}`;
  const recommendation = r.recommended || guidance?.to;
  const small = r.smallCurrent;
  const smallHint = small && ruleText(small) !== ruleText(r.current)
    ? `<p class="hint">Small tasks currently use ${esc(ruleText(small))}.</p>` : "";
  return `<li><div><h3>${esc(steps[r.step])}</h3>
    <p>Current: ${esc(ruleText(r.current))} (${esc(r.source)})</p>${smallHint}
    <p>Recommended: ${recommendation ? esc(ruleText(recommendation)) : "No recommendation yet"}</p>
    <p class="hint">${esc(r.reason)}</p>${actions(r.key, "outcome:" + id)}
    <details class="adv" id="evidence-${esc(r.category)}-${esc(r.step)}"><summary>Local evidence</summary>${evidence(r)}</details>
    ${guidance ? `<p><strong>From published guidance, not from your tasks</strong></p>${r.recommended ? `<p>${esc(ruleText(guidance.to))}</p>` : ""}<p>${esc(guidance.why)}</p><ul>${guidance.sources.map(s => `<li>${sourceLink(s)}</li>`).join("")}</ul>` : ""}${actions(guidance?.key, "guidance:" + id)}
    ${project && canCompare && !r.recommended ? `<button type="button" class="quiet" data-action="compare" data-category="${esc(r.category)}" data-step="${esc(r.step)}">Start a comparison</button>` : ""}
    </div></li>`;
}

function comparison(data, models) {
  const t = data.trial;
  if (t && !t.category) return '<p class="hint">Stop the small-task effort trial to start a model comparison.</p>';
  if (t) return `<p>${esc(data.rows.find(r => r.category === t.category)?.label || t.category)}, ${esc(steps[t.step] || "Coding")}</p>
    <ul class="rows">${t.arms.map((arm, i) => {
      const g = i ? t.evaluation.trial : t.evaluation.normal;
      return `<li><div><strong>${i ? "Candidate" : "Control"}: ${esc(ruleText(arm))}</strong><p>${esc(g.tasks)} finished tasks${g.tasks ? `, ${Math.round(g.accepted * 100)}% accepted without changes, ${g.fixes.toFixed(2)} fix rounds per task` : ""}</p></div></li>`;
    }).join("")}</ul>
    <p class="hint">${t.evaluation.verdict === "not-enough" ? "Waiting for five finished tasks per group." : t.evaluation.verdict === "worse" ? "One group has consistently worse first-pass outcomes." : "Both groups have enough finished tasks."}</p>
    <button type="button" data-action="stop">Stop comparison</button>`;
  if (!models.length) return '<p class="empty">Check for available models before starting a comparison.</p>';
  const categories = [...new Map(data.rows.map(r => [r.category, r.label]))];
  return `<p class="hint">Compare two model and effort choices on new tasks of one kind.</p>
    <label>Kind of task<select name="category">${categories.map(([id, label]) => `<option value="${esc(id)}">${esc(label)}</option>`).join("")}</select></label>
    <label>Step<select name="step">${Object.entries(steps).map(([id,label]) => `<option value="${id === "execute" ? "code" : id}">${label}</option>`).join("")}</select></label>
    ${["Control","Candidate"].map((label, i) => `<label>${label} model<select name="model-${i}">${models.map((m, j) => `<option value="${j}" ${j === i ? "selected" : ""}>${esc(m.agent)}, ${esc(m.name || m.id)}</option>`).join("")}</select></label><label>${label} effort<select name="effort-${i}"></select></label><p class="hint" data-effort-hint="${i}"></p>`).join("")}
    <button type="button" data-action="start">Start comparison</button>`;
}

export async function mountKindModels(host, project, initial, changed) {
  if (!host) return;
  const base = project ? `/api/projects/${encodeURIComponent(project)}/tuning` : "/api/tuning";
  let data, busy = false, models = [], feedback;
  const read = name => host.querySelector(`[name="${name}"]`).value;
  const status = msg => { host.querySelector("[data-kind-status]").textContent = msg; };
  const feedbackHtml = id => `<span class="hint" role="status" data-proposal-status="${esc(id)}" tabindex="-1">${feedback?.id === id ? esc(feedback.message) : ""}</span>`;
  const actions = (key, id) => key || feedback?.id === id ? `<div class="actions">
    ${key ? `<button type="button" data-action="apply" data-key="${esc(key)}">Apply</button>
    <button type="button" class="quiet" data-action="dismiss" data-key="${esc(key)}">Dismiss</button>` : ""}
    ${feedbackHtml(id)}</div>` : "";
  function paint(immediate = false) {
    models = Object.entries(data.catalog).flatMap(([agent, list]) => list.filter(m => m.id).map(m => ({ ...m, agent })));
    const categories = [...new Set(data.rows.map(r => r.category))];
    patch(host, `<h2>Models by kind of task</h2>
      <p class="hint">${project ? "These rules apply to this project." : "These rules apply across projects unless a project has its own rule."}</p>
      ${proposalsHtml(data.rows, { project, steps, ruleText, evidence, actions, feedback: feedback?.id })}
      ${availableKeys(data).length || feedback?.id === "all" ? `<div class="actions">
        ${availableKeys(data).length ? '<button type="button" data-action="all">Apply all</button><p class="hint">Apply one recommendation per step, giving local evidence priority.</p>' : ""}
        ${feedbackHtml("all")}</div>` : ""}
      <div class="ins-suggestions">${categories.map(category => {
        const rows = data.rows.filter(r => r.category === category);
        return `<details class="adv" id="kind-${esc(category)}"><summary>${esc(rows[0].label)}</summary><ul class="rows">${rows.map(r => rowHtml(r, data, project, models.length && !data.trial, actions)).join("")}</ul></details>`;
      }).join("")}</div>
      <h3>Agent guidance</h3><div class="actions compact"><button type="button" data-action="review">Ask an agent to review these settings</button>
      ${data.guidance ? `<span class="hint">Last reviewed ${esc(new Date(data.guidance.reviewed).toLocaleDateString("en-GB", { dateStyle: "long", timeZone: "UTC" }))}</span>` : ""}</div>
      ${data.guidance ? reviewDetails(data.guidance) : ""}
      ${project ? `<details class="adv" id="kind-comparison"><summary>Compare models on new tasks</summary><div class="form">${comparison(data, models)}</div></details>` : ""}
      <details class="adv" id="kind-history"><summary>Changes made (${data.history.length})</summary>
      ${data.history.length ? `<ul class="rows">${[...data.history].reverse().map(h => `<li><div><strong>${esc(h.title)}</strong><p class="hint">${esc(new Date(h.when).toLocaleString())}, ${h.by === "auto" ? "Foreman" : "You"}</p>
        ${historyDetails(h, data.rows)}
        ${h.repeatCount ? `<p class="hint">Setting already in place. Recorded ${esc(h.repeatCount)} ${h.repeatCount === 1 ? "time" : "times"}.</p>` : ""}
        ${h.undone ? '<span class="soft">Undone</span>' : h.trial || h.repeatCount ? "" : `<button type="button" class="quiet" data-action="undo" data-id="${esc(h.id)}">Undo</button>`}</div></li>`).join("")}</ul>` : '<p class="empty">No changes recorded.</p>'}</details><p class="hint" role="status" data-kind-status></p>`, undefined, immediate);
    for (const i of [0, 1]) {
      const picker = host.querySelector(`[name="model-${i}"]`);
      if (!picker) continue;
      const setEfforts = () => {
        const select = host.querySelector(`[name="effort-${i}"]`);
        const supported = models[Number(picker.value)].efforts || [];
        host.querySelector(`[data-effort-hint="${i}"]`).textContent = supported.length ? "" : "The CLI did not report effort levels for this model. Automatic effort lets Foreman choose a level for each task.";
        select.innerHTML = ["auto", ...supported].map(v => `<option value="${esc(v)}">${v === "auto" ? "Automatic" : esc(v)}</option>`).join("");
      };
      picker.onchange = setEfforts;
      setEfforts();
    }
  }
  host.textContent = "Loading models by kind of task…";
  try { data = initial || await api(base); paint(); }
  catch (e) { host.innerHTML = `<p class="hint" role="alert">${esc(e.message)} Reopen Settings to try again.</p>`; return; }
  host.onclick = async e => {
    const button = e.target.closest("button[data-action]");
    if (!button || busy) return;
    if (button.dataset.action === "compare") {
      const row = data.rows.find(r => r.category === button.dataset.category && r.step === button.dataset.step);
      const panel = host.querySelector("#kind-comparison");
      panel.open = true;
      panel.querySelector('[name="category"]').value = row.category;
      panel.querySelector('[name="step"]').value = row.step === "execute" ? "code" : row.step;
      [row.current, guidanceFor(row, data)?.to].forEach((rule, i) => {
        const index = models.findIndex(m => m.agent === rule?.agent && m.id === rule.model);
        if (index < 0) return;
        const picker = panel.querySelector(`[name="model-${i}"]`);
        picker.value = String(index);
        picker.onchange();
        const effort = panel.querySelector(`[name="effort-${i}"]`);
        if ([...effort.options].some(o => o.value === rule.effort)) effort.value = rule.effort;
      });
      panel.querySelector('[name="model-1"]').focus();
      return;
    }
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
      if (action === "start" || action === "stop") {
        endpoint = "trial";
        body.action = action;
        if (action === "start") {
          const rule = i => {
            const model = models[Number(read("model-" + i))];
            return { agent: model.agent, model: model.id, effort: read("effort-" + i) };
          };
          Object.assign(body, { category: read("category"), step: read("step"), control: rule(0), candidate: rule(1) });
        }
      }
      report(action === "review" ? "Reviewing guidance and sources…" : "Saving…");
      const result = await api(base + "/" + endpoint, { method: "POST", body });
      data = result.rows ? result : await api(base);
      changed?.(data);
      if (local) report(result.message || (action === "dismiss" ? "Proposal dismissed." : action === "all" ? "Recommendations applied." : "Recommendation applied."));
      paint(Boolean(local));
      if (!local) status(action === "review" ? "Review complete." : "Saved.");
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
