// Conversations with agents: on a task (steer it while it runs, or ask about a plan or result)
// and per project. Messages arrive live through the board's event stream.

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const SUGGEST = { "change-plan": "Change the plan with this", "request-changes": "Request these changes", retry: "Try again with this note" };
const mounted = new Set();

export function imagePreview(url, name) {
  return `<button type="button" class="image-preview" data-image-preview title="View at original size" aria-label="View ${esc(name)} at original size"><img loading="lazy" src="${esc(url)}" alt="${esc(name)}"></button>`;
}

export function fitText(t) {
  t.style.height = 'auto';
  t.style.height = `${t.scrollHeight + t.offsetHeight - t.clientHeight}px`;
}

// Called by the board for every `chat` event from the server.
export function chatEvent(data) { for (const m of mounted) if (m.scope === data.scope && m.id === data.id) m.receive(data.message); }

export function isOpen(scope, id) { return [...mounted].some((m) => m.scope === scope && m.id === id && m.host.isConnected && !m.host.closest?.("details:not([open]), details[hidden]")); }

export function mountChat(host, { scope, id, project, api, title, hint, md, onSuggest, onChange, onSeen, patch = (el, html) => { el.innerHTML = html; } }) {
  const base = scope === "task" ? `/api/tasks/${encodeURIComponent(id)}/chat` : `/api/projects/${encodeURIComponent(id)}/chat`;
  // Another page may leave a message ready to send here (for example a failed release's output).
  let handed = ""; try { const k = "foreman-chat-draft-" + scope + "-" + id; handed = sessionStorage.getItem(k) || ""; sessionStorage.removeItem(k); } catch {}
  const state = { messages: null, error: null, sending: false, draft: handed, files: [], applying: null };
  const self = { scope, id, host, receive };

  const pending = [];
  let fresh = null, jump = null, freshTimer;
  const target = () => [...host.querySelectorAll("[data-reply]")].find((el) => el.dataset.reply === jump);
  function jumpToReply(focus = true) {
    const el = target();
    el?.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
    if (focus) el?.focus({ preventScroll: true }); jump = null; host.querySelector(".chat-jump")?.remove();
  }
  function checkJump() {
    const el = target(), rect = el?.getBoundingClientRect();
    if (rect && rect.top >= 0 && rect.top < innerHeight) { jump = null; host.querySelector(".chat-jump")?.remove(); }
  }
  function receive(message) {
    if (!state.messages) { pending.push(message); return; }
    const i = state.messages.findIndex((m) => m.id === message.id);
    const reply = message.role === "agent" && message.state === "answered" && (i < 0 || state.messages[i].state !== "answered");
    const nearBottom = innerHeight + scrollY >= document.body.scrollHeight - 120;
    if (reply) {
      fresh = message.id; jump = message.id;
      clearTimeout(freshTimer); freshTimer = setTimeout(() => { fresh = null; host.querySelectorAll(".fresh").forEach((el) => el.classList.remove("fresh")); }, 4000);
    }
    if (i >= 0) state.messages[i] = message; else state.messages.push(message);
    paint(); if (reply && nearBottom) jumpToReply(false); if (message.role === "agent") onChange?.();
  }
  async function load() {
    try { const d = await api(base); state.messages = d.messages || []; state.error = null; onChange?.(d); } catch (e) { state.error = e.message; }
    paint();
    if (state.messages) for (const message of pending.splice(0)) receive(message);
    if (host.isConnected) onSeen?.(scope, id, state.messages);
  }
  async function send() {
    const text = state.draft.trim(); if ((!text && !state.files.length) || state.sending) return;
    state.sending = true; state.error = null; host.querySelector("textarea").disabled = true; paint();
    try { const { message } = await api(base, { method: "POST", body: { text, attachments: state.files.map(({ name, base64 }) => ({ name, base64 })) } }); state.draft = ""; const field = host.querySelector("textarea"); field.value = ""; fitText(field); state.files = []; receive(message); }
    catch (e) { state.error = e.message; }
    state.sending = false; paint(); host.querySelector("textarea")?.focus();
  }
  async function addFiles(files) {
    try {
      for (const file of files) {
        if (!/\.(png|jpe?g|gif|webp)$/i.test(file.name || 'pasted.png')) throw new Error('Choose PNG, JPEG, GIF or WebP images.');
        if (state.files.length >= 5) throw new Error('Attach at most 5 images.');
        if (file.size > 10 * 1024 * 1024) throw new Error('Each image must be 10 MB or smaller.');
        const preview = await new Promise((ok, fail) => { const reader = new FileReader(); reader.onload = () => ok(String(reader.result)); reader.onerror = () => fail(new Error('Could not read the image.')); reader.readAsDataURL(file); });
        const label = file.name || 'pasted.png';
        state.files.push({ name: `chat-${Date.now().toString(36)}-${state.files.length}-${label.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120)}`, base64: preview.split(',')[1], preview, label });
      }
    } catch (e) { state.error = e.message; }
    paint();
  }
  const labels = { task: 'Create task', research: 'Start research', amend: 'Add to this task', 'project-setting': 'Apply project setting', setting: 'Apply setting', rule: 'Apply rule', skill: 'Apply skill', agent: 'Apply agent' };
  function suggestionCard(s, message, index) {
    const summary = s.title || s.text || s.name || JSON.stringify(s.changes);
    const current = project || id, createsTask = s.type === 'task' || s.type === 'research';
    const elsewhere = createsTask && s.project && s.project !== current;
    const destination = createsTask ? elsewhere ? `<p class="hint">Belongs in <b>${esc(s.project)}</b>${s.reason ? `: ${esc(s.reason)}` : ''}</p>` : `<p class="hint">Destination: ${esc(current)}</p>` : '';
    const dependencies = (s.after || []).map(n => {
      const earlier = message.suggestions[n];
      const title = esc(earlier.title || `earlier suggestion ${n + 1}`);
      if (!earlier.done) return `<p class="hint">Create “${title}” first so this task can start after it.</p>`;
      return earlier.done === 'Done' ? '' : `<p class="hint">Starts after “${title}”</p>`;
    }).join('');
    const choices = elsewhere ? `<button type="button" class="primary" data-apply="${esc(message.id)}" data-index="${index}" data-project="${esc(s.project)}" ${state.applying ? 'disabled' : ''}>Create in ${esc(s.project)}</button> <button type="button" class="quiet" data-apply="${esc(message.id)}" data-index="${index}" data-project="${esc(current)}" ${state.applying ? 'disabled' : ''}>Keep in ${esc(current)}</button>` : `<button type="button" class="primary" data-apply="${esc(message.id)}" data-index="${index}" ${state.applying ? 'disabled' : ''}>${esc(labels[s.type] || 'Apply')}</button>`;
    return `<div class="card"><p>${esc(summary)}</p>${s.content ? `<details class="adv"><summary>Proposed content</summary><pre>${esc(s.content)}</pre></details>` : ''}${s.request ? `<p>${esc(s.request)}</p>` : ''}${dependencies}${s.done ? `<p class="hint">Done${s.done !== 'Done' ? `: <a class="tnum" href="/t/${encodeURIComponent(s.done)}">${esc(s.done)}</a>` : ''}</p>` : `${destination}${choices}`}</div>`;
  }
  function paint() {
    const previous = host.querySelector("textarea");
    const hadFocus = previous && previous === document.activeElement;
    const selection = hadFocus ? [document.activeElement.selectionStart, document.activeElement.selectionEnd, document.activeElement.scrollTop] : null;
    const list = state.messages || [];
    const last = list.at(-1), waiting = last && last.role === "you" && (last.state === "sent" || last.state === "waiting");
    patch(host, `<section class="chat card"><div class="sec-head"><h2>${esc(typeof title === "function" ? title() : title)}</h2></div>
      <div class="chat-body">
        ${list.length ? `<ol class="chat-log">${list.map((m) => `<li tabindex="-1" data-reply="${esc(m.id)}" class="${m.role === "you" ? "me" : "agent"}${fresh === m.id ? " fresh" : ""}"><div class="who"><span>${m.role === "you" ? "You" : "Agent"}</span><time>${esc(clock(m.t))}</time></div>
          <div class="prose">${m.role === "agent" && md ? md(m.text) : `<p>${esc(m.text)}</p>`}</div>
          ${m.attachments?.length ? `<div class="attachments">${m.attachments.map(a => imagePreview(a.url, a.name)).join('')}</div>` : ''}
          ${(m.suggestions || []).map((s, i) => suggestionCard(s, m, i)).join('')}
          <div class="actions compact"><button type="button" class="quiet" data-message="${esc(m.id)}" data-work="task">New task from this</button><button type="button" class="quiet" data-message="${esc(m.id)}" data-work="research">Research this</button>${scope === 'task' ? `<button type="button" class="quiet" data-message="${esc(m.id)}" data-work="amend">Add to this task</button>` : ''}</div>
          ${m.state === "failed" ? `<p class="inline-error">This message didn't go through.</p>` : ""}
          ${m.suggest_action && SUGGEST[m.suggest_action] && onSuggest ? `<div class="actions compact"><button type="button" data-suggest="${esc(m.suggest_action)}" data-text="${esc(list.find((x) => x.id === m.reply_to)?.text || "")}">${SUGGEST[m.suggest_action]}</button></div>` : ""}</li>`).join("")}
          ${waiting ? `<li class="agent"><div class="who">Agent</div><p class="soft">${esc(last.waiting_reason || "Working on a reply…")}</p></li>` : ""}</ol>` : `<p class="empty">Send a message to start a conversation about this project or task.</p>`}
        ${jump ? `<button type="button" class="chat-jump">New reply</button>` : ""}
        <form class="chat-form"><label class="soft" for="chat-${esc(scope)}-text">${esc(typeof hint === "function" ? hint() : hint)}</label>
          <textarea id="chat-${esc(scope)}-text" rows="2" ${state.sending ? "disabled" : ""}>${esc(state.draft)}</textarea>
          <p><button type="button" class="quiet" data-attach ${state.sending ? 'disabled' : ''}>Attach an image</button><input type="file" accept="image/*" multiple hidden ${state.sending ? 'disabled' : ''}> or paste or drop one here</p>
          <div class="files">${state.files.map((f, i) => `<span class="thumb">${imagePreview(f.preview, f.label)} <button type="button" class="thumb-remove" data-remove="${i}" ${state.sending ? 'disabled' : ''} aria-label="Remove ${esc(f.label)}">×</button></span>`).join('')}</div>
          <div class="actions compact"><button class="primary" ${state.sending ? "disabled" : ""}>${state.sending ? "Sending…" : "Send"}</button><span class="hint">⌘ Return to send</span></div>
          ${state.error ? `<p class="inline-error" role="alert">${esc(state.error)}</p>` : ""}</form>
      </div></section>`, paint);
    const t = host.querySelector("textarea");
    if (!t) return;
    if (t !== previous || !t.style.height) fitText(t);
    if (hadFocus && previous !== t) { t.focus({ preventScroll: true }); t.setSelectionRange(selection[0], selection[1]); t.scrollTop = selection[2]; }
  }
  host.addEventListener("input", (e) => { if (e.target.tagName === "TEXTAREA") { state.draft = e.target.value; fitText(e.target); } });
  host.addEventListener("submit", (e) => { e.preventDefault(); send(); });
  host.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); } });
  host.addEventListener("click", (e) => { if (e.target.closest(".chat-jump")) jumpToReply(); const b = e.target.closest("[data-suggest]"); if (b) onSuggest(b.dataset.suggest, b.dataset.text); });

  host.addEventListener('change', e => { if (e.target.type === 'file') addFiles([...e.target.files]); });
  host.addEventListener('paste', e => {
    if (!e.target.closest('.chat-form') || state.sending) return;
    const files = [...(e.clipboardData?.files || [])];
    if (!files.length) files.push(...[...(e.clipboardData?.items || [])].filter(i => i.kind === 'file' && i.type.startsWith('image/')).map(i => i.getAsFile()).filter(Boolean));
    if (files.length) { e.preventDefault(); addFiles(files); }
  });
  host.addEventListener('dragover', e => { if (e.target.closest('.chat-form')) e.preventDefault(); });
  host.addEventListener('drop', e => { if (!e.target.closest('.chat-form') || state.sending) return; e.preventDefault(); addFiles([...e.dataTransfer.files]); });
  host.addEventListener('click', async e => {
    if (e.target.closest('[data-attach]')) { host.querySelector('input[type=file]').click(); return; }
    const remove = e.target.closest('[data-remove]');
    if (remove) { state.files.splice(Number(remove.dataset.remove), 1); paint(); return; }
    const apply = e.target.closest('[data-apply]'), work = e.target.closest('[data-work]');
    if (!apply && !work) return;
    state.error = null;
    try {
      if (apply) {
        state.applying = apply.dataset.apply; paint();
        const result = await api(`${base}/suggestions/${encodeURIComponent(apply.dataset.apply)}/${apply.dataset.index}`, { method: 'POST', body: apply.dataset.project ? { project: apply.dataset.project } : {} }); receive(result.message); onChange?.();
      } else {
        const message = state.messages.find(m => m.id === work.dataset.message);
        if (work.dataset.work === 'amend') { await api(`/api/tasks/${encodeURIComponent(id)}/amend`, { method: 'POST', body: { text: message.text } }); work.textContent = 'Added'; work.disabled = true; onChange?.(); return; }
        const p = project || id;
        sessionStorage.setItem('foreman-new-task-draft-' + p, JSON.stringify({ title: message.text.split('\n')[0].slice(0, 100), request: message.text, kind: work.dataset.work }));
        location.href = `/p/${encodeURIComponent(p)}`;
      }
    } catch (e) { state.error = e.message; }
    state.applying = null; paint();
  });

  addEventListener("scroll", checkJump, { passive: true });
  mounted.add(self); load();
  return { reload: load, repaint: paint, unmount: () => { mounted.delete(self); clearTimeout(freshTimer); removeEventListener("scroll", checkJump); }, count: () => (state.messages || []).length };
}
