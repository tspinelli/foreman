import { esc } from "./view-helpers.js";

const provider = agent => agent === "codex" ? "Codex" : "Claude";

const ruleText = rule => [
  rule.project || "Global",
  rule.category?.replaceAll("-", " "),
  rule.field === "model_rules_small" ? "small tasks" : "",
  rule.step === "execute" ? "code" : rule.step,
].filter(Boolean).join(", ") + `: ${provider(rule.from.agent)} ${rule.from.model}`;

const changeText = change => `${ruleText(change)} to ${provider(change.to.agent)} ${change.to.model}`;

export function modelCards(cards = []) {
  return cards.map(card => `<section class="card prose" data-model-card="${esc(card.id)}">
    <div class="sec-head"><strong>New ${provider(card.agent)} model: ${esc(card.model.name)}</strong></div>
    ${card.purpose ? `<p>${esc(card.purpose)}</p>` : ""}
    ${card.failed ? `<p>Could not get a recommendation. Foreman will not try again for this model. <a href="/settings?section=agents">See ${esc(card.model.name)} in Settings under Agents and models</a> and decide there whether to use it.</p>`
      : `<p>${esc(card.recommendation || "Foreman will research how this model affects your rules.")}</p>`}
    ${card.changes.length ? `<details class="adv" open><summary>Suggested rule changes</summary><ul>${card.changes.map(change => `<li>${esc(changeText(change))}. ${esc(change.why)}</li>`).join("")}</ul></details>` : ""}
    ${card.comparison ? `<details class="adv"><summary>Coding benchmarks and plan limits</summary><p class="prose">${esc(card.comparison)}</p></details>` : ""}
    ${card.sources.length ? `<details class="adv"><summary>Sources</summary><ul>${card.sources.map((url, index) => `<li><a href="${esc(url)}">Source ${index + 1} (${esc(new URL(url).hostname)})</a></li>`).join("")}</ul></details>` : ""}
    ${card.failed ? "" : '<p class="hint">Review and change rules yourself in <a href="/settings?section=agents">Settings under Agents and models</a>.</p>'}
    <p class="hint">Not now hides this card for a day. Dismiss closes it.</p>
    <div class="actions">
      <button type="button" class="quiet" data-model-action="snooze">Not now</button>
      <button type="button" class="quiet" data-model-action="dismiss">Dismiss</button></div>
    <p class="hint" role="status"></p></section>`).join("");
}

export function bindModelCards(root, api, refresh) {
  root.querySelectorAll("[data-model-action]").forEach(button => {
    button.onclick = async () => {
      const card = button.closest("[data-model-card]");
      const buttons = [...card.querySelectorAll("button")];
      const status = card.querySelector('[role="status"]');
      buttons.forEach(control => { control.disabled = true; });
      try {
        await api("/api/models/recommendation", { method: "POST",
          body: { id: card.dataset.modelCard, action: button.dataset.modelAction } });
        await refresh();
      } catch (error) {
        status.textContent = error.message;
        buttons.forEach(control => { control.disabled = false; });
      }
    };
  });
}
