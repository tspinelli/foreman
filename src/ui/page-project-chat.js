import { projectName, view, pc, pdot, openChat, refreshOnReconnect, go, mountDiff } from "./app.js";
import { esc, api, md } from "./view-helpers.js";

export const projectChat = {
  async load({ p }) {
    document.title = "Chat — " + projectName(p);
    view.innerHTML = `<div class="page-head"><p class="crumb"><a class="pchip" style="${pc(p)}" href="/p/${esc(p)}">${pdot(p)}${esc(projectName(p))}</a></p><h1>Chat</h1></div>
      <div id="pc-chat"></div><div id="pc-diff"></div>`;
    const base = `/api/projects/${encodeURIComponent(p)}/chat`;
    const host = document.getElementById("pc-diff");
    let diffView, latest = 0;
    this.chat = openChat(document.getElementById("pc-chat"), {
      scope: "project", id: p, project: p, api, md, title: "Conversation",
      hint: "Ask about the project or describe a small change.",
      onConvert: async control => {
        const { task } = await api(`${base}/task`, { method: "POST", action: { control, managed: true } });
        if (host.isConnected) go(`/t/${task.id}`);
      },
      onChange: async (data, earlier) => {
        const request = ++latest;
        host.hidden = earlier;
        if (earlier) return;
        if (document.hidden) { refreshOnReconnect(); return; }
        try { data ??= await api(base); } catch { return; }
        if (!host.isConnected || request !== latest) return;
        this.chat.setChanges(data.changes);
        if (data.changes) {
          if (diffView) diffView.reload();
          else diffView = mountDiff(host, { taskId: "chat:" + p, api, url: `${base}/diff` });
        } else {
          host.innerHTML = "";
          diffView = null;
        }
      },
    });
  },
  paint() {},
};
