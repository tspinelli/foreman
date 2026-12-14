import { api, esc, tokens } from "./view-helpers.js";

const choices = {
  auto: "Let Foreman decide",
  one: "One agent",
  team: "A team",
};

export function agentsField(id, choice = "auto") {
  return `<label for="${id}">Agents</label>
    <select id="${id}" aria-describedby="${id}-hint">${Object.entries(choices).map(([value, label]) =>
      `<option value="${value}" ${value === choice ? "selected" : ""}>${label}</option>`).join("")}</select>
    <p id="${id}-hint" class="hint">Foreman follows the project setting by default. Choose One agent for a single investigation, or A team to look for separate parts even if teams are off for the project.</p>`;
}

export function projectTeamField(project) {
  return `<label class="pick"><input type="checkbox" id="pf-research-team" role="switch" aria-describedby="pf-research-team-hint" ${project.research_team !== false ? "checked" : ""}> Use teams for broad research</label>
    <p id="pf-research-team-hint" class="hint">Foreman can assign independent parts to up to three agents, then combine their findings in one report. The Agents choice on each research task can override this.</p>`;
}

export function waitingTeamField(task) {
  return !task.team && !task.research?.report && ["inbox", "queued"].includes(task.state)
    ? `<section class="card form">${agentsField("task-team-choice", task.team_choice)}<p id="team-choice-status" class="hint" role="status" hidden></p></section>`
    : "";
}

export function wireTeamChoice(root, task, refresh) {
  const input = root.querySelector("#task-team-choice");
  if (!input) return;
  input.onchange = async () => {
    input.disabled = true;
    try {
      await api(`/api/tasks/${encodeURIComponent(task.id)}/team`, { method: "PUT", body: { team_choice: input.value } });
      await refresh();
    } catch (error) {
      const status = root.querySelector("#team-choice-status");
      if (status) {
        status.textContent = error.message + " Refresh the task to see its current options.";
        status.hidden = false;
      }
      input.value = task.team_choice || "auto";
    } finally { input.disabled = false; }
  };
}

const stateText = {
  starting: "Starting",
  running: "Reading",
  done: "Finished",
  failed: "Could not finish",
  withdrawn: "Not run: no free slot",
  skipped: "Left for the report agent",
};
const duration = ms => ms >= 60_000 ? `${Math.round(ms / 6_000) / 10} min` : `${Math.round(ms / 1000)} sec`;

export function researchTeamCard(task) {
  const team = task.team;
  if (!team) return "";
  const opinion = team.automatic_second_opinion ? " The first report triggered a second opinion because it had a P1 finding or low confidence." : "";
  if (!team.parts.length && team.phase !== "split") return `<p class="hint">${esc(team.reason + opinion)}</p>`;
  const parts = team.parts.map((part, index) => {
    const interrupted = task.state !== "running" && ["starting", "running"].includes(part.state);
    const covered = part.state === "skipped" && team.phase === "finished" && task.research?.report;
    return `<li><strong class="prose">${esc(part.question)}</strong><span class="meta">${interrupted ? "Interrupted" : covered ? "Covered in report" : stateText[part.state]}</span>
      <div class="sub prose">
        <p>${part.areas.map(area => `<code>${esc(area)}</code>`).join(", ")}${part.model ? ` (${esc(part.model)})` : ""}</p>
        ${part.answer ? `<p>${esc(part.answer)}</p>` : ""}
        ${part.findings?.length ? `<details class="adv" id="team-part-${index}"><summary>Findings</summary>
          ${part.findings.map(finding => `<p>${esc(finding)}</p>`).join("")}</details>` : ""}
      </div></li>`;
  }).join("");
  return `<section class="card" id="research-team">
    <div class="sec-head"><h2>Team of agents</h2></div>
    <p class="hint">${esc(team.reason + opinion)}</p>
    ${parts ? `<ol class="rows">${parts}</ol>` : ""}
    ${team.phase === "report" && task.state === "running" ? '<p class="hint">The report agent is checking the evidence and writing the answer.</p>' : ""}
    ${team.phase === "finished" ? `<p class="hint">${tokens(team.tokens_total)} tokens, including ${tokens(team.tokens_overhead)} for splitting and combining. ${duration(team.agent_ms)} of agent time, ${duration(team.elapsed_ms)} elapsed.</p>` : ""}
  </section>`;
}
