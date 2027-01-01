import { view, trail, setupModule, mountDiff, readProjectFields, loadOverview, go } from "./app.js";
import { projectFields } from "./project-fields.js";
import { api, esc } from "./view-helpers.js";

export const projectNew = {
    async load() {
      document.title = "Add a project — Foreman"; this.check = null;
      view.innerHTML = `<div class="page-head">${trail()}<h1>Add a project</h1>
        <p class="lede">Choose a folder on this Mac or paste an HTTPS or SSH git link. Foreman works in its own copies and leaves your checkout alone.</p></div>
        <form class="form project-form" id="pf" autocomplete="off">
          <div class="card form"><div><label for="pf-path">Folder or git link</label><div class="field-row"><input class="path" spellcheck="false" id="pf-path" type="text" placeholder="~/Development/my-app or https://github.com/you/my-app.git" required><button type="button" id="pf-pick">Choose a folder…</button><button type="button" class="primary" id="pf-check">Continue</button></div>
            <div id="pf-destination" class="prose" hidden><label for="pf-to">Save it in</label><div class="field-row"><input class="path" spellcheck="false" id="pf-to" type="text" disabled required aria-describedby="pf-to-hint"><button type="button" id="pf-to-pick" aria-label="Choose a folder to hold the download">Choose a folder…</button></div>
              <p class="hint" id="pf-to-hint"></p></div>
            <div class="prose"><p class="hint" id="pf-check-msg" role="status">Paste or drop a git link to download a project, or choose or drop a folder already on this Mac.</p>
            <button type="button" id="pf-stop" hidden>Stop</button></div><div id="pf-init"></div></div></div>
          <div id="pf-rest"></div>
        </form>`;
      const input = document.getElementById("pf-path"), target = document.getElementById("pf-to"), destination = document.getElementById("pf-destination");
      const msg = document.getElementById("pf-check-msg"), btn = document.getElementById("pf-check"), picker = document.getElementById("pf-pick"), stop = document.getElementById("pf-stop");
      const folderHint = msg.textContent;
      const choose = document.getElementById("pf-to-pick"), hint = document.getElementById("pf-to-hint");
      let custom = false, repoName = "", choosing = false;
      const showTarget = () => {
        const name = target.value.trim().split("/").filter(Boolean).pop();
        hint.textContent = name ? "Foreman creates " + name + " inside the folder you choose." : "Enter a new folder path for the download.";
      };
      target.addEventListener("input", () => { custom = !!target.value; showTarget(); });
      let revision = 0, job = null, timer;
      const isLink = () => /^(?:-|[a-z][\w+.-]*:|git@)/i.test(input.value.trim());
      const checkLabel = () => isLink() ? "Download and check" : input.value.trim() ? "Check folder" : "Continue";
      const update = () => {
        revision++;
        this.check = null;
        document.getElementById("pf-init").replaceChildren();
        document.getElementById("pf-rest").replaceChildren();
        const link = isLink();
        destination.hidden = target.disabled = !link;
        if (link) {
          const path = input.value.trim().split(/[?#]/)[0].match(/^(?:(?:https|ssh):\/\/[^/]+\/|git@(?:\[[^\]]+\]|[^:]+):)(.*)$/i)?.[1] || "";
          const parts = path.split("/").filter(Boolean);
          const last = parts.pop() || "";
          const name = /^\.git$/i.test(last) ? parts.pop() : last.replace(/\.git$/i, "");
          repoName = name && name !== "." && name !== ".." ? name : "";
          choose.disabled = choosing || !repoName;
          if (!custom) target.value = repoName ? "~/Development/" + repoName : "";
          showTarget();
        }
        const row = (link ? target : input).parentElement;
        if (btn.parentElement !== row) row.append(btn);
        btn.classList.add("primary");
        btn.disabled = false;
        btn.textContent = checkLabel();
        msg.className = "hint";
        msg.textContent = link ? "Choose a new folder outside other repositories. Foreman uses the git login saved on this Mac." : folderHint;
      };
      input.addEventListener("input", update);
      const check = async () => {
        update();
        if (!input.value.trim()) { msg.className = "inline-error"; msg.textContent = "Paste a git link or choose a folder."; return; }
        const request = revision;
        btn.disabled = true; btn.textContent = "Checking…";
        try {
          const r = await api("/api/repo-check", { method: "POST", body: { path: input.value.trim() }, action: { control: btn, managed: true, key: "repo-check-" + request } });
          if (!input.isConnected || request !== revision) return;
          const init = document.getElementById("pf-init"); init.innerHTML = "";
          if (!r.ok) {
            msg.className = "inline-error"; msg.textContent = r.error; this.check = null;
            if (/not a git repository/.test(r.error)) {
              init.innerHTML = `<div class="actions"><button type="button" id="pf-init-go">Start a git repository in this folder</button></div><p class="hint">Runs git init there and makes a first commit of whatever the folder holds, so Foreman has something to branch from.</p>`;
              document.getElementById("pf-init-go").onclick = async (ev) => {
                ev.target.disabled = true; ev.target.textContent = "Starting…";
                try { await api("/api/repo-init", { method: "POST", body: { path: input.value.trim() }, action: { control: ev.target, managed: true } }); if (init.isConnected && request === revision) check(); }
                catch (ex) { msg.textContent = ex.message; ev.target.disabled = false; ev.target.textContent = "Start a git repository in this folder"; }
              };
            }
          }
          else { this.check = r; msg.className = "ok-line"; msg.textContent = "Found a git repository" + (r.subdir ? `, project folder ${r.subdir}` : "") + "." + (r.same_repository ?? []).map(name => ` This is the same repository as ${name}.`).join(""); }
        } catch (e) { if (!input.isConnected || request !== revision) return; msg.className = "inline-error"; msg.textContent = e.message; this.check = null; }
        finally { if (request === revision) btn.disabled = false; }
        btn.classList.toggle("primary", !this.check);
        btn.textContent = checkLabel();
        document.getElementById("pf-rest").innerHTML = this.check ? `<section class="card form" id="pf-found"></section>` + projectFields(setupModule.setupProject(this.check), this.check.branches) + `<div class="card save-card"><div class="actions flush"><button class="primary" id="pf-save">Add project</button></div><p class="inline-error" id="pf-err" role="alert" hidden></p></div>` : "";
        if (this.check) setupModule.mountSetup(document.getElementById("pf-found"), { api, mountDiff, folder: () => this.check.repo + (this.check.subdir ? "/" + this.check.subdir : ""), initial: this.check.suggestion, adding: true });
      };
      const busy = running => {
        input.disabled = picker.disabled = btn.disabled = running;
        choose.disabled = running || choosing || !repoName;
        target.disabled = running || destination.hidden;
        stop.hidden = !running;
        btn.textContent = running ? "Downloading…" : checkLabel();
      };
      const download = async action => {
        clearTimeout(timer);
        const request = ++revision;
        if (action === "start") { busy(true); stop.hidden = true; }
        if (action === "stop") { stop.disabled = true; stop.textContent = "Stopping…"; }
        try {
          const result = action === "start" ? await api("/api/project-download", { method: "POST", body: { link: input.value, path: target.value }, action: { control: btn, managed: true } })
            : action === "stop" ? await api("/api/project-download/stop", { method: "POST", body: { id: job.id }, action: { control: stop, managed: true } })
            : await api("/api/project-download");
          if (!input.isConnected || request !== revision) return;
          job = result;
          if (job && job.state !== "done" && !isLink()) input.value = job.state === "running" ? job.path : "";
          busy(job?.state === "running");
          if (!job) return;
          if (job.state === "done") { input.value = job.path; return check(); }
          msg.className = job.state === "failed" ? "inline-error" : "hint";
          msg.textContent = job.message.replace(/%$/, "%.") + (job.state === "running" ? " Stop removes the partial download." : !input.value ? " Paste the link again to retry." : "");
        } catch (error) {
          if (!input.isConnected || request !== revision) return;
          busy(job?.state === "running");
          msg.className = "inline-error"; msg.textContent = error.message;
        } finally {
          if (input.isConnected && request === revision) {
            stop.disabled = false; stop.textContent = "Stop";
            if (job?.state === "running") timer = setTimeout(() => { if (input.isConnected) download(); }, 1000);
          }
        }
      };
      const run = () => { if (!btn.disabled) return isLink() ? download("start") : check(); };
      btn.addEventListener("click", run);
      for (const field of [input, target]) field.addEventListener("keydown", event => {
        if (event.key === "Enter" && !event.isComposing && !this.check) { event.preventDefault(); run(); }
      });
      stop.addEventListener("click", () => download("stop"));
      // Arriving from a dropped folder: use it if Foreman found exactly one, otherwise offer the candidates.
      let dropped = null; try { dropped = JSON.parse(sessionStorage.getItem("foreman-dropped-folder") || "null"); sessionStorage.removeItem("foreman-dropped-folder"); } catch {}
      if (dropped) {
        const msg = document.getElementById("pf-check-msg"), init = document.getElementById("pf-init"), input = document.getElementById("pf-path");
        if (dropped.matches.length === 1) { input.value = dropped.matches[0]; run(); }
        else if (dropped.matches.length) {
          msg.textContent = `Foreman found ${dropped.matches.length} folders called ${dropped.name}. Which one did you drop?`;
          init.innerHTML = `<div class="actions" style="flex-direction:column;align-items:flex-start">${dropped.matches.map((m) => `<button type="button" class="quiet" data-folder-choice="${esc(m)}"><code class="file">${esc(m)}</code></button>`).join("")}</div>`;
          init.insertAdjacentHTML("beforeend", '<p class="hint">If none of these is right, use Choose a folder or type the path.</p>');
          init.querySelectorAll("[data-folder-choice]").forEach((b) => b.addEventListener("click", () => { input.value = b.dataset.folderChoice; run(); }));
        } else { msg.className = "inline-error"; msg.textContent = `Foreman couldn't find a folder called ${dropped.name} under your home folder. Use Choose a folder, or type its path.`; }
      } else download();
      for (const control of [picker, choose]) control.addEventListener("click", async (e) => {
        const b = e.target, msg = document.getElementById("pf-check-msg"); b.disabled = true; b.textContent = "Waiting for you to choose…";
        if (b === choose) choosing = true;
        try {
          const r = await api("/api/pick-folder", { method: "POST", action: { control: b, managed: true } });
          if (r.path && input.isConnected && !input.disabled) {
            if (b === picker) { input.value = r.path; check(); }
            else if (isLink() && repoName) {
              target.value = (r.displayPath || r.path).replace(/\/$/, "") + "/" + repoName;
              custom = true;
              showTarget();
            }
          }
        }
        catch (ex) { msg.className = "inline-error"; msg.textContent = ex.message; }
        if (b === choose) choosing = false;
        b.disabled = input.disabled || (b === choose && !repoName); b.textContent = "Choose a folder…";
      });
      document.getElementById("pf").addEventListener("submit", async (e) => {
        e.preventDefault(); if (!this.check) return run();
        const btn = document.getElementById("pf-save"), err = document.getElementById("pf-err"); btn.disabled = true; btn.textContent = "Adding…"; err.hidden = true;
        try { const { project } = await api("/api/projects", { method: "POST", action: { control: btn, managed: true }, body: { ...readProjectFields(this.check.suggestion.prepare), repo: this.check.repo, subdir: this.check.subdir || "" } }); await loadOverview(); go(`/p/${project.id}`); }
        catch (ex) { err.textContent = ex.message; err.hidden = false; btn.disabled = false; btn.textContent = "Add project"; }
      });
    },
    async refresh() {}, paint() {},
  };
