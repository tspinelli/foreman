import { api, esc } from "./view-helpers.js";
import { snoozed, snoozeControls } from "./needs-row.js";

const waitStates = {
  inbox: "is waiting to start", queued: "is in line", planning: "is being planned", "plan-ready": "has a plan for you to approve",
  questions: "has questions for you", decision: "needs your decision", running: "is in progress", checking: "is being checked",
  ready: "is ready for you", landing: "is landing", stuck: "is stuck", done: "is done", cancelled: "was cancelled",
};

export function taskWaiting(task, overview, front = {}, waits = [], message = "") {
  const dependencies = waits.map(other => {
    const start = other.backlog && ["inbox", "queued"].includes(other.state);
    const link = `<a class="t" href="/t/${encodeURIComponent(other.id)}">${esc(other.title)}</a>`;
    const when = other.kind === "research" ? `Starts when the report for ${link} is ready.` : `Starts after ${link} lands.`;
    return `<div><p>${when} That task ${start ? "is in the backlog" : waitStates[other.state]}.</p>
      <div class="actions"><button type="button" class="quiet" data-do-first="${esc(other.id)}" aria-describedby="wait-${esc(other.id)}">Do this one first</button>
      ${start ? `<button type="button" class="quiet" data-start-dependency="${esc(other.id)}" data-task="${esc(task.id)}">Start it</button>` : ""}</div>
      <p class="hint" id="wait-${esc(other.id)}">${esc(other.hint)}</p></div>`;
  }).join("");
  const reply = message ? `<p class="hint" role="status">${esc(message)}</p>` : "";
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
  return reply || dependencies || held || snooze || move || feedback ? `<div id="task-waiting">${reply}${dependencies}${held}${snooze}${move}${feedback}</div>` : "";
}

export function bindTaskWaiting(root, page, { bind, loadOverview, active }) {
  const area = root.querySelector("#task-waiting");
  if (!area) return;
  const id = page.id;
  area.querySelectorAll("[data-do-first]").forEach(button => bind(button, "click", async () => {
    try {
      const result = await api(`/api/tasks/${encodeURIComponent(id)}`, {
        method: "PUT", body: { do_first: button.dataset.doFirst }, action: { control: button, busy: "Changing order…" },
      });
      if (!active()) return;
      page.waitMessage = result.message;
      await page.refresh(false, false, true);
    } catch {}
  }));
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
