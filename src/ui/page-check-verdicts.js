import { api, esc } from "./view-helpers.js";

const markHint = mark => mark === "real" ? "Marked as a real fault" : mark === "false" ? "Marked as a false alarm" : "Not marked yet";

export function wouldBlockHtml(t) {
  const { would_block, verdicts } = t.page_check;
  if (!would_block.length) return "";
  return `<details class="adv" id="page-check-would-block" open><summary>Would have blocked: ${would_block.length} problem${would_block.length === 1 ? "" : "s"}</summary>
    <p class="hint">These are problems that appeared only after this change. Nothing is blocked while the check is on trial. Mark each one so the trial can be judged.</p>
    <ul class="rows">${would_block.map(item => {
      const split = item.indexOf(": "), mark = verdicts[item];
      return `<li><strong class="sub">${esc(item.slice(0, split))}</strong><span class="sub"><code>${esc(item.slice(split + 2))}</code></span>
        <div class="sub actions" data-problem="${esc(JSON.stringify(item))}"><button class="quiet" data-verdict="real" aria-pressed="${mark === "real"}">Real fault</button>
        <button class="quiet" data-verdict="false" aria-pressed="${mark === "false"}">False alarm</button></div>
        <span class="sub hint" aria-live="polite">${markHint(mark)}</span></li>`;
    }).join("")}</ul></details>`;
}

export function bindVerdicts(t, refresh) {
  document.querySelectorAll("#page-check-would-block [data-problem]").forEach(group => {
    group.onclick = async event => {
      const verdict = event.target.closest("button")?.dataset.verdict;
      if (!verdict) return;
      const item = JSON.parse(group.dataset.problem);
      const buttons = group.querySelectorAll("button");
      for (const button of buttons) button.disabled = true;
      try {
        await api(`/api/tasks/${encodeURIComponent(t.id)}/page-check/verdict`, { method: "POST", body: { item, verdict } });
      } catch (error) {
        group.nextElementSibling.textContent = "Your mark was not saved. " + error.message + " Try again.";
        return;
      } finally {
        for (const button of buttons) button.disabled = false;
      }
      for (const button of buttons) button.setAttribute("aria-pressed", String(button.dataset.verdict === verdict));
      group.nextElementSibling.textContent = markHint(verdict);
      await refresh();
    };
  });
}
