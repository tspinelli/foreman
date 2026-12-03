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
    hint: (action, esc) => stopActionHint(action, recommendation, esc) };
}

function stopActionHint(action, recommendation, esc) {
  if (!action) return '<p class="hint">No recommendation yet. Choose the next step based on the reason and checks above.</p>';
  return `<p class="hint"><strong>${esc(action.label)} is recommended.</strong> Foreman got back to Ready or Done after this choice in ${recommendation.recovered} of the last ${recommendation.total} similar stops.</p>`;
}
