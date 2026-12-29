import { actionArea, checkInstructions } from "./action-area.js";

export function planQuestion(t, i, esc) {
  const reason = t.question_reasons?.[i];
  return `<label class="source-text" for="q-${esc(t.id)}-${i}">${esc(t.questions[i])}</label>
    ${reason ? `<details class="adv"><summary>Why this is asked</summary><p class="hint source-text">${esc(reason)}</p></details>` : ""}`;
}

export function planApprovalActions(stale) {
  const change = { key: "change-plan", action: "change-plan", label: "Ask for changes", busy: "Sending…", note: "What should change in the plan?", send: "Ask for changes", quiet: true };
  const cancel = { key: "cancel", action: "cancel", label: "Cancel this task", busy: "Cancelling…", quiet: true };
  if (stale) return [
    { ...change, label: "Update the plan", note: undefined, primary: true, hint: "Foreman changed how reports and temporary folders work. Update the plan to use the new rules, or run it as written." },
    { key: "approve", action: "approve", label: "Run as planned", busy: "Approving…", quiet: true },
    cancel,
  ];
  return [
    { key: "approve", action: "approve", label: "Approve and start", busy: "Approving…", primary: true },
    { key: "approve-later", action: "approve-later", label: "Approve, start later", busy: "Saving…" },
    { ...change, label: "Ask for changes", quiet: false }, cancel,
  ];
}

export function planRiskActions(task) {
  if (task.state === "stuck" && task.plan_risk_pending) return [
    { key: "retry", action: "retry", label: "Approve to continue", busy: "Approving…", primary: true },
    { key: "cancel", action: "cancel", label: "Cancel and clean up", busy: "Cancelling…", quiet: true },
  ];
  if (task.plan_auto_approved && ["queued", "running"].includes(task.state)) return [{
    key: "change-plan", action: "change-plan", label: "Stop and change the plan",
    busy: "Stopping…", note: "What should change in the plan?", send: "Stop and send changes",
  }, { key: "cancel", action: "cancel", label: "Cancel and clean up", busy: "Cancelling…", quiet: true }];
}

export function planFindings(t, esc) {
  if (!t.plan_findings?.length) return "";
  const waiting = t.state === "plan-ready";
  let hint = "These findings came from the last plan check.";
  if (waiting) hint = t.plan_stale ? "Choose Update the plan to address the findings, or Run as planned."
    : "Approve the plan as is, or choose Ask for changes to address the findings.";
  else if (t.state === "planning") hint = "Foreman is updating the plan. These findings are from the previous check.";
  else if (["queued", "running", "checking", "ready", "landing", "done"].includes(t.state)) hint = "These were open when the plan was approved.";
  return `<section class="${waiting ? "card notice tone-wait" : "card"}"><h3>${waiting ? "Open plan check findings" : "Plan check findings"}</h3>
    <ul class="rows">${t.plan_findings.map(f => `<li><span>${esc(f.problem)}</span><span class="sub">Suggested fix: ${esc(f.suggestion)}</span></li>`).join("")}</ul>
    <p class="hint">${hint}</p></section>`;
}

export function planApproval(t, meta, { esc, md, duration, actions, controls, more }) {
  const sectionText = heading => t.plan?.match(new RegExp("^## " + heading + "[ \\t]*\\r?\\n([\\s\\S]*?)(?=^#{1,2} |(?![\\s\\S]))", "m"))?.[1] || "";
  const items = heading => [...sectionText(heading).matchAll(/^\s*(?:[-*]|\d+[.)]) +(.+)$/gm)].map(match => match[1].trim());
  const behaviour = sectionText("What will behave differently");
  const steps = sectionText("Steps");
  const operations = items("Sensitive operations");
  const testing = items("Testing notes");
  const omitted = items("Left out");
  const files = t.files || [];
  const hot = new Map(Object.entries(meta?.hot_files || {}));
  const waitFiles = new Set(meta?.wait_files || []);
  const shared = files.filter(file => hot.has(file)).length;
  const later = (t.stages || []).filter(stage => stage.name !== "Plan" && stage.state === "not started" && stage.name !== "You");
  const estimate = later.length > 0 && later.every(stage => stage.expected_ms != null)
    ? later.reduce((sum, stage) => sum + stage.expected_ms, 0) : null;
  const why = estimate != null ? `Approving starts ${later[0].name}, about ${duration(Math.max(60000, estimate))}.` : "Approving starts the work.";
  const author = meta?.author?.replaceAll(" · ", ", ");
  const planTime = t.stages?.find(stage => stage.name === "Plan")?.working_ms;
  const check = meta?.check || "No plan check result was recorded.";
  return `<div class="plan-approval">
    ${actionArea({ turn: true, title: "Plan ready for your approval", why, todo: "Review the plan, then approve it or ask for changes.",
      body: (controls || "") + '<p><a href="#task-request">Read the full request</a></p>', actions, more })}
    <section class="card stack plan-testing"><h2>How to test it yourself</h2>${checkInstructions(t)}${testing.length ? `<ul>${testing.map(note => `<li><span class="state">Affects testing</span> ${esc(note)}</li>`).join("")}</ul>`
        : '<p class="hint">The planner listed no special testing requirements.</p>'}</section>
    <section class="card stack">
      <h2>The plan</h2>
      <p class="hint">${author ? `Written by ${esc(author)}` : "Planner not recorded"}. ${planTime ? duration(planTime) + " of planning" : "Planning time unavailable"}.</p>
      <p>${esc(check)}</p>
      ${planFindings(t, esc)}
      ${operations.length ? `<h3>Sensitive operations</h3><ul>${operations.map(item => `<li>${esc(item)}</li>`).join("")}</ul>` : ""}
      ${behaviour.trim() ? `<h3>What will behave differently</h3><div class="prose">${md(behaviour)}</div>` : ""}
      ${steps.trim() ? `<div class="prose">${md(steps)}</div>`
        : t.plan?.trim() ? `<details class="adv"><summary>Read the saved plan</summary><div class="prose">${md(t.plan)}</div></details>` : '<p class="empty">There is no saved plan to read.</p>'}
      <details class="adv"><summary>Expected files (${files.length}${shared ? `, ${shared} also changed by another open task` : ""})</summary>
        ${files.length ? `<ul class="rows">${files.map(file => `<li><div class="sub"><code>${esc(file)}</code>
          ${hot.has(file) ? `<p class="hint">Also changed by ${esc(hot.get(file).join(", "))}.${waitFiles.has(file) ? " If another build on the same branch is using this file, this task waits. Choose Start anyway to skip the wait." : ""}</p>` : ""}</div></li>`).join("")}</ul>` : '<p class="empty">The planner listed no files.</p>'}
      </details>
      <details class="adv"><summary>Left out on purpose (${omitted.length})</summary>
        ${omitted.length ? `<p class="hint">Save an item as a separate backlog task to work on it later.</p>
        <ul class="rows">${omitted.map((item, index) => `<li><div class="sub stack"><span>${esc(item)}</span>
          <button type="button" class="quiet" data-plan-follow-up="${index}">Create follow-up task</button>
          <span role="status"></span></div></li>`).join("")}</ul>`
          : '<p class="empty">The planner listed no work it intentionally left out.</p>'}
      </details>
    </section>
  </div>`;
}

export function bindPlanApproval(root, page, api) {
  const scope = root.querySelector(".plan-approval");
  if (!scope) return;
  const task = page.data.task;
  const created = page.planFollowUps ??= new Map();
  scope.querySelectorAll("[data-plan-follow-up]").forEach(button => {
    const status = button.nextElementSibling;
    const item = button.previousElementSibling.textContent;
    const title = item.slice(0, 140).trim();
    const saved = created.get(item) ?? page.data.plan_approval?.follow_ups?.find(child => child.title === title && child.request === item)?.id;
    const show = id => {
      button.disabled = true;
      const link = document.createElement("a");
      link.href = "/t/" + encodeURIComponent(id);
      link.textContent = "Open " + id;
      status.replaceChildren("Follow-up task exists. ", link);
    };
    if (saved) show(saved);
    else if (created.has(item)) button.disabled = true;
    button.onclick = async () => {
      if (saved || created.has(item)) return;
      created.set(item, null);
      button.disabled = true;
      try {
        const followUp = await api(`/api/projects/${encodeURIComponent(task.project)}/tasks`, {
          method: "POST", body: { title, request: item, backlog: true, links: [task.id], plan_follow_up: true },
        });
        created.set(item, followUp.task.id);
        const current = root.querySelector(`[data-plan-follow-up="${button.dataset.planFollowUp}"]`);
        if (page.planFollowUps !== created) return;
        if (current === button) show(followUp.task.id);
        else if (page.data?.task.id === task.id) page.paint();
      } catch (error) {
        created.delete(item);
        const current = root.querySelector(`[data-plan-follow-up="${button.dataset.planFollowUp}"]`);
        if (current?.previousElementSibling.textContent === item && page.planFollowUps === created) {
          current.disabled = false;
          current.nextElementSibling.textContent = error.message + " Try again.";
        }
      }
    };
  });
  scope.querySelector('a[href="#task-request"]').onclick = event => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    event.stopPropagation();
    const request = root.querySelector("#task-request");
    request.open = true;
    request.querySelector("summary").focus();
  };
}
