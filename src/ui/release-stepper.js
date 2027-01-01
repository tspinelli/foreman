import { esc } from "./view-helpers.js";

const minutes = ms => Math.round(Math.max(0, ms) / 60000);
export function releaseStepper(progress, running, output, replaced) {
  if (!progress) return "";
  let nextStart = NaN;
  const steps = progress.stages.map(({ name, state, started, duration_ms, expected_ms, step }) => {
    const tone = { done: "good", failed: "bad", "in progress": "info" }[state] || "quiet";
    const start = started ? Date.parse(started) : progress.estimated ? nextStart : NaN;
    nextStart = start + expected_ms;
    let fill = "";
    let timing = "Time not recorded";
    if (state === "not started" && expected_ms > 0) timing = expected_ms < 60000 ? "Usually under a minute" : `Usually about ${minutes(expected_ms)} min`;
    else if (running && state === "in progress" && Number.isFinite(start)) {
      const elapsed = Date.now() - start;
      timing = expected_ms > 0 ? `${minutes(elapsed)} min elapsed. Usually ${expected_ms < 60000 ? "under a minute" : `about ${minutes(expected_ms)} min`}.` : `${minutes(elapsed)} min elapsed`;
      if (expected_ms > 0) fill = ` style="--fill:${Math.max(0, Math.min(100, elapsed / expected_ms * 100))}%"`;
    } else if (duration_ms != null) timing = duration_ms < 60000 ? `Took ${Math.round(duration_ms / 1000)} s` : `Took ${minutes(duration_ms)} min`;
    // A queued first build has replaced === null until its work starts.
    const active = running && replaced === undefined && state === "in progress";
    return `<li${active ? ' class="board-active"' : ""}${fill} title="${esc(step)}"><strong>${esc(name)}</strong> <span class="state tone-${tone}">${esc(state)}</span><div class="hint">${timing}</div></li>`;
  });
  const tail = running ? `<pre class="log" data-log="release-tail" tabindex="0" aria-label="Latest build output">${esc(output?.trimEnd().split("\n").slice(-20).join("\n") || "Waiting for build output…")}</pre>` : "";
  return `<ol class="stage-track release-steps" aria-label="Build steps">${steps.join("")}</ol>${progress.estimated ? '<p class="hint">Current step estimated from elapsed time.</p>' : ""}${tail}`;
}
