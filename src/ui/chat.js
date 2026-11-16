// Conversations with agents: on a task (steer it while it runs, or ask about a plan or result)
// and per project. Messages arrive live through the board's event stream.

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clock = (iso) => new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const SUGGEST = { "change-plan": "Change the plan with this", "request-changes": "Request these changes", retry: "Try again with this note" };
const mounted = new Set();

// Called by the board for every `chat` event from the server.
export function chatEvent(data) { for (const m of mounted) if (m.scope === data.scope && m.id === data.id) m.receive(data.message); }

export function isOpen(scope, id) { return [...mounted].some((m) => m.scope === scope && m.id === id && m.host.isConnected); }

export function mountChat(host, { scope, id, api, title, hint, md, onSuggest, onChange, onSeen }) {
  const base = scope === "task" ? `/api/tasks/${encodeURIComponent(id)}/chat` : `/api/projects/${encodeURIComponent(id)}/chat`;
  // Another page may leave a message ready to send here (for example a failed release's output).
  let handed = ""; try { const k = "foreman-chat-draft-" + scope + "-" + id; handed = sessionStorage.getItem(k) || ""; sessionStorage.removeItem(k); } catch {}
  const state = { messages: null, error: null, sending: false, draft: handed };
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
    const text = state.draft.trim(); if (!text || state.sending) return;
    state.sending = true; state.error = null; paint();
    try { const { message } = await api(base, { method: "POST", body: { text } }); state.draft = ""; receive(message); }
    catch (e) { state.error = e.message; }
    state.sending = false; paint(); host.querySelector("textarea")?.focus();
  }
  function paint() {
    const hadFocus = host.contains(document.activeElement) && document.activeElement.tagName === "TEXTAREA";
    const list = state.messages || [];
    const last = list.at(-1), waiting = last && last.role === "you" && (last.state === "sent" || last.state === "waiting");
    host.innerHTML = `<section class="chat card"><div class="sec-head"><h2>${esc(typeof title === "function" ? title() : title)}</h2></div>
      <div class="chat-body">
        ${list.length ? `<ol class="chat-log">${list.map((m) => `<li tabindex="-1" data-reply="${esc(m.id)}" class="${m.role === "you" ? "me" : "agent"}${fresh === m.id ? " fresh" : ""}"><div class="who"><span>${m.role === "you" ? "You" : "Agent"}</span><time>${esc(clock(m.t))}</time></div>
          <div class="prose">${m.role === "agent" && md ? md(m.text) : `<p>${esc(m.text)}</p>`}</div>
          ${m.state === "failed" ? `<p class="inline-error">This message didn't go through.</p>` : ""}
          ${m.suggest_action && SUGGEST[m.suggest_action] && onSuggest ? `<div class="actions compact"><button type="button" data-suggest="${esc(m.suggest_action)}" data-text="${esc(list.find((x) => x.id === m.reply_to)?.text || "")}">${SUGGEST[m.suggest_action]}</button></div>` : ""}</li>`).join("")}
          ${waiting ? `<li class="agent"><div class="who">Agent</div><p class="soft">${esc(last.waiting_reason || "Working on a reply…")}</p></li>` : ""}</ol>` : `<p class="empty">Send a message to start a conversation about this project or task.</p>`}
        ${jump ? `<button type="button" class="chat-jump">New reply</button>` : ""}
        <form class="chat-form"><label class="soft" for="chat-${esc(scope)}-text">${esc(typeof hint === "function" ? hint() : hint)}</label>
          <textarea id="chat-${esc(scope)}-text" rows="2" ${state.sending ? "disabled" : ""}>${esc(state.draft)}</textarea>
          <div class="actions compact"><button class="primary" ${state.sending ? "disabled" : ""}>${state.sending ? "Sending…" : "Send"}</button><span class="hint">⌘ Return to send</span></div>
          ${state.error ? `<p class="inline-error" role="alert">${esc(state.error)}</p>` : ""}</form>
      </div></section>`;
    if (hadFocus) { const t = host.querySelector("textarea"); t.focus(); t.setSelectionRange(t.value.length, t.value.length); }
  }
  host.addEventListener("input", (e) => { if (e.target.tagName === "TEXTAREA") state.draft = e.target.value; });
  host.addEventListener("submit", (e) => { e.preventDefault(); send(); });
  host.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); } });
  host.addEventListener("click", (e) => { if (e.target.closest(".chat-jump")) jumpToReply(); const b = e.target.closest("[data-suggest]"); if (b) onSuggest(b.dataset.suggest, b.dataset.text); });

  addEventListener("scroll", checkJump, { passive: true });
  mounted.add(self); load();
  return { reload: load, repaint: paint, unmount: () => { mounted.delete(self); clearTimeout(freshTimer); removeEventListener("scroll", checkJump); }, count: () => (state.messages || []).length };
}
