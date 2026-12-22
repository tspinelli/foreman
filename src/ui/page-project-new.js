import { view, trail, setupModule, mountDiff, readProjectFields, loadOverview, go } from "./app.js";
import { projectFields } from "./project-fields.js";
import { api, esc } from "./view-helpers.js";

export const projectNew = {
    async load() {
      document.title = "Add a project — Foreman"; this.check = null;
      view.innerHTML = `<div class="page-head">${trail()}<h1>Add a project</h1>
        <p class="lede">Point Foreman at a folder on this Mac that is a git repository. It works in its own copies and never touches your checkout.</p></div>
        <form class="form project-form" id="pf" autocomplete="off">
          <div class="card form"><h2>Project folder</h2><div><label for="pf-path">Folder</label><div class="field-row"><input class="path" id="pf-path" type="text" placeholder="~/Development/my-app" required><button type="button" id="pf-pick">Choose a folder…</button><button type="button" class="primary" id="pf-check">Check folder</button></div>
            <p class="hint" id="pf-check-msg">Drop a folder here, choose one, or make a new one with the chooser's New Folder button. Then press Check folder.</p><div id="pf-init"></div></div></div>
          <div id="pf-rest"></div>
        </form>`;
      const run = async () => {
        const msg = document.getElementById("pf-check-msg"), btn = document.getElementById("pf-check");
        btn.disabled = true; btn.textContent = "Checking…";
        try {
          const r = await api("/api/repo-check", { method: "POST", body: { path: document.getElementById("pf-path").value.trim() }, action: { control: btn, managed: true } });
          const init = document.getElementById("pf-init"); init.innerHTML = "";
          if (!r.ok) {
            msg.className = "inline-error"; msg.textContent = r.error; this.check = null;
            if (/not a git repository/.test(r.error)) {
              init.innerHTML = `<div class="actions"><button type="button" id="pf-init-go">Start a git repository in this folder</button></div><p class="hint">Runs git init there and makes a first commit of whatever the folder holds, so Foreman has something to branch from.</p>`;
              document.getElementById("pf-init-go").onclick = async (ev) => {
                ev.target.disabled = true; ev.target.textContent = "Starting…";
                try { await api("/api/repo-init", { method: "POST", body: { path: document.getElementById("pf-path").value.trim() }, action: { control: ev.target, managed: true } }); run(); }
                catch (ex) { msg.textContent = ex.message; ev.target.disabled = false; ev.target.textContent = "Start a git repository in this folder"; }
              };
            }
          }
          else { this.check = r; msg.className = "ok-line"; msg.textContent = "Found a git repository" + (r.subdir ? `, project folder ${r.subdir}` : "") + "."; }
        } catch (e) { msg.className = "inline-error"; msg.textContent = e.message; this.check = null; }
        btn.classList.toggle("primary", !this.check);
        btn.disabled = false; btn.textContent = "Check folder";
        document.getElementById("pf-rest").innerHTML = this.check ? `<section class="card form" id="pf-found"></section>` + projectFields(setupModule.setupProject(this.check), this.check.branches) + `<div class="card save-card"><div class="actions flush"><button class="primary" id="pf-save">Add project</button></div><p class="inline-error" id="pf-err" role="alert" hidden></p></div>` : "";
        if (this.check) setupModule.mountSetup(document.getElementById("pf-found"), { api, mountDiff, folder: () => this.check.repo + (this.check.subdir ? "/" + this.check.subdir : ""), initial: this.check.suggestion, adding: true });
      };
      document.getElementById("pf-check").addEventListener("click", run);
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
      }
      document.getElementById("pf-pick").addEventListener("click", async (e) => {
        const b = e.target, msg = document.getElementById("pf-check-msg"); b.disabled = true; b.textContent = "Waiting for you to choose…";
        try { const r = await api("/api/pick-folder", { method: "POST", action: { control: b, managed: true } }); if (r.path) { document.getElementById("pf-path").value = r.path; run(); } }
        catch (ex) { msg.className = "inline-error"; msg.textContent = ex.message; }
        b.disabled = false; b.textContent = "Choose a folder…";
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
