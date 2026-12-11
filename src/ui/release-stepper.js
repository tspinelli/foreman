import { esc } from "./view-helpers.js";

const minutes = ms => Math.round(Math.max(0, ms) / 60000);
export function releaseStepper(progress, running, output) {
  if (!progress) return "";
  const steps = progress.stages.map(({ name, state, started, duration_ms, expected_ms, step }) => {
    const tone = { done: "good", failed: "bad", "in progress": "info" }[state] || "quiet";
    let timing = "Time not recorded";
    if (state === "not started") timing = `Usually about ${minutes(expected_ms)} min`;
    else if (running && state === "in progress" && started)
      timing = `${minutes(Date.now() - Date.parse(started))} of about ${minutes(expected_ms)} min`;
    else if (duration_ms != null) timing = duration_ms < 60000 ? `Took ${Math.round(duration_ms / 1000)} s` : `Took ${minutes(duration_ms)} min`;
    return `<li title="${esc(step)}"><strong>${esc(name)}</strong> <span class="state tone-${tone}">${esc(state)}</span><div class="hint">${timing}</div></li>`;
  });
  const tail = running ? `<pre class="log" data-log="release-tail" tabindex="0" aria-label="Latest build output">${esc(output?.trimEnd().split("\n").slice(-20).join("\n") || "Waiting for build output…")}</pre>` : "";
  return `<ol class="stage-track release-steps" aria-label="Build steps">${steps.join("")}</ol>${progress.estimated ? '<p class="hint">Current step estimated from elapsed time.</p>' : ""}${tail}`;
}
