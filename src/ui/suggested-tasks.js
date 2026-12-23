import { stageReceipt } from "./stage-rail.js";

const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const choices = [
  ["ordered", "One after another, in this order"],
  ["parallel", "All at once"],
  ["backlog", "Leave in the backlog"],
];

export function suggestionList(scope, id, kind, key) {
  const path = `/api/${scope}/${encodeURIComponent(id)}/suggested-tasks/${kind}${key ? "/" + encodeURIComponent(key) : ""}`;
  return `<foreman-suggestions data-key="${esc(path)}"><p class="hint" role="status">Loading suggestions…</p></foreman-suggestions>`;
}

export function installSuggestionLists(api, stateWord) {
  customElements.define("foreman-suggestions", class extends HTMLElement {
    rows = [];
    connectedCallback() {
      if (this.bound) return;
      this.bound = true;
      this.addEventListener("click", event => this.choose(event));
      this.addEventListener("dragstart", event => {
        const row = event.target.closest("[draggable=true]");
        if (row) {
          this.dragged = row.dataset.index;
          event.dataTransfer.setData("text/plain", this.dragged);
        }
      });
      this.addEventListener("dragend", () => { this.dragged = undefined; });
      this.addEventListener("dragover", event => {
        if (this.dragged !== undefined && event.target.closest("[draggable=true]")) event.preventDefault();
      });
      this.addEventListener("drop", event => {
        const row = event.target.closest("[draggable=true]");
        if (!row || this.dragged === undefined) return;
        event.preventDefault();
        this.move(this.dragged, row.dataset.index);
        this.dragged = undefined;
      });
      this.load();
    }

    reload() {
      if (!this.busy) void this.load();
    }

    get path() { return this.dataset?.key; }

    async load() {
      try {
        this.data = await api(this.path);
        this.rows = this.data.rows;
        this.paint();
      } catch (error) {
        this.innerHTML = `<p class="hint" role="alert">${esc(error.message)} <button type="button" class="quiet" data-reload>Try loading again</button></p>`;
      }
    }

    paint() {
      const { project, source_project, feature_name, features, suggestion_note, pending } = this.data;
      const together = this.rows.filter(row => !row.alternative && !row.task);
      const batch = !pending && together.length >= 2;
      const actionClass = this.path?.includes("/suggested-tasks/chat/") ? "quiet" : "primary";
      const ordered = together.some(row => row.order_reason || row.after?.length);
      const flat = this.path.endsWith("/suggested-tasks/research");
      this.innerHTML = `${suggestion_note ? `<p class="hint">${esc(suggestion_note)}</p>` : ""}<ul class="rows${flat ? " flat" : ""}">${this.rows.map(row => {
        const position = together.indexOf(row);
        const draggable = batch && position >= 0;
        const destination = row.project && row.project !== source_project;
        const earlier = row.after?.map(index => this.rows.find(r => r.index === index)).filter(Boolean) || [];
        const guidance = `
          ${row.alternative ? '<p class="hint">Alternative. Pick one option.</p>' : ""}
          ${earlier.length && !row.task ? `<p class="hint">When making this task individually, create ${esc(earlier.map(r => r.title).join(", "))} first.</p>` : ""}
          ${destination ? `<p class="hint"><span class="actions flush"><span>Suggested project: ${esc(row.project)}</span>${row.reason ? `<span>${esc(row.reason)}</span>` : ""}</span></p>` : ""}
        `;
        const context = `
          ${row.order_reason ? `<p class="hint"><span class="actions flush"><span>Agent’s order</span><span>${esc(row.order_reason)}</span></span></p>` : ""}
          ${row.size ? `<p class="hint"><span class="actions flush"><span>${esc(row.size[0].toUpperCase() + row.size.slice(1))}</span>${row.finding ? `<span>Finding ${esc(row.finding)}</span>` : ""}</span></p>` : ""}
        `;
        return `<li class="${flat ? "" : "card "}suggestion-row" data-index="${row.index}" ${draggable ? 'draggable="true"' : ""}>
          <div>
            <strong>${esc(row.title)}</strong>
            ${guidance}${flat ? "" : context}
          <details class="adv"><summary>${row.evidence ? "Finding and task details" : "Task details"}</summary>
            ${row.evidence ? `<p><strong>${esc(row.evidence.title)}</strong><br>${esc(row.evidence.detail)}</p>` : ""}<p>${esc(row.request)}</p>${flat ? context : ""}</details>
          </div>
          <div class="actions compact">
            ${row.task ? this.result(row.task) : `<button type="button" class="quiet" ${pending ? "disabled" : ""} data-single ${row.project ? `data-project="${esc(row.project)}"` : ""}>Make this a task</button>${destination ? `<button type="button" class="quiet" ${pending ? "disabled" : ""} data-single data-project="${esc(source_project)}">Make in ${esc(source_project)}</button>` : ""}`}
            ${draggable ? `<span class="actions flush"><button type="button" class="quiet" data-move="-1" aria-label="Move ${esc(row.title)} up" ${position === 0 ? "disabled" : ""}>Move up</button>
              <button type="button" class="quiet" data-move="1" aria-label="Move ${esc(row.title)} down" ${position === together.length - 1 ? "disabled" : ""}>Move down</button></span>` : ""}
          </div>
        </li>`;
      }).join("")}</ul>
      ${batch ? `<p class="hint">Drag rows or use Move up and Move down to set the order. The tasks will land in ${esc(project)}.</p>
        <div class="actions compact suggestion-options">
          <label>Run them <select data-mode>${choices.map(([value, label]) => `<option value="${value}" ${value === (this.mode ?? (ordered ? "ordered" : "parallel")) ? "selected" : ""}>${label}</option>`).join("")}</select></label>
          <label>Land on <select data-feature><option value="">Project base</option>${features.map(f => `<option value="${esc(f.branch)}">${esc(f.name)}</option>`).join("")}${feature_name ? `<option value="new">A new feature: ${esc(feature_name)}</option>` : ""}</select></label>
          <button type="button" class="${actionClass}" data-batch>Make all ${together.length} tasks</button>
        </div><p class="hint">Queued coding tasks will ask you to approve their plans before coding starts.</p>` : ""}
      ${pending ? `<p class="hint">Making this set was interrupted. Finish making it to keep the chosen order and destination.</p><button type="button" class="${actionClass}" data-resume>Finish making the tasks</button>` : ""}
      <p class="hint" role="status" data-status></p>`;
      if (batch && this.feature !== undefined) this.querySelector("[data-feature]").value = this.feature;
    }

    result(task) {
      const state = task.backlog ? "In the backlog" : stateWord(task);
      return `<span class="hint actions flush" data-created="${esc(task.id)}"><a href="/t/${encodeURIComponent(task.id)}">${esc(task.id)}</a>${task.position ? `<span>${task.position} of ${task.total}</span>` : ""}${this.path?.includes("/suggested-tasks/chat/") ? stageReceipt(task, state, esc) : `<span data-created-state>${esc(state)}</span>`}</span>`;
    }

    async updateState(id) {
      if (!this.rows.some(row => row.task?.id === id)) return;
      try {
        const { task } = await api(`/api/tasks/${encodeURIComponent(id)}?summary=related`);
        for (const row of this.rows.filter(row => row.task?.id === id)) Object.assign(row.task, task);
        const status = [...this.querySelectorAll("[data-created]")].find(el => el.dataset.created === id)?.querySelector("[data-created-state]");
        if (status) {
          const state = task.backlog ? "In the backlog" : stateWord(task);
          if (status.dataset.stageState) status.outerHTML = stageReceipt(task, state, esc);
          else status.textContent = state;
        }
      } catch {}
    }

    move(from, to, direction) {
      if (this.busy || from === to) return;
      const eligible = this.rows.filter(row => !row.alternative && !row.task).map(row => row.index);
      const target = to === undefined ? eligible[eligible.indexOf(Number(from)) + direction] : Number(to);
      if (!eligible.includes(target)) return;
      this.mode = this.querySelector("[data-mode]").value;
      this.feature = this.querySelector("[data-feature]").value;
      const oldIndex = this.rows.findIndex(row => row.index === Number(from));
      const newIndex = this.rows.findIndex(row => row.index === target);
      this.rows.splice(newIndex, 0, this.rows.splice(oldIndex, 1)[0]);
      this.paint();
      if (direction) {
        const row = this.querySelector(`[data-index="${from}"]`);
        (row.querySelector(`[data-move="${direction}"]:enabled`) || row.querySelector("[data-move]:enabled"))?.focus();
      }
    }

    async choose(event) {
      const button = event.target.closest("button");
      if (!button || this.busy) return;
      if (button.hasAttribute("data-reload")) return this.load();
      const index = button.closest("[data-index]")?.dataset.index;
      if (button.dataset.move) return this.move(index, undefined, Number(button.dataset.move));
      const resume = button.hasAttribute("data-resume");
      const batch = resume || button.hasAttribute("data-batch");
      if (!batch && !button.hasAttribute("data-single")) return;
      const indexes = batch ? this.rows.filter(row => !row.alternative && !row.task).map(row => row.index) : [Number(index)];
      const body = { indexes, revision: this.data.revision, ...(resume ? this.data.pending : {}) };
      if (batch && !resume) {
        body.mode = this.querySelector("[data-mode]").value;
        const feature = this.querySelector("[data-feature]").value;
        if (feature === "new") body.new_feature = this.data.feature_name;
        else body.feature = feature;
      }
      let path = this.path;
      if (!batch && path.includes("/suggested-tasks/chat/")) {
        path = path.replace("/suggested-tasks/chat/", "/chat/suggestions/") + "/" + index;
        body.project = button.dataset.project;
      }
      if (path.endsWith("/suggested-tasks/options")) {
        path = path.replace("/suggested-tasks/options", "/option-task");
        body.index = Number(index);
      }
      const controls = [...this.querySelectorAll("button:enabled, select:enabled")];
      this.busy = true;
      this.setAttribute("aria-busy", "true");
      controls.forEach(control => { control.disabled = true; });
      const status = this.querySelector("[data-status]");
      status.textContent = "Making tasks…";
      try {
        const result = await api(path, { method: "POST", body });
        for (const made of result.rows || [{ index: Number(index), task: result.task }]) {
          const { task } = made;
          this.rows.find(row => row.index === made.index).task = task;
          void this.updateState(task.id);
        }
        this.data.pending = undefined;
        this.paint();
        const first = this.querySelector(`[data-created="${result.tasks?.[0]?.id || result.task.id}"] a`);
        first?.focus();
        this.querySelector("[data-status]").textContent = batch ? "Tasks created." : "Task created.";
      } catch (error) {
        status.textContent = error.message;
        controls.forEach(control => { control.disabled = false; });
        button.focus();
      } finally { this.busy = false; this.removeAttribute("aria-busy"); }
    }
  });
}

export function refreshSuggestionState(id) {
  document.querySelectorAll("foreman-suggestions").forEach(list => list.updateState(id));
}
