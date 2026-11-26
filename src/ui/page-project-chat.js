import { projectName, view, pc, pdot, openChat, refreshOnReconnect, go, render, mountDiff } from "./app.js";
import { esc, api, md } from "./view-helpers.js";

export const projectChat = {
    async load({ p }) {
      this.p = p; this.diffView = null; document.title = "Chat — " + projectName(p);
      view.innerHTML = `<div class="page-head"><p class="crumb"><a class="pchip" style="${pc(p)}" href="/p/${esc(p)}">${pdot(p)}${esc(projectName(p))}</a></p><h1>Chat</h1>
        <p class="lede">Ask about the code, or ask for a small change. Changes stay in a separate copy of the code until you turn them into a task, which then runs the project's checks.</p></div>
        <div id="pc-chat"></div><div id="pc-actions"></div><div id="pc-diff"></div>`;
      this.chat = openChat(document.getElementById("pc-chat"), { scope: "project", id: p, project: p, api, md, title: "Conversation", hint: "Message the agent", onChange: () => this.refresh() });
    },
    async refresh() {
      if (document.hidden) { refreshOnReconnect(); return; }
      let d; try { d = await api(`/api/projects/${encodeURIComponent(this.p)}/chat`); } catch { return; }
      const el = document.getElementById("pc-actions"); if (!el) return;
      el.innerHTML = d.messages.length ? `<div class="card"><h2>Continue this work</h2><div class="actions"><button class="primary" id="pc-task">${d.changes ? "Turn these changes into a task" : "Turn this into a task"}</button><button id="pc-reset">Start a new conversation</button></div><p class="inline-error" id="pc-err" role="alert" hidden></p></div>` : "";
      const fail = (e) => { const er = document.getElementById("pc-err"); er.textContent = e.message; er.hidden = false; };
      document.getElementById("pc-task")?.addEventListener("click", async (e) => { e.target.disabled = true; e.target.textContent = "Creating the task…";
        try { const { task } = await api(`/api/projects/${encodeURIComponent(this.p)}/chat/task`, { method: "POST" }); go(`/t/${task.id}`); } catch (ex) { fail(ex); e.target.disabled = false; e.target.textContent = "Turn this into a task"; } });
      document.getElementById("pc-reset")?.addEventListener("click", async () => { try { await api(`/api/projects/${encodeURIComponent(this.p)}/chat`, { method: "DELETE" }); render(); } catch (ex) { fail(ex); } });
      const host = document.getElementById("pc-diff");
      if (d.changes) { if (this.diffView) this.diffView.reload(); else this.diffView = mountDiff(host, { taskId: "chat:" + this.p, api, url: `/api/projects/${encodeURIComponent(this.p)}/chat/diff` }); }
      else { host.innerHTML = ""; this.diffView = null; }
    },
    paint() {},
  };
