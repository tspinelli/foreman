export function backlogHtml(backlog, { backlogLimit = 20, batchPicks }, reserved, { esc, hasPlan }) {
  if (!backlog.length) return '<p class="empty">Save tasks here to prioritize and start them later.</p>';
  const rows = backlog.slice(0, backlogLimit).map((task, i) => {
    const id = esc(task.id), title = esc(task.title), inBatch = reserved.has(task.id);
    const canPick = !task.kind && (!hasPlan(task) || task.lane === "fast" && !task.started_at) && !inBatch;
    return `<li data-key="${id}">
      <span class="backlog-handle" draggable="true" aria-hidden="true" title="Drag to reorder">⠿</span>
      ${canPick ? `<input class="backlog-pick" type="checkbox" data-batch-pick="${id}" aria-label="Include ${title} in batch" ${batchPicks.has(task.id) ? "checked" : ""}>` : ""}
      <span class="tnum">${id}</span>
      <a class="t backlog-title" href="/t/${id}" title="${title}">${title}</a>
      <div class="actions">
        <button type="button" class="quiet" data-backlog-move="${i}" data-direction="-1" aria-label="Move ${title} up" title="Move up" ${i === 0 ? "disabled" : ""}>↑</button>
        <button type="button" class="quiet" data-backlog-move="${i}" data-direction="1" aria-label="Move ${title} down" title="Move down" ${i === backlog.length - 1 ? "disabled" : ""}>↓</button>
        <button type="button" class="quiet" data-backlog-start="${id}" ${inBatch ? "disabled" : ""}>${inBatch ? "In a batch" : "Start"}</button>
      </div>
    </li>`;
  });
  return `<p class="hint backlog-hint">Include in the plan</p><ul class="rows backlog-rows">${rows.join("")}</ul>${backlog.length > backlogLimit ? '<button class="quiet" type="button" data-more-backlog>Show more backlog tasks</button>' : ""}`;
}

export function bindBacklog(body, backlog, page, { api, bind }) {
  const moreBacklog = body.querySelector("[data-more-backlog]");
  if (moreBacklog) moreBacklog.onclick = () => { page.backlogLimit = (page.backlogLimit ?? 20) + 20; page.paint(); };
  const list = body.querySelector(".backlog-rows");
  if (!list) return;

  const saveOrder = order => api(`/api/projects/${encodeURIComponent(page.p)}/backlog`, { method: "PUT", body: { order } });
  const update = async action => {
    try { await action(); await page.refresh(); }
    catch (error) { page.error = error.message; page.paint(); }
  };
  list.querySelectorAll("[data-backlog-move], [data-backlog-start]").forEach(button => bind(button, "click", () => {
    button.disabled = true;
    return update(() => {
      if (button.dataset.backlogStart) return api(`/api/tasks/${encodeURIComponent(button.dataset.backlogStart)}`, { method: "PUT", body: { backlog: false } });
      const order = backlog.map(t => t.id), i = Number(button.dataset.backlogMove), j = i + Number(button.dataset.direction);
      [order[i], order[j]] = [order[j], order[i]];
      return saveOrder(order);
    });
  }));

  const dragType = "application/x-foreman-backlog-task";
  bind(list, "dragstart", event => {
    if (!event.target.matches(".backlog-handle")) return;
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData(dragType, event.target.closest("li").dataset.key);
  });
  bind(list, "dragover", event => {
    if (!event.target.closest("li") || !event.dataTransfer.types.includes(dragType)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
  });
  bind(list, "drop", event => {
    const target = event.target.closest("li")?.dataset.key;
    const order = backlog.map(t => t.id);
    const from = order.indexOf(event.dataTransfer.getData(dragType)), to = order.indexOf(target);
    if (from < 0 || to < 0) return;
    event.preventDefault();
    if (from === to) return;
    order.splice(to, 0, order.splice(from, 1)[0]);
    return update(() => saveOrder(order));
  });
}
