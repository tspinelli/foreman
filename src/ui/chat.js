import { confirmAction } from "./confirm-dialog.js";
import { suggestionList } from "./suggested-tasks.js";
import { fallbackTitle, fitText, imagePreview } from "./ui-helpers.js";
export { imagePreview } from "./ui-helpers.js";

// Conversations with agents: on a task (steer it while it runs, or ask about a plan or result)
// and per project. Messages arrive live through the board's event stream.

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const SUGGEST = { "change-plan": "Ask for changes", "request-changes": "Ask for changes", retry: "Try again with this note" };
const mounted = new Set();

// Called by the board for every `chat` event from the server.
export function chatEvent(data) { for (const m of mounted) if (m.scope === data.scope && m.id === data.id) m.receive(data.message); }

export function isOpen(scope, id) { return [...mounted].some((m) => m.scope === scope && m.id === id && m.current() && m.host.isConnected && !m.host.closest?.("details:not([open]), details[hidden]")); }

export function mountChat(host, { scope, id, project, api, title, hint, md, canStart = () => false, stuckContext, onAmend, onSuggest, onChange, onSeen, onConvert, patch = (el, html) => { el.innerHTML = html; } }) {
  const base = scope === "task" ? `/api/tasks/${encodeURIComponent(id)}/chat` : `/api/projects/${encodeURIComponent(id)}/chat`;
  // Another page may leave a message ready to send here (for example a failed release's output).
  let handed = ""; try { const k = "foreman-chat-draft-" + scope + "-" + id; handed = sessionStorage.getItem(k) || ""; sessionStorage.removeItem(k); } catch {}
  const state = { messages: null, error: null, sending: false, draft: handed, files: [], applying: null, conversations: [], earlier: null, switching: false, changes: false };
  const self = { scope, id, host, receive, current: () => !state.earlier };

  const pending = [];
  let fresh = null, jump = null, freshTimer, disposed = false;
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
    if (message.reply_to && !state.messages.some(m => m.id === message.reply_to)) return;
    if (disposed) return;
    const i = state.messages.findIndex((m) => m.id === message.id);
    const reply = message.role === "agent" && message.state === "answered" && (i < 0 || state.messages[i].state !== "answered");
    const nearBottom = innerHeight + scrollY >= document.body.scrollHeight - 120;
    if (reply && !state.earlier) {
      fresh = message.id; jump = message.id;
      clearTimeout(freshTimer); freshTimer = setTimeout(() => { fresh = null; host.querySelectorAll(".fresh").forEach((el) => el.classList.remove("fresh")); }, 4000);
    }
    if (i >= 0) state.messages[i] = message; else state.messages.push(message);
    paint();
    if (!state.earlier && i >= 0 && message.suggestions?.some(createsTask)) {
      const element = [...host.querySelectorAll("[data-reply]")].find(el => el.dataset.reply === message.id);
      element?.querySelector("foreman-suggestions")?.reload();
    }
    if (reply && !state.earlier && nearBottom) jumpToReply(false);
    if (message.role === "agent") onChange?.(undefined, !!state.earlier);
  }
  async function load() {
    try {
      const d = await api(base);
      if (disposed) return;
      state.messages = d.messages || [];
      state.conversations = d.conversations || [];
      state.changes = d.changes;
      state.error = null;
      onChange?.(d, !!state.earlier);
    } catch (e) { state.error = e.message; }
    if (disposed) return;
    paint();
    if (state.messages) for (const message of pending.splice(0)) receive(message);
    if (host.isConnected && !state.earlier) onSeen?.(scope, id, state.messages);
  }
  async function switchConversation(choice, trigger) {
    if (state.switching || state.sending || state.applying || host.querySelector("foreman-suggestions[aria-busy=true]")) return;
    if (choice === "new" && scope === "project" && state.changes &&
      !(await confirmAction({ action: "Start new conversation", message: "Unconverted code changes are discarded for good, which cannot be undone, but your messages are saved." }, trigger))) return;
    state.switching = true; state.error = null; paint();
    try {
      if (choice === "new") {
        await api(base, { method: "DELETE", action: { control: trigger, managed: true } });
        state.earlier = null; jump = null;
        await load();
      } else if (choice === "current") {
        state.earlier = null;
        await load();
      } else {
        const { messages } = await api(`${base}/earlier/${encodeURIComponent(choice)}`, { method: "GET", action: { control: trigger, managed: true } });
        state.earlier = { id: choice, messages };
        onChange?.(undefined, true);
        jump = null;
      }
    } catch (e) { state.error = e.message; }
    state.switching = false;
    if (disposed) return;
    paint();
    host.querySelector(state.earlier ? "[data-conversation-title]" : "textarea")?.focus();
  }
  async function send(control) {
    const text = state.draft.trim(); if ((!text && !state.files.length) || state.sending || state.switching || state.earlier) return;
    state.sending = true; state.error = null; host.querySelector("textarea").disabled = true; paint();
    try {
      const { message } = await api(base, { method: "POST", action: { control, managed: true }, body: { text, attachments: state.files.map(({ name, base64 }) => ({ name, base64 })) } });
      state.draft = ""; const field = host.querySelector("textarea"); field.value = ""; fitText(field); state.files = [];
      if (!state.messages?.some(m => m.id === message.id)) receive(message);
    }
    catch (e) { state.error = e.message; }
    state.sending = false; paint(); host.querySelector("textarea")?.focus();
  }
  let readingFiles = 0;
  async function addFiles(files) {
    readingFiles++;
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
    finally { readingFiles--; }
    paint();
  }
  function stuckAddition() {
    const context = stuckContext?.();
    if (!context) return "Added to this task.";
    const { task, actions } = context;
    const note = actions.find(a => a.key === "retry-note");
    if (note && !task.landing && !task.check_merge && !task.merge_review && !task.feature_work && !task.kind) {
      return `Added. Press ${note.label} and ask the coder to use the added text.`;
    }
    const next = actions.find(a => a.key === "retry") || actions.find(a => a.primary && a.key !== "cancel");
    if (!next) return "Added. Press New task from this to request the work separately.";
    return `Added. Press ${next.label} to continue. The agent will read it the next time it works on this task.`;
  }
  function amendButton(item, attributes) {
    if (item.amended || item.done) {
      const line = {
        requested: "Changes queued. Follow progress above.",
        running: "Added. The agent will read it at its next step.",
        planning: "Added. The agent will read it at its next step.",
        checking: "Added. The agent will read it next time it works on this task.",
        'plan-ready': "Added. The agent will read it when work starts after approval.",
        stuck: item.amended === "stuck" && stuckAddition(),
        decision: "Added. Choose an option above or press Answer in my own words.",
        questions: "Added. Answer the questions above to continue.",
      }[item.amended] || (["queued", "inbox"].includes(item.amended) ? "Added. The agent will read it when work starts." : "Added to this task.");
      return `<p class="hint" role="status">${esc(line)}</p>`;
    }
    const start = canStart();
    return `<button type="button" class="quiet" ${attributes} ${state.applying ? 'disabled' : ''} data-start="${start}">${start ? "Add and start work" : "Add to this task"}</button>`;
  }
  const labels = { 'project-setting': 'Apply project setting', setting: 'Apply setting', rule: 'Apply rule', skill: 'Apply skill', agent: 'Apply agent' };
  const copyBlock = (label, value, empty) => !value ? `<p class="hint">${empty}</p>` : `<p>${label}</p><div class="prose"><pre class="log"><code>${esc(value)}</code></pre></div><button type="button" class="quiet" data-copy="${esc(value)}">Copy ${label.toLowerCase()}</button>`;
  function suggestionCard(s, message, index) {
    if (s.type === "script-change") return `<div class="card stack"><p class="hint">Edit this file on your Mac. No task can change it.</p>${copyBlock("File path", s.file)}
      <details class="adv" open><summary>Suggested change</summary>${copyBlock("Old lines", s.old, "Insert the new lines without removing anything.")}${copyBlock("New lines", s.new, "Remove the old lines without adding anything.")}</details></div>`;
    if (s.type === "amend") return `<div class="card"><p>${esc(s.text)}</p>${amendButton(s, `data-apply="${esc(message.id)}" data-index="${index}"`)}</div>`;
    const summary = s.title || s.text || s.name || JSON.stringify(s.changes);
    return `<div class="card"><p>${esc(summary)}</p>${s.content ? `<details class="adv"><summary>Proposed content</summary><pre>${esc(s.content)}</pre></details>` : ''}${s.done ? `<p class="hint">Done${s.done !== 'Done' ? `: <a class="tnum" href="/t/${encodeURIComponent(s.done)}">${esc(s.done)}</a>` : ''}</p>` : `<button type="button" class="quiet" data-apply="${esc(message.id)}" data-index="${index}" ${state.applying ? 'disabled' : ''}>${esc(labels[s.type] || 'Apply')}</button>`}</div>`;
  }
  const createsTask = s => s.type === "task" || s.type === "research";
  function archivedSuggestions(message) {
    const suggestions = (message.suggestions || []).filter(createsTask);
    return suggestions.length ? `<ul class="rows">${suggestions.map(s => `<li>${esc(s.title)}${s.done ? ` (created as <a href="/t/${encodeURIComponent(s.done)}">${esc(s.done)}</a>)` : ""}</li>`).join("")}</ul>` : "";
  }
  function receipt(message, replies) {
    if (message.role !== "you") return "";
    const pending = !state.earlier && !replies.has(message.id) && (message.state === "sent" || message.state === "waiting");
    const working = pending && (message.state === "sent" || message.waiting_reason === "Answering now.");
    const text = pending ? `Received. ${message.waiting_reason || "Waiting for the worker to start."}`
      : !replies.has(message.id) && message.state === "answered" ? "Received. Your message was saved."
      : "Received.";
    return `<p class="hint chat-receipt${working ? " working" : ""}" role="status">${esc(text)}</p>`;
  }
  function conversationSide(list) {
    const created = [...new Set(list.flatMap(m => (m.suggestions || []).filter(s => createsTask(s) && s.done).map(s => s.done)))];
    const pendingTask = scope === "task" && state.messages?.some(m => m.role === "you" && ["sent", "waiting"].includes(m.state));
    const disabled = state.switching || state.sending || state.applying;
    return `<aside class="chat-side stack" aria-label="Conversation controls">
      <section class="card stack"><h3>What this conversation can do</h3>
        <p class="hint">${scope === "project" ? "Foreman can read the project’s main code and make small changes in its own copy." : "Foreman can read this task’s plan, changes and results. Use the task’s controls to change the work."}</p>
        <p class="hint">${created.length ? `Tasks created so far ${created.map(id => `<a href="/t/${encodeURIComponent(id)}">${esc(id)}</a>`).join(", ")}` : "No tasks have been created in this conversation yet."}</p>
        ${onConvert && !state.earlier && list.some(m => m.role === "you") ? `<button type="button" class="quiet" data-convert ${disabled ? "disabled" : ""}>${state.changes ? "Turn these changes into a task" : "Turn this into a task"}</button>` : ""}
        <button type="button" class="quiet" data-conversation="new" ${disabled || pendingTask || !state.messages?.length ? "disabled" : ""}>Start a new conversation</button>
        <p class="hint">${pendingTask ? "Wait for Foreman to finish before starting fresh." : "Starting fresh saves the current messages under Earlier conversations."}</p>
      </section>
      <details class="adv card" data-key="earlier-conversations"><summary>Earlier conversations</summary>
        ${state.conversations.length ? `<ul class="rows"><li><button type="button" class="quiet" data-conversation="current" aria-pressed="${!state.earlier}" ${disabled ? "disabled" : ""}>Current conversation</button></li>
          ${state.conversations.map(c => `<li><button type="button" class="quiet" data-conversation="${esc(c.id)}" aria-pressed="${state.earlier?.id === c.id}" ${disabled ? "disabled" : ""}>${esc(c.title)}</button><time class="hint" datetime="${esc(c.t)}">${esc(new Date(c.t).toLocaleDateString())}</time></li>`).join("")}</ul>`
          : `<p class="empty">Earlier conversations will appear here after you start a new one.</p>`}
      </details>
    </aside>`;
  }
  function paint() {
    const previous = host.querySelector("textarea");
    const hadFocus = previous && previous === document.activeElement;
    const selection = hadFocus ? [document.activeElement.selectionStart, document.activeElement.selectionEnd, document.activeElement.scrollTop] : null;
    const list = state.earlier?.messages || state.messages || [];
    const replies = new Set(list.filter(m => m.role === "agent").map(m => m.reply_to));
    const currentTitle = typeof title === "function" ? title() : title;
    patch(host, `<section class="chat-layout"><section class="chat"><div class="sec-head"><h2 tabindex="-1" data-conversation-title>${esc(state.earlier ? "Earlier conversation" : currentTitle)}</h2></div>
      <div class="chat-body">
        ${list.length ? `<ol class="chat-log">${list.map((m) => `<li tabindex="-1" data-reply="${esc(m.id)}" class="${m.role === "you" ? "me" : "agent"}${fresh === m.id ? " fresh" : ""}"><div class="who"><span>${m.role === "you" ? "You" : "Foreman"}</span>${m.source === "telegram" ? "<span>from Telegram</span>" : ""}<time datetime="${esc(m.t)}">${esc(clock(m.t))}</time></div>
          <div class="prose">${m.role === "agent" && md ? md(m.text) : `<p>${esc(m.text)}</p>`}</div>
          ${m.attachments?.length ? `<div class="attachments">${m.attachments.map(a => imagePreview(a.url, a.name)).join('')}</div>` : ''}
          ${receipt(m, replies)}
          ${state.earlier ? (m.suggestions || []).filter(s => s.type === "script-change").map(suggestionCard).join("") : ""}
          ${state.earlier ? archivedSuggestions(m) : `
          ${(m.suggestions || []).map((s, i) => createsTask(s) ? "" : suggestionCard(s, m, i)).join('')}
          ${m.suggestions?.some(createsTask) ? suggestionList(scope === "task" ? "tasks" : "projects", id, "chat", m.id) : ""}
          ${m.role !== "you" && (scope !== "project" || (m.state !== "failed" && !/^\s*Could not answer\b/i.test(m.text))) ? `<div class="actions compact msg-acts">
            ${m.suggestions?.some(s => s.type === "script-change") ? "" : `<button type="button" class="quiet" data-message="${esc(m.id)}" data-work="task">New task from this</button>`}
            <button type="button" class="quiet" data-message="${esc(m.id)}" data-work="research">Research this</button>
            ${scope === 'task' ? amendButton(m, `data-message="${esc(m.id)}" data-work="amend"`) : ''}</div>` : ""}
          ${m.suggest_action && SUGGEST[m.suggest_action] && onSuggest ? `<div class="actions compact"><button type="button" data-suggest="${esc(m.suggest_action)}" data-text="${esc(list.find((x) => x.id === m.reply_to)?.text || "")}">${SUGGEST[m.suggest_action]}</button></div>` : ""}`}
          ${m.role === "you" && m.state === "failed" ? `<p class="inline-error">Foreman could not answer this message. ${scope === "project" ? "See the reply for details." : "Try sending it again."}</p>` : ""}</li>`).join("")}</ol>` : `<p class="empty">Send a message to start a conversation about this project or task.</p>`}
        ${jump ? `<button type="button" class="chat-jump">New reply</button>` : ""}
        ${state.earlier ? `<p class="hint">This is a saved transcript. Choose Current conversation to send a message.</p>` : `<form class="chat-form card"><label for="chat-${esc(scope)}-text">Message</label><p class="hint" id="chat-${esc(scope)}-hint">${esc(typeof hint === "function" ? hint() : hint)}</p>
          <textarea id="chat-${esc(scope)}-text" rows="2" aria-describedby="chat-${esc(scope)}-hint" ${state.sending || state.switching ? "disabled" : ""}>${esc(state.draft)}</textarea>
          <p><button type="button" class="quiet" data-attach ${state.sending || state.switching ? 'disabled' : ''}>Attach an image</button><input type="file" accept="image/*" multiple hidden ${state.sending || state.switching ? 'disabled' : ''}> or paste or drop one here</p>
          <div class="files">${state.files.map((f, i) => `<span class="thumb">${imagePreview(f.preview, f.label)} <button type="button" class="thumb-remove" data-remove="${i}" ${state.sending || state.switching ? 'disabled' : ''} aria-label="Remove ${esc(f.label)}">×</button></span>`).join('')}</div>
          <div class="actions compact"><button class="primary" ${state.sending || state.switching ? "disabled" : ""}>${state.sending ? "Sending…" : "Send"}</button><span class="hint">⌘ Return to send</span></div>
          </form>`}
          ${state.error ? `<p class="inline-error" role="alert">${esc(state.error)}</p>` : ""}
      </div></section>${conversationSide(list)}</section>`, paint);
    const t = host.querySelector("textarea");
    if (!t) return;
    if (t !== previous || !t.style.height) fitText(t);
    if (hadFocus && previous !== t) { t.focus({ preventScroll: true }); t.setSelectionRange(selection[0], selection[1]); t.scrollTop = selection[2]; }
  }
  host.addEventListener("input", (e) => { if (e.target.tagName === "TEXTAREA") { state.draft = e.target.value; fitText(e.target); } });
  host.addEventListener("submit", (e) => { e.preventDefault(); send(e.submitter); });
  host.addEventListener("keydown", (e) => { if (e.target.closest(".chat-form") && e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(e.target.closest(".chat-form").querySelector("button.primary")); } });
  host.addEventListener("click", (e) => { if (e.target.closest(".chat-jump")) jumpToReply(); const b = e.target.closest("[data-suggest]"); if (b) onSuggest(b.dataset.suggest, b.dataset.text); });

  host.addEventListener('change', e => { if (e.target.type === 'file') addFiles([...e.target.files]); });
  host.addEventListener('paste', e => {
    if (!e.target.closest('.chat-form') || state.sending || state.switching) return;
    const files = [...(e.clipboardData?.files || [])];
    if (!files.length) files.push(...[...(e.clipboardData?.items || [])].filter(i => i.kind === 'file' && i.type.startsWith('image/')).map(i => i.getAsFile()).filter(Boolean));
    if (files.length) { e.preventDefault(); addFiles(files); }
  });
  host.addEventListener('dragover', e => { if (e.target.closest('.chat-form')) e.preventDefault(); });
  host.addEventListener('drop', e => { if (!e.target.closest('.chat-form') || state.sending || state.switching) return; e.preventDefault(); addFiles([...e.dataTransfer.files]); });
  host.addEventListener('click', async e => {
    const conversation = e.target.closest("[data-conversation]");
    if (conversation) { await switchConversation(conversation.dataset.conversation, conversation); return; }
    const convert = e.target.closest("[data-convert]");
    if (convert && onConvert) {
      state.switching = true; state.error = null; paint();
      try { await onConvert(convert); } catch (error) { state.error = error.message; }
      state.switching = false;
      if (!disposed) paint();
      return;
    }
    if (e.target.closest('[data-attach]')) { host.querySelector('input[type=file]').click(); return; }
    const remove = e.target.closest('[data-remove]');
    if (remove) { state.files.splice(Number(remove.dataset.remove), 1); paint(); return; }
    const apply = e.target.closest('[data-apply]'), work = e.target.closest('[data-work]');
    if ((!apply && !work) || state.applying || state.switching || state.earlier) return;
    state.error = null;
    try {
      if (apply || work.dataset.work === "amend") {
        const control = apply || work;
        const start = control.dataset.start === "true";
        state.applying = apply ? apply.dataset.apply : work.dataset.message;
        const body = apply ? (apply.dataset.project ? { project: apply.dataset.project } : {}) : { message: work.dataset.message };
        if (start) body.start = true;
        paint();
        const action = { control, busy: start ? "Sending…" : "Applying…" };
        const result = apply
          ? await api(`${base}/suggestions/${encodeURIComponent(apply.dataset.apply)}/${apply.dataset.index}`, { method: "POST", body, action })
          : await api(`/api/tasks/${encodeURIComponent(id)}/amend`, { method: "POST", body, action });
        receive(result.message);
        if (control.dataset.start !== undefined && !disposed) onAmend?.();
      } else {
        const message = state.messages.find(m => m.id === work.dataset.message);
        const p = project || id;
        sessionStorage.setItem('foreman-new-task-draft-' + p, JSON.stringify({ title: fallbackTitle(message.text), request: message.text, kind: work.dataset.work }));
        location.href = `/p/${encodeURIComponent(p)}`;
      }
    } catch (e) { state.error = e.message; }
    state.applying = null; paint();
  });

  addEventListener("scroll", checkJump, { passive: true });
  mounted.add(self); load();
  return { hasDraft: () => Boolean(state.draft || state.files.length || readingFiles), reload: load, repaint: paint, setChanges: changes => { if (state.changes !== changes) { state.changes = changes; paint(); } }, unmount: () => { disposed = true; mounted.delete(self); clearTimeout(freshTimer); removeEventListener("scroll", checkJump); }, count: () => (state.messages || []).length };
}
