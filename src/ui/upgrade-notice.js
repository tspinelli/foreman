import { api, esc, friendlyTime } from "./view-helpers.js";

export function upgradeNotices(updates) {
  const rows = updates?.agents || {};
  return Object.entries(rows).filter(([, row]) => row.state === "failed").map(([agent, row]) => {
    const name = agent === "claude" ? "Claude" : "Codex";
    const other = agent === "claude" ? "codex" : "claude";
    const fallback = other === "claude" ? "Claude" : "Codex";
    const since = friendlyTime(row.failed_since || row.at);
    const routing = rows[other]?.state === "failed" ? "Both providers are paused." : `Plans and reviews use ${fallback} when it is available.`;
    return `<div class="card notice tone-wait"><span>${name} is paused since ${esc(since)} after an upgrade check failed. ${routing}</span>
      ${row.rollback ? `<span>Rollback command <code>${esc(row.rollback)}</code></span>` : ""}
      ${updates.enabled ? `<button type="button" class="quiet" data-upgrade-test="${esc(agent)}">Test again</button>` : ""}
      <span role="status" class="hint"></span></div>`;
  }).join("");
}

export async function testUpgrade(button) {
  if (button.disabled) return;
  const status = button.parentElement.querySelector('[role="status"]');
  button.disabled = true;
  status.textContent = "Checking subscription access…";
  try {
    const result = await api("/api/cli-updates/test", { method: "POST", body: { agent: button.dataset.upgradeTest } });
    const row = result.agents?.[button.dataset.upgradeTest];
    if (row?.state !== "failed") button.parentElement.remove();
    else status.textContent = row.error || row.message;
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
}
