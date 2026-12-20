import { esc, md } from "./view-helpers.js";

export const ownerTurn = task => task.kind !== "batch" && ["plan-ready", "ready", "stuck", "decision", "questions"].includes(task.state);

export function skippedLocalUpdate(page) {
  return page.data.task.state === "done" && page.data.latest_events?.find(event =>
    event.type === "landing-local" && event.text === page.project?.local_base?.text);
}

export function checkInstructions(task) {
  if (!task.check_steps?.length) return "";
  const watch = task.watch_for?.length ? `<h3>Also watch for</h3><ul>${task.watch_for.map(item => `<li>${esc(item)}</li>`).join("")}</ul>` : "";
  return `<div class="prose"><ol>${task.check_steps.map(step => `<li>${md(step)}</li>`).join("")}</ol>${watch}</div>`;
}

export function turnCopy(task, { stop, reason, mergeTitle, hasTarget, pictureStop } = {}) {
  if (task.state === "stuck") return {
    title: mergeTitle || "Stopped and needs you",
    why: mergeTitle ? task.merge_review?.checks?.passed?.length > 0 && "The proposed merge passed its checks." : stop?.reason || reason,
    todo: task.stop_advice ?? (mergeTitle ? "Open Merge review to check the result and choose how to land it."
      : stop?.explanation?.replace("See the check statuses below.", "Open the current step to see its checks.") || "Choose the next step below."),
  };
  if (task.state === "decision") return {
    title: "Your decision is needed", why: stop?.reason || reason,
    todo: task.stop_advice ?? (pictureStop ? stop.explanation : "Choose an option below or answer in your own words."),
  };
  if (task.state === "questions") return {
    title: "Questions for you", why: "Foreman needs a little more detail before it can continue.",
    todo: "Answer each question, then select Send answers.",
  };
  if (task.kind === "research") return {
    title: "Research ready for you", why: "The report is ready to read.",
    todo: "Read the short answer below, then close this research or ask a follow-up.",
  };
  if (task.feature_work?.action === "try") return {
    title: "Try the feature", why: "The combined feature is ready for you to try.",
    todo: hasTarget ? "Choose a target below. When you finish, open More to close this Try it." : "Set up a Try it target in Project settings to run the feature.",
  };
  return {
    title: "Ready for you to check", why: "The work is ready for your review.",
    todo: task.feature_work ? "Check the result, then accept it when you are ready." : "Check the result, then accept it or request changes.",
  };
}

export function actionArea({ title, why, todo, lead = "", body = "", actions = "", more = "", turn = false }) {
  return `<section class="card stack action-area"${turn ? " data-turn" : ""}>
    <h2>${esc(title)}</h2>${why ? `<div class="prose">${md(why)}</div>` : ""}${todo ? `<p class="hint">${esc(todo)}</p>` : ""}
    ${lead}${actions || more ? `<div class="action-bar">${actions}${more ? `<details class="adv action-more"><summary>More</summary>${more}</details>` : ""}</div>` : ""}
    ${body}
  </section>`;
}

let barObserver, observedBar;
export function sizeActionBar(root) {
  const bar = root.querySelector(".action-area[data-turn] .action-bar");
  if (bar === observedBar) return;
  barObserver?.disconnect();
  observedBar = bar;
  if (!bar) return;
  barObserver = new ResizeObserver(() => {
    document.body.style.setProperty("--action-h", getComputedStyle(bar).position === "fixed" ? bar.offsetHeight + "px" : "0px");
  });
  barObserver.observe(bar, { box: "border-box" });
}
