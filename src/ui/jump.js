const pages = [
  { label: "Board", href: "/" }, { label: "Usage", href: "/usage" },
  { label: "Settings", href: "/settings" }, { label: "Machine", href: "/machine" },
  { label: "Set up Foreman", href: "/setup" },
];

export function normTaskId(value) {
  const match = value.match(/^\s*([a-z0-9]+)-0*(\d{1,4})\s*$/i);
  return match && Number(match[2]) > 0 ? match[1].toLowerCase() + "-" + match[2].padStart(4, "0") : null;
}

export function jumpItems(query, tasks, destinations = pages) {
  const q = query.trim().toLowerCase(), id = normTaskId(q);
  const exact = tasks.find(t => t.id === id);
  const number = /^\d{1,4}$/.test(q) && "-" + q.padStart(4, "0");
  const matches = q ? tasks.filter(t => t !== exact && (t.id.includes(q) || t.title.toLowerCase().includes(q))) : [];
  if (number) matches.sort((a, b) => Number(b.id.endsWith(number)) - Number(a.id.endsWith(number)));
  const results = (exact ? [exact, ...matches.slice(0, 6)] : matches.slice(0, 6))
    .map(t => ({ label: t.id + " " + t.title, href: "/t/" + encodeURIComponent(t.id) }));
  if (id && !exact) results.unshift({ label: "Open task " + id, href: "/t/" + encodeURIComponent(id) });
  return [...results, ...destinations.filter(p => p.label.toLowerCase().includes(q)),
    { label: "See all results", href: "/search?q=" + encodeURIComponent(query.trim()) }];
}

export function installJump({ go, api, esc, projectName }) {
  const dialog = document.getElementById("jump"), opener = document.getElementById("jump-open");
  const input = dialog.querySelector("input"), list = document.getElementById("jump-list");
  const hint = document.getElementById("jump-hint"), retry = document.getElementById("jump-retry");
  let tasks, loadingTasks, taskError = "", knowledgeError = "", knowledge = [], searching = false;
  let rows = [], active = 0, selected, timer, revision = 0;

  function highlight(index, scroll = false) {
    list.children[active]?.setAttribute("aria-selected", "false");
    active = index;
    const option = list.children[index];
    option.setAttribute("aria-selected", "true");
    input.setAttribute("aria-activedescendant", option.id);
    if (scroll) option.scrollIntoView({ block: "nearest" });
  }
  function paint() {
    rows = jumpItems(input.value, tasks || []);
    rows.splice(-1, 0, ...knowledge);
    list.innerHTML = rows.map((row, i) => `<div role="option" id="jump-row-${i}" data-index="${i}" aria-selected="false">${esc(row.label)}</div>`).join("");
    highlight(Math.max(0, rows.findIndex(row => row.href === selected)));
    hint.textContent = taskError || knowledgeError || (!input.value.trim() ? "Type a task number, a title or a few words"
      : searching || loadingTasks ? "Searching…" : rows.length === 1 ? "Nothing matched. Press Enter to search all notes." : "Use the arrow keys to choose and Enter to open.");
    retry.hidden = !(taskError || knowledgeError);
  }
  async function loadTasks() {
    if (loadingTasks) return;
    loadingTasks = true;
    taskError = "";
    try { tasks = (await api("/api/tasks")).tasks; }
    catch (error) { taskError = error.message; }
    finally { loadingTasks = false; if (dialog.open) paint(); }
  }
  function search() {
    const q = input.value.trim(), request = ++revision;
    clearTimeout(timer);
    knowledge = [];
    knowledgeError = "";
    selected = undefined;
    searching = Boolean(q);
    paint();
    if (!q) return;
    timer = setTimeout(async () => {
      try {
        const { groups } = await api("/api/knowledge?q=" + encodeURIComponent(q));
        if (revision !== request) return;
        knowledge = Object.values(groups).flat().sort((a, b) => b.score - a.score).slice(0, 5)
          .map(item => ({ label: item.heading + ", " + projectName(item.project), href: item.href }));
      } catch (error) { if (revision === request) knowledgeError = error.message; }
      if (revision === request) { searching = false; paint(); }
    }, 200);
  }
  function open() {
    if (dialog.open) return;
    input.value = "";
    dialog.showModal();
    input.focus();
    loadTasks();
    search();
  }
  function choose(index) {
    dialog.close();
    go(rows[index].href);
  }
  opener.onclick = open;
  retry.onclick = () => { loadTasks(); input.focus(); search(); };
  dialog.onclose = () => { clearTimeout(timer); revision++; };
  dialog.oncancel = event => { event.preventDefault(); dialog.close(); opener.focus(); };
  document.addEventListener("keydown", event => {
    if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "k" || event.target.isContentEditable
      || event.target.closest?.("input, textarea, select")) return;
    event.preventDefault();
    open();
  });
  input.oninput = search;
  input.onkeydown = event => {
    if (event.isComposing) return;
    if (event.key === "Enter") { event.preventDefault(); choose(active); }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const index = (active + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
    selected = rows[index].href;
    highlight(index, true);
  };
  list.onclick = event => {
    const option = event.target.closest("[data-index]");
    if (option) choose(Number(option.dataset.index));
  };
}
