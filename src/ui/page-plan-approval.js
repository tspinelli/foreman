export function planApprovalActions(stale) {
  const change = { key: "change-plan", action: "change-plan", label: "Change the plan", busy: "Sending…", note: "What should change in the plan?", send: "Send changes", quiet: true };
  const cancel = { key: "cancel", action: "cancel", label: "Cancel this task", busy: "Cancelling…", quiet: true };
  if (stale) return [
    { ...change, label: "Update the plan", note: undefined, primary: true, hint: "Foreman changed how reports and temporary folders work. Update the plan to use the new rules, or run it as written." },
    { key: "approve", action: "approve", label: "Run as planned", busy: "Approving…", quiet: true },
    cancel,
  ];
  return [
    { key: "approve", action: "approve", label: "Approve the plan", busy: "Approving…", primary: true },
    { key: "approve-later", action: "approve-later", label: "Approve and save to backlog", busy: "Saving…", quiet: true },
    change, cancel,
  ];
}

export function planApproval(t, meta, { esc, md, duration, actions, controls }) {
  const items = heading => {
    const content = t.plan?.match(new RegExp("^## " + heading + "[ \\t]*\\r?\\n([\\s\\S]*?)(?=^#{1,2} |(?![\\s\\S]))", "m"))?.[1];
    return [...(content || "").matchAll(/^\s*(?:[-*]|\d+[.)]) +(.+)$/gm)].map(match => match[1].trim());
  };
  const steps = items("Steps");
  const testing = items("Testing notes");
  const omitted = items("Left out");
  const files = t.files || [];
  const later = (t.stages || []).filter(stage => stage.name !== "Plan" && stage.state === "not started" && stage.name !== "You");
  const estimate = later.length && later.every(stage => stage.expected_ms != null)
    ? later.reduce((sum, stage) => sum + stage.expected_ms, 0) : null;
  const total = estimate != null
    ? ` Allow about ${Math.max(1, Math.round(estimate / 60000))} min for Foreman’s work across the remaining stages.`
    : " Foreman is still gathering timing data for the remaining stages.";
  const start = t.outcome === "research" ? "Approving queues the research." : ["decision", "staged"].includes(t.outcome)
    ? "Approving queues the first step, a report for your decision." : "Approving queues the code changes and checks.";
  const author = meta?.author;
  const planTime = t.stages?.find(stage => stage.name === "Plan")?.working_ms;
  const check = meta?.check || "No plan check result was recorded.";
  return `<div class="plan-approval">
    <section class="card stack">
      <h2>The plan</h2>
      <p class="hint">${author ? `Written by ${esc(author)}` : "Planner not recorded"} · ${planTime ? duration(planTime) + " of planning" : "Planning time unavailable"}</p>
      <p>${esc(check)}</p>
      ${steps.length ? `<ol class="prose">${steps.map(step => `<li>${esc(step)}</li>`).join("")}</ol>`
        : t.plan?.trim() ? `<details class="adv"><summary>Read the saved plan</summary><div class="prose">${md(t.plan)}</div></details>` : '<p class="empty">There is no saved plan to read.</p>'}
      <details class="adv"><summary>Expected files (${files.length})</summary>
        ${files.length ? `<ul class="rows">${files.map(file => `<li><code>${esc(file)}</code></li>`).join("")}</ul>` : '<p class="empty">The planner listed no files.</p>'}
      </details>
      <div><h3>Testing notes</h3>${testing.length ? `<ul>${testing.map(note => `<li><span class="state wait">Affects testing</span> ${esc(note)}</li>`).join("")}</ul>`
        : '<p class="hint">The planner listed no special testing requirements.</p>'}</div>
      <details class="adv"><summary>Left out on purpose (${omitted.length})</summary>
        ${omitted.length ? `<p class="hint">Save an item as a separate backlog task to work on it later.</p>
        <ul class="rows">${omitted.map((item, index) => `<li><div class="sub stack"><span>${esc(item)}</span>
          <button type="button" class="quiet" data-plan-follow-up="${index}">Create follow-up task</button>
          <span role="status"></span></div></li>`).join("")}</ul>`
          : '<p class="empty">The planner listed no work it intentionally left out.</p>'}
      </details>
    </section>
    <section class="card stack plan-call"><h2>Your call</h2><p>${start}${total}</p>
      ${actions}${controls}
      <section class="stack"><h3>What you asked for</h3><p><a href="#task-request">Read the full request</a></p></section>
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
