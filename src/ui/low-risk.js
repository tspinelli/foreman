import { api, esc } from "./view-helpers.js";
import { confirmAction } from "./confirm-dialog.js";

const taskLink = id => `/t/${encodeURIComponent(id)}`;
const undoStates = new Map();
const undoNote = (state) => state?.error ? `${esc(state.error)} ${state.existing
  ? `<a href="${taskLink(state.existing)}">Open the undo task</a>` : ""}` : "";

export function lowRiskBoard(digest) {
  const groups = [["Today", digest?.today ?? []], ["Yesterday", digest?.yesterday ?? []]];
  const visible = new Set(groups.flatMap(([, rows]) => rows.map(row => row.id)));
  for (const id of undoStates.keys()) if (!visible.has(id)) undoStates.delete(id);
  if (!visible.size) return "";
  return `<details class="adv stack" id="low-risk-digest" data-live><summary>Landed without waiting for you</summary>
    ${groups.filter(([, rows]) => rows.length).map(([day, rows]) => `<section><div class="sec-head"><h3>${day}</h3></div>
      <ul class="rows flat">${rows.map(row => {
        const state = undoStates.get(row.id);
        return `<li data-key="low-risk-${esc(row.id)}">
          <a class="btn quiet" href="${taskLink(row.id)}">${esc(row.title)}</a>
          ${row.undone ? `<a class="hint" href="${taskLink(row.undone)}">Undone by ${esc(row.undone)}</a>`
            : `<button class="quiet" type="button" data-low-risk-undo="${esc(row.id)}"
              aria-label="Undo ${esc(row.title)}" ${state?.busy ? "disabled" : ""}>Undo</button>`}
          <p class="sub">${row.change === row.title ? "" : esc(row.change) + " "}${esc(row.why)}</p>
          <p class="sub" data-low-risk-feedback role="status">${row.undone ? "" : undoNote(state)}</p></li>`;
      }).join("")}</ul></section>`).join("")}</details>`;
}

export function bindLowRiskUndo(host, go) {
  host.onclick = async event => {
    const button = event.target.closest("button[data-low-risk-undo]");
    if (!button) return;
    const id = button.dataset.lowRiskUndo;
    if (undoStates.get(id)?.busy) return;
    const state = { busy: true };
    undoStates.set(id, state);
    button.disabled = true;
    const row = button.closest("li");
    const feedback = row.querySelector("[data-low-risk-feedback]");
    feedback.textContent = "Checking whether this change can be undone…";
    try {
      const preview = await api(`/api/tasks/${encodeURIComponent(id)}/undo`);
      if (!row.isConnected) return;
      if (!preview.allowed) {
        state.error = preview.reason;
        state.existing = preview.existing;
        return;
      }
      button.disabled = false;
      const message = "Foreman makes an undo task that reverts this change and runs the landing checks.";
      const later = preview.later.length ? " Later tasks edited the same files. Open the original task to preview the undo." : "";
      if (!await confirmAction({ action: "Undo this change", message: message + later }, button)) return;
      button.disabled = true;
      feedback.textContent = "Starting the undo…";
      const { task } = await api(`/api/tasks/${encodeURIComponent(id)}/undo`, { method: "POST", action: { control: button, managed: true } });
      if (row.isConnected) go(taskLink(task.id));
    } catch (error) {
      state.error = error.message;
    } finally {
      state.busy = false;
      button.disabled = false;
      feedback.innerHTML = undoNote(state);
    }
  };
}

export const lowRiskSettingsHost = '<section id="low-risk-settings" class="card form"><p class="hint">Loading low-risk landing settings…</p></section>';

export async function mountLowRiskSettings(host, project) {
  try {
    let settings = await api(`/api/projects/${encodeURIComponent(project)}/low-risk`);
    if (!host.isConnected) return;
    const folders = [...new Set([...(settings.available ?? []), ...settings.folders])].sort();
    host.innerHTML = `<h3>Low-risk landing</h3>
      <label class="pick"><input type="checkbox" role="switch" data-low-risk-on aria-describedby="low-risk-hint"> Land low-risk changes without waiting</label>
      <p class="hint" id="low-risk-hint">Foreman can land small code changes after all checks pass. Turn this on and choose the folders eligible for automatic landing.</p>
      <details class="adv"><summary>Folders that hold no screens</summary>
        <p class="hint">Tick folders whose code stays outside screens. Subfolders are included. Choose only folders you know.</p>
        ${settings.available === null ? '<p class="empty">Foreman could not list folders from the project’s base branch. Check the repository in Project settings, then reload.</p>' : ""}
        ${folders.length ? folders.map(folder => `<label class="pick prose"><input type="checkbox" value="${esc(folder)}" data-low-risk-folder> ${esc(folder)}</label>`).join("")
          : settings.available !== null ? '<p class="empty">No folders are available. Add folders to the project’s base branch, then reload.</p>' : ""}
      </details><p class="hint" role="status" hidden></p>`;
    const toggle = host.querySelector("[data-low-risk-on]");
    const choices = [...host.querySelectorAll("[data-low-risk-folder]")];
    const feedback = host.querySelector('[role="status"]');
    const show = () => {
      toggle.checked = settings.on;
      for (const choice of choices) choice.checked = settings.folders.includes(choice.value);
    };
    show();
    host.onchange = async event => {
      const input = event.target;
      const controls = [toggle, ...choices];
      if (!controls.includes(input)) return;
      for (const control of controls) control.disabled = true;
      feedback.hidden = false;
      feedback.textContent = "Saving low-risk settings…";
      try {
        settings = await api(`/api/projects/${encodeURIComponent(project)}/low-risk`, { method: "POST", body: { on: toggle.checked, folders: choices.filter(choice => choice.checked).map(choice => choice.value) } });
        feedback.textContent = "Saved.";
      } catch (error) {
        feedback.textContent = error.message + " Change the selection again to retry.";
      } finally {
        show();
        for (const control of controls) control.disabled = false;
        if (host.isConnected && document.activeElement === document.body) input.focus();
      }
    };
  } catch (error) {
    host.innerHTML = `<p class="empty" role="alert">${esc(error.message)} Reload Project settings to try again.</p>`;
  }
}

const usageQueries = new WeakMap();
export async function loadLowRiskUsage(host, filters) {
  const query = new URLSearchParams(filters);
  query.delete("tz"); query.delete("previousFrom");
  const key = JSON.stringify([query.get("project"), query.get("from")]);
  const last = usageQueries.get(host);
  if (last?.key === key && last.loading) return;
  const request = { key, loading: true };
  usageQueries.set(host, request);
  if (last?.key !== key) host.innerHTML = '<p class="hint" role="status">Counting low-risk landings…</p>';
  try {
    const { projects } = await api(`/api/low-risk?${query}`);
    if (!host.isConnected || usageQueries.get(host) !== request) return;
    const rows = projects.map(item => `<li><strong class="t">${esc(item.name)}</strong>
      <span>${item.landings} landed, ${item.undone} undone, ${item.fixed_again} fixed again within 14 days, ${item.unknown} unknown</span></li>`);
    const landings = projects.reduce((count, item) => count + item.landings, 0);
    host.previousElementSibling.textContent = `Low-risk landings (${landings} landed in this period)`;
    host.innerHTML = landings ? `<ul class="rows flat cols">${rows.join("")}</ul>
      <p class="hint">Fixed again counts later tasks that edited lines from these landings. Unknown means Foreman could not finish checking a landing.</p>`
      : '<p class="empty">No low-risk landings in this period. Choose a longer period or another project to check earlier landings.</p>';
  } catch (error) {
    if (host.isConnected && usageQueries.get(host) === request) host.innerHTML = `<p class="empty" role="alert">${esc(error.message)} Reload Usage to try again.</p>`;
  } finally { request.loading = false; }
}

export const lowRiskTask = task => task.state === "done" && task.low_risk && task.landed_commit
  ? `<p class="hint"><strong>Landed without waiting for you: low risk</strong><br>${esc(task.low_risk.why)}</p>` : "";
