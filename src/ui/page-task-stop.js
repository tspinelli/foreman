// A refresh verb followed in the same sentence by visual-test pictures or picture baselines, never plain "screenshots" or "unit snapshots".
const PICTURES_TASK = /\b(?:refresh|updat|regenerat|re-?record|retak)\w*(?:\s+[^\s.;:!?]+){0,6}?\s+(?:visual(?:[- ](?:tests?|regression|baseline))?[- ](?:pictures|screenshots|snapshots|images|baselines?)|(?:screenshot|snapshot|picture|image)[- ]baselines?|baseline[- ](?:pictures|screenshots|snapshots|images))\b/i;

export function picturesTask(text) {
  return PICTURES_TASK.test(text);
}

export function picturesStep(command) {
  const run = command || "the project's visual tests with their update option";
  return `Refreshing visual-test pictures is your step. Agents are not allowed to run the picture generator, so a task for it stops and waits for you. Run ${run} in your own copy of the project, check the new pictures, then commit them.`;
}

export function taskStop(task, recommendation, status) {
  if (!["stuck", "decision"].includes(task.state)) return null;
  const failed = task.gates?.find(check => check.status === "failed");
  const detail = failed?.detail?.split("\n").find(line => line.trim())?.trim();
  const summary = status.split("\n")[0];
  const setup = /This check cannot pass on the base either:/i.test(status);
  const reason = setup || summary.length <= 160 ? summary : summary.slice(0, 157).trimEnd() + "…";
  const explanation = task.state === "decision"
    ? "Foreman paused until you choose how to continue."
    : failed ? `${failed.name} did not pass${failed.rounds ? ` after ${failed.rounds} fix ${failed.rounds === 1 ? "attempt" : "attempts"}` : ""}. ${detail && !summary.includes(detail) && detail.length <= 160 ? detail : "See the check statuses below."}`
      : "Foreman stopped here and needs you to choose what happens next.";
  return { reason, explanation, recommendation, setup, fullReason: reason !== status ? status : "",
    hint: (action, esc) => task.state === "decision" ? "" : stopActionHint(action, recommendation, esc) };
}

function stopActionHint(action, recommendation, esc) {
  if (!action) return '<p class="hint">No recommendation yet. Choose the next step based on the reason and checks above.</p>';
  return `<p class="hint"><strong>${esc(action.label)} is recommended.</strong> Foreman got back to Ready or Done after this choice in ${recommendation.recovered} of the last ${recommendation.total} similar stops.</p>`;
}
