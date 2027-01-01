import { api, esc } from "./view-helpers.js";
import { snoozed, snoozeControls } from "./needs-row.js";

export function taskWaiting(task, overview, front = {}) {
  const blocker = overview.running.find(row => row.id === task.id)?.start_blocker;
  const queued = overview.scheduler_waiting?.includes(task.id);
  let held = "";
  if (blocker) {
    const action = { ready: blocker.limit ? "choose Accept and land or Ask for changes on" : "choose Accept and land on", "plan-ready": "review the plan for", questions: "answer questions on",
      stuck: "resolve the issue on", decision: "choose what happens next for" }[blocker.state] || "open";
    held = `<p>${blocker.limit ? "The landing limit is full." : "This task is waiting."} To continue, ${action} <a class="t" href="/t/${encodeURIComponent(blocker.id)}">${esc(blocker.title)}</a>.</p>`;
  }
  const snooze = task.needs_you ? snoozeControls(snoozed(task),
    "Hides it from Needs you. It returns when the time is up, the task changes, or you press Wake.") : "";
  const move = queued ? `<button type="button" id="task-front" ${front.busy ? "disabled" : ""}>Move to front</button>` : "";
  const feedback = front.error ? `<p class="inline-error" role="alert">${esc(front.error)} Try Move to front again.</p>`
    : front.status || queued ? `<p class="hint" role="status">${esc(front.status || "Move this task to the front of the Mac queue. It starts when its resources are free.")}</p>` : "";
  return held || snooze || move || feedback ? `<div id="task-waiting">${held}${snooze}${move}${feedback}</div>` : "";
}

export function bindTaskWaiting(root, page, { bind, loadOverview, active }) {
  const area = root.querySelector("#task-waiting");
  if (!area) return;
  const id = page.id;
  area.querySelectorAll("[data-snooze]").forEach(button => bind(button, "click", async () => {
    try {
      const result = await api(`/api/tasks/${encodeURIComponent(id)}/snooze`, {
        method: "POST", body: { for: button.dataset.snooze }, action: { control: button, busy: "Saving snooze…" },
      });
      await loadOverview(true);
      if (!active()) return;
      page.data.task.snooze = result.snooze;
      page.paint(true);
      root.querySelector("#task-waiting :is(summary, [data-snooze])")?.focus({ preventScroll: true });
    } catch {}
  }));
  const button = area.querySelector("#task-front");
  bind(button, "click", async () => {
    if (page.front?.busy) return;
    const front = page.front = { busy: true, status: "Moving to the front…", error: "" };
    page.paint(true);
    try {
      await api("/api/machine/front", { method: "POST", body: { id }, action: { control: button, managed: true } });
      await loadOverview(true);
      front.status = "Moved to the front of the queue.";
    } catch (error) { front.error = error.message; front.status = ""; }
    finally { front.busy = false; if (active()) page.paint(true); }
  });
}
