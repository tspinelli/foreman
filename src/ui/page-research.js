import { actionArea, ownerTurn, turnCopy } from "./action-area.js";
import { taskFeatureControls, taskFeatureName, taskFeatureStatus } from "./features.js";
import { runningActionRow, stageRail, stopDetails, taskHeading } from "./stage-rail.js";
import { suggestionList } from "./suggested-tasks.js";
import { researchTeamCard, waitingTeamField } from "./team.js";
import { deepReviewLabel } from "./view-helpers.js";

export { wireTeamChoice } from "./team.js";

export function researchPage(page, {
  esc, md, trail, projectName, categoryControls, trialBadge, statusSentence, stateClass,
  agentNote, actionsHtml, backlogControls, taskLinks, taskEditor, imagePreview, tnum, stateWord, activity = page.data.latest_activity, live, stop, howTo = "",
}) {
  const { task: t } = page.data;
  const report = t.research?.report;
  const answer = report ? reportAnswer(report, esc) : "";
  const featureName = taskFeatureName(page.data);
  const turn = ownerTurn(t);
  const areaNotes = turn ? [] : null;
  const reason = statusSentence(t);
  const sideActions = actionsHtml(t, { stagePart: "side", areaNotes, stop });
  const actions = actionsHtml(t, { stagePart: "main", areaNotes, stop, move: page.featureMove });
  const copy = report && t.state === "ready"
    ? { title: "The short answer", lead: answer + '<p class="hint">Close this research when you’re done reading, or ask a follow-up.</p>' }
    : turnCopy(t, { stop, reason });
  const progress = stageRail(t, page.selectedStage, {
    esc, activity, live, reason, stop, compact: turn, runningActions: () => runningActionRow(t, backlogControls, sideActions),
    controls: turn ? "" : agentNote(t) + actions, side: turn ? "" : backlogControls(t) + sideActions,
  });
  const extra = (t.jira_key ? `<span>${esc(t.jira_key)}</span>` : "") + (t.deep_review ? `<span>${esc(deepReviewLabel(t))}</span>` : "");
  return `${taskHeading(t, trail([`/p/${t.project}`, projectName(t.project)]), { esc, projectName, featureName, stateWord, stateClass }, extra)}
    ${turn ? progress + actionArea({ ...copy, turn, body: agentNote(t) + stopDetails(t, stop, esc) + areaNotes.join(""), actions, more: backlogControls(t) + sideActions }) + howTo : ""}
    ${report && (!turn || t.state !== "ready") ? `<section class="card stack"><h2>The short answer</h2>${answer}</section>` : ""}
    ${researchTeamCard(t)}${waitingTeamField(t)}
    ${report?.verdicts ? verdictCard(report.verdicts, esc) : ""}
    ${turn ? "" : progress || `<div class="card stack"><p>${esc(reason)}</p>${agentNote(t)}${actionsHtml(t, { move: page.featureMove })}${backlogControls(t)}</div>`}
    ${turn ? "" : howTo}
    ${report ? reportDetails(t, report, { esc, md }) : ""}
    ${taskFeatureStatus(t, page.featureMove, esc)}${taskFeatureControls(page.data, esc, page.featureMove)}
    <details class="adv card" id="research-question"><summary>Your question and details</summary><div class="prose">${md(t.request) || `<p class="soft">No details were given.</p>`}</div>
          ${featureName ? `<p class="hint">Part of ${esc(featureName)}.</p>` : ""}${categoryControls}${trialBadge}
          ${taskLinks(t)}${taskEditor(t)}
          ${t.attachments?.length ? `<div class="attachments">${t.attachments.map((a) => /\.(png|jpe?g|gif|webp|avif|svg|ico)$/i.test(a.name) ? imagePreview(a.url, a.name) : `<a href="${esc(a.url)}" target="_blank" rel="noopener noreferrer">${esc(a.name)}</a>`).join("")}</div>` : ""}</details>
    ${(t.research?.created || []).length ? `<section class="card"><h2>Tasks from this research</h2><ul>${t.research.created.map(id => { const child = page.children?.find(c => c.id === id); return `<li><a href="/t/${esc(id)}">${tnum(id)}${esc(child?.title || "Task")}</a>, ${esc(child ? stateWord(child) : "Loading")}</li>`; }).join("")}</ul></section>` : ""}`;
}

function verdictCard(verdicts, esc) {
  return `<section class="card stack"><h2>Second opinion verdicts</h2>
    ${verdicts.length ? `<ul class="rows research-findings">${verdicts.map(v => `<li><div class="prose">
      <strong>Item</strong> ${esc(v.item)}<br>
      <strong>Verdict</strong> ${esc(v.verdict)}<br>
      <strong>Why</strong> ${esc(v.reason)}
    </div></li>`).join("")}</ul>` : '<p class="empty">The first report had no findings or proposals to check.</p>'}
  </section>`;
}

function reportAnswer(report, esc) {
  return `<p class="research-answer">${esc(report.short_answer)}</p>
    ${report.confidence ? `<p class="hint"><strong>Confidence:</strong> ${esc(report.confidence.level)}. ${esc(report.confidence.basis)}</p>`
      : '<p class="hint">This report did not record a confidence rating.</p>'}
  `;
}

function reportDetails(task, report, { esc, md }) {
  const canCreate = task.research.note && ["ready", "done"].includes(task.state);
  const unpaired = report.findings.filter((_, i) => !canCreate || !report.proposals.some(p => p.finding === i + 1));
  const sources = report.findings.flatMap(f => f.sources);
  const full = (task.result || "").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
    .replace(/^## Sources\r?\n[\s\S]*?(?=^## |$(?![\s\S]))/gm, "");
  return `<section class="card stack"><h2>What to do about it</h2>
    ${!report.proposals.length ? '<p class="empty">This report suggests no tasks to create.</p>'
      : canCreate ? suggestionList("tasks", task.id, "research")
        : '<p class="hint">Open the full report to read its suggested tasks.</p>'}
    ${unpaired.length ? `<ul class="rows research-findings">${unpaired.map(f => `<li><details class="adv"><summary><h3>${esc(f.title)}</h3></summary><p class="prose">${esc(f.detail)}</p></details></li>`).join("")}</ul>` : ""}
  </section>
  <section class="card stack"><h2>How it was found</h2>
    ${report.method ? `<p>${esc(report.method)}</p>` : '<p class="hint">This report did not record its method. See the full report for the evidence and reasoning.</p>'}
    ${task.research.note ? `<p><a href="/p/${encodeURIComponent(task.project)}/notes/${encodeURIComponent(task.research.note)}">Read the full report</a></p>` : ""}
    ${full ? `<details class="adv" id="research-full-report"><summary>Read the report on this page</summary><div class="prose">${md(full).replaceAll('rel="noopener"', 'rel="noopener noreferrer"')}</div></details>` : ""}
    ${report.flags.map(flag => `<p class="hint">${esc(flag)}</p>`).join("")}
    <details class="adv" id="research-looked-at"><summary>Looked at</summary>
      ${report.looked_at?.length || sources.length ? `<ul>
        ${report.looked_at?.map(item => `<li>${esc(item)}</li>`).join("") || ""}
        ${sources.map(s => `<li>${s.url && /^https?:\/\//.test(s.url) ? `<a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">${esc(s.title)}</a> (accessed ${esc(s.accessed)})` : `<code>${esc(s.path)}</code>`}</li>`).join("")}
      </ul>` : '<p class="empty">This report did not list any sources.</p>'}
    </details>
  </section>`;
}
