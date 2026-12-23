import { modelCards } from "./model-recommendation.js";
import { esc, friendlyTime, md } from "./view-helpers.js";
import { snoozed, snoozeControls } from "./needs-row.js";

function noticeHistory(notices, esc) {
  if (!notices.length) return "";
  const sorted = [...notices].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const rows = items => `<ul class="rows">${items.map(n => `<li><details class="adv" data-key="${esc(n.id)}">
    <summary>${esc(n.plain?.title ?? n.input.title)} <span class="state">${n.resolved ? "Fixed itself" : n.task ? "Task created" : n.dismissed ? "Dismissed" : "Open"}</span> <time class="hint">${esc(friendlyTime(n.at))}</time></summary>
    <div class="prose">${md(n.input.request)}</div>${n.task ? `<a href="/t/${esc(n.task)}">${esc(n.task)}</a>` : ""}</details></li>`).join("")}</ul>`;
  return `<details class="adv"><summary>Earlier suggestions</summary>${rows(sorted.slice(0, 10))}
    ${sorted.length > 10 ? `<details class="adv"><summary>Show older</summary>${rows(sorted.slice(10))}</details>` : ""}</details>`;
}

function noticeCopy({ input: { title, request, links }, sync, kind, plain }) {
  if (plain) return [plain.title, plain.why];
  if (sync) return [title.replace(/^Update (.+)$/, "$1 has new changes to bring in"), "The feature branch has new changes to bring in."];
  if (title.startsWith("Systemic fix: ")) {
    const count = request.match(/(\d+) events in the last seven local days, compared with (\d+)/);
    return [`Foreman tasks keep hitting: ${title.slice("Systemic fix: ".length)}`, count ? `Foreman saw ${count[1]} events this week and ${count[2]} the week before.` : "Foreman found a recurring problem."];
  }
  if (title.startsWith("Tighten quick-change limits for ")) {
    const count = request.match(/(\d+) of (\d+) quick changes reopened/);
    return [`Quick changes in ${title.slice("Tighten quick-change limits for ".length)} keep reopening`, count ? `${count[1]} of ${count[2]} quick changes reopened on the same problem.` : "Quick changes reopened on the same problem."];
  }
  if (title.endsWith(" tests failed")) {
    const count = request.match(/^not ok \d+/gm)?.length;
    if (count) return [title.replace(/ tests failed$/, ` tests: ${count} failing`), `${count} ${count === 1 ? "test" : "tests"} failed in the full suite.`];
    return [title, "The full test suite reported failures."];
  }
  if (waitsForOwner({ input: { title } })) return [title, "The Foreman update is waiting on the start-up check."];
  if (kind === "review" || (!kind && links?.[0])) return [title, "A reviewer suggested this follow-up."];
  return [title, "Foreman found something to check."];
}

function noticeRow(notice, asleep = false) {
  const [title, reason] = noticeCopy(notice);
  const testFailure = notice.kind ? ["nightly", "pre-release"].includes(notice.kind) : notice.input.title.endsWith(" tests failed");
  const failed = testFailure && waitsForOwner(notice);
  const action = notice.plain?.action ?? (notice.sync ? "Start the update" : "Add to backlog");
  const controls = waitsForOwner(notice) ? "" : snoozeControls(asleep,
    "Hides this suggestion. It returns when the time is up, there is newer evidence, or you press Wake.");
  return `<li class="needs-row" data-key="open-notice-${esc(notice.id)}" data-snooze-notice="${esc(notice.id)}"><div>
    <strong${failed ? ' class="board-failed"' : ""}>${esc(title)}</strong><p class="hint">${esc(reason)}</p>
    ${isNightly(notice) ? `<p class="hint">${failed ? `Failed ${esc(notice.seen ?? 2)} nights in a row` : "First night it has failed. Foreman checks again tonight."}</p>` : ""}
    <div class="hint">Found ${esc(friendlyTime(notice.at))}</div>
    <details class="adv"><summary>Technical detail</summary>${notice.sources?.map(source =>
      `<div><a href="/t/${esc(source.id)}">${esc(source.title)}</a></div>`).join("") ?? ""}<div class="prose">${md(notice.input.request)}</div></details>
    <p class="hint" role="alert"></p></div>
    <div class="snooze-meta">${controls}</div>
    <div class="meta"><button type="button" ${action === "Add to backlog" ? "" : 'class="primary" '}data-create-notice="${esc(notice.id)}">${esc(action)}</button>
    <button type="button" class="quiet" data-dismiss-task-notice="${esc(notice.id)}">Dismiss</button></div></li>`;
}

function isNightly(notice) {
  return notice.kind === "nightly" || (!notice.kind && notice.input.title === "Nightly tests failed");
}

function waitsForOwner(notice) {
  if (isNightly(notice)) return (notice.seen ?? 0) >= 2 || notice.level === "needs-you";
  if (notice.level) return notice.level === "needs-you";
  return notice.sync || [
    "Pre-release tests failed",
    "Foreman could not verify the update",
    "The start-up port is already in use",
    "The executable needed for the start-up check could not be found",
  ].includes(notice.input.title);
}

export const boardOwnerNotices = notices => notices.filter(n => !n.task && !n.dismissed && !n.resolved && waitsForOwner(n));

export function boardNotices(notices, now = Date.now(), models = []) {
  const open = notices.filter(n => !n.task && !n.dismissed && !n.resolved);
  const waiting = boardOwnerNotices(notices);
  const sleeping = open.filter(n => !waitsForOwner(n) && snoozed(n, now));
  const suggestions = open.filter(n => !waitsForOwner(n) && !snoozed(n, now));
  const recent = notices.filter(n => !waitsForOwner(n) && !isNightly(n) &&
    Date.parse(n.dismissed_at ?? n.at) >= now - 30 * 86400000 && Date.parse(n.dismissed_at ?? n.at) <= now);
  const added = recent.filter(n => n.task).length;
  const dismissed = recent.filter(n => n.dismissed && !n.task).length;
  const groups = Map.groupBy(suggestions, n => {
    const linkedReview = !n.kind || n.kind === "review" ? n.input.links?.[0] : undefined;
    const group = !n.kind || n.kind === "review" ? n.group ?? linkedReview : undefined;
    return group ? JSON.stringify([n.project, group]) : n;
  });
  const list = items => items.length ? `<ul class="rows">${items.join("")}</ul>` : "";
  return {
    waiting: list(waiting.map(n => noticeRow(n))),
    suggestions: notices.length || models.length ? `<details class="adv card" data-key="board-suggestions">
      <summary>Suggestions from Foreman${suggestions.length + models.length ? ` <span class="hint">${suggestions.length + models.length}</span>` : ""}</summary>
      ${suggestions.length ? '<p class="hint">Suggested tasks wait for you to add and start them.</p>' : ""}
      ${modelCards(models)}
      ${!suggestions.length && !models.length ? '<p class="empty">No open suggestions.</p>' : ""}
      ${list([...groups].map(([key, items]) => typeof key === "string" && items.length > 1
        ? `<li><details class="adv" data-key="notice-review-${esc(key)}"><summary>${items.length} small follow-ups from the review of ${esc(JSON.parse(key)[1])}</summary>${list(items.map(n => noticeRow(n)))}</details>
          <div class="sub"><div class="actions flush"><button type="button" class="primary" data-create-notice="group/${esc(items[0].id)}">Add all ${items.length} to the backlog as one task</button>
          <button type="button" class="quiet" data-dismiss-task-notice="group/${esc(items[0].id)}">Dismiss all</button></div>
          <p class="hint" role="alert"></p></div></li>`
        : noticeRow(items[0])))}
      ${sleeping.length ? `<details class="adv" data-key="snoozed-suggestions"><summary>Snoozed suggestions: ${sleeping.length}</summary>${list(sleeping.map(n => noticeRow(n, true)))}</details>` : ""}
      ${noticeHistory(notices, esc)}
      <p class="hint">Last 30 days: ${added} added, ${dismissed} dismissed</p></details>` : "",
  };
}
