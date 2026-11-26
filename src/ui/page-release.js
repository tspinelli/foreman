import { projectName, view, trail, current, pollWhenVisible, featuresModule, patch, tnum, row, setupModule, recentRows, bind } from "./app.js";
import { api, esc, section, when, folderPath } from "./view-helpers.js";

export const release = {
    edits: new Map(),
    async load({ p }) {
      this.storage = null; this.storageRequest = null; this.storageError = null;
      this.p = p; this.data = null; this.preflight = null; this.checks = null; this.checking = false; this.notes = null; this.batch = null; this.draft = null; this.draftError = null; this.drafting = null; this.error = null; document.title = "Release — " + projectName(p);
      view.innerHTML = `<div class="page-head">${trail([`/p/${p}`, projectName(p)])}<h1>Release</h1><p class="lede">Everything accepted since the last build goes out together.</p></div><div id="rel" class="stack"><p class="empty">Loading…</p></div>`;
      await this.refresh();
      if (this.p === p && this.data?.command) this.checkRelease();
      this.checkPreflight();
    },
    async writeNotes(fresh) {
      const p = this.p, request = {}, originalEdit = this.edits.get(p);
      this.drafting = request; this.draftError = null; this.paint();
      try {
        const draft = await api(`/api/projects/${encodeURIComponent(p)}/release/notes`, { method: "POST", body: { fresh } });
        if (this.drafting !== request) return;
        this.draft = draft;
        if (fresh && this.edits.get(p) === originalEdit) this.edits.delete(p);
        this.notes = this.edits.get(p)?.text ?? draft.notes;
      } catch (e) {
        if (this.drafting !== request) return;
        this.draftError = e.message; this.draft = null; this.notes = this.edits.get(p)?.text ?? null;
      } finally {
        if (this.drafting === request) { this.drafting = null; if (current === this) this.paint(); }
      }
    },
    async checkRelease() {
      const p = this.p, request = {};
      this.checking = request; this.error = null; this.paint();
      try {
        const { checks } = await api(`/api/projects/${encodeURIComponent(p)}/release/checks`);
        if (this.checking === request) this.checks = checks;
      } catch (e) { if (this.checking === request) { this.error = e.message; this.checks = null; } }
      finally { if (this.checking === request) { this.checking = false; if (current === this) this.paint(); } }
    },
    async checkPreflight(refresh = false) {
      const p = this.p;
      try { const data = await api(`/api/projects/${encodeURIComponent(p)}/release/preflight${refresh ? "?refresh=1" : ""}`); if (p === this.p) this.preflight = data; }
      catch (e) { if (p === this.p) this.error = e.message; }
      if (current === this && p === this.p) this.paint();
    },
    async refresh() {
      const p = this.p, refresh = {};
      this.pendingRefresh = refresh;
      try {
        const data = await api(`/api/projects/${encodeURIComponent(p)}/release`);
        if (this.p !== p || this.pendingRefresh !== refresh || current !== this) return;
        this.data = data;
        const released = data.state?.ok ? data.state.finished : undefined;
        const edit = this.edits.get(p);
        if (released && edit && edit.released !== released) this.edits.delete(p);
        const batch = JSON.stringify([data.waiting.map(t => t.id).sort(), data.state?.running, released, data.command]);
        if (this.batch !== batch) {
          this.batch = batch; this.drafting = null; this.draft = null; this.draftError = null;
          this.notes = this.edits.get(p)?.text ?? null;
          if (data.command && data.waiting.length && !data.state?.running) this.writeNotes(false);
        }
      } catch (e) { if (this.p !== p || this.pendingRefresh !== refresh) return; this.error = e.message; }
      if (document.getElementById("release-storage")?.open) void this.loadStorage();
      this.paint(); clearTimeout(this.timer);
      if (this.data?.state?.running || this.data?.feature_state?.running || this.data?.made?.running) this.timer = pollWhenVisible(() => { if (current === this) this.refresh(); }, 3000);
    },
    async loadStorage() {
      if (current !== this || this.storageRequest) return;
      this.storageError = null;
      const request = this.storageRequest = api(`/api/projects/${encodeURIComponent(this.p)}/release/storage`);
      this.paint();
      try { this.storage = await request; }
      catch (error) { this.storageError = error.message; }
      finally { this.storageRequest = null; this.paint(); }
    },
    async act(stop, anyway, feature) {
      this.error = null; this.busy = true; this.paint();
      try { await api(`/api/projects/${encodeURIComponent(this.p)}/release${stop ? "/stop" : ""}`, { method: "POST", body: stop ? {} : featuresModule.releaseFields(anyway, feature) }); } catch (e) { this.error = e.message; if (e.checks) this.checks = e.checks; }
      this.busy = false; await this.refresh();
    },
    paint() {
      const el = document.getElementById("rel"); if (!el) return;
      if (!this.data) return patch(el, this.error ? `<p class="inline-error" role="alert">${esc(this.error)}</p>` : `<p class="empty">Loading…</p>`);
      const { command, next_build: n, waiting, state: s } = this.data;
      const pending = this.data.jira_pending || [];
      const jira = pending.length ? section("Jira update pending", pending.length, `<ul class="rows">${pending.map((t) => `<li><a class="t" href="/t/${esc(t.id)}">${tnum(t.id)}${esc(t.jira_key)}: ${esc(t.title)}</a><p>${esc(t.jira_pending.reason)}</p><div class="actions"><button data-sync="${esc(t.id)}" data-build="${esc(t.jira_pending.build)}">Try the Jira update again</button></div></li>`).join("")}</ul>`) : "";
      if (!command) return patch(el, `<p class="empty">This project has no release command yet. <a href="/p/${esc(this.p)}/settings?section=release">Add one under Try it and release in Project settings</a>.</p>${jira}`);
      const build = n ? "build " + n : "the next build";
      const list = waiting.length ? `<ul class="rows">${waiting.map((t) => row(t, { where: false })).join("")}</ul>` : `<p class="empty">Accept a task to include it in the next build.</p>`;
      const log = s?.output ? `<div class="prose inset-top"><pre class="log" data-log="release"><code>${esc(s.output)}</code></pre></div>` : "";
      const skipped = (s?.skipped || []).map(({ id, reason }) => `<p class="hint"><a href="/t/${esc(id)}">${tnum(id)}</a> was waiting but wasn't included: ${reason === "no-commit" ? "Foreman had no recorded commit for it" : "its commit isn't in the released code yet"}. It stays waiting for the next build.</p>`).join("");
      const failed = this.checks?.some(c => c.status === "fail"), warned = !failed && this.checks?.some(c => c.status === "warn");
      const checksCard = `<section class="card form"><h2>Checks before you cut</h2><ul class="rows">${(this.checks || []).map(c => `<li><strong>${esc(c.title)}</strong> <span class="state tone-${{pass:"good",warn:"wait",fail:"bad"}[c.status]}">${{pass:"Pass",warn:"Warning",fail:"Fail"}[c.status]}</span><p>${esc(c.detail)}</p>${c.fix ? `<p class="hint">${esc(c.fix)}</p>` : ""}${c.output ? `<details class="adv"><summary>Command output</summary><pre class="log">${esc(c.output)}</pre></details>` : ""}</li>`).join("")}</ul><p class="hint" role="status">${this.checking ? "Checking release readiness…" : failed ? "Fix the failed checks, then check again." : warned ? "Review the warnings before choosing Cut anyway." : this.checks ? "Ready to cut. Foreman checks again when you start." : "Choose Check again to check release readiness."}</p><button class="quiet" data-release-check ${this.checking || this.busy ? "disabled" : ""}>Check again</button></section>`;
      const unpushed = s?.ok && s.unpushed;
      let body;
      if (s?.running) body = `<div class="card tone-card tone-info"><h2>Release in progress</h2><p><strong>Cutting ${esc(s.build ? "build " + s.build : "the release")}.</strong> ${s.result ? esc(s.result) + ". " : ""}A full build and upload takes a while. You can leave this page.</p><div class="actions"><button data-release-stop ${this.busy ? "disabled" : ""}>Stop</button></div>${log}</div>`;
      else body = `${s?.result ? `<div class="card tone-card ${unpushed ? "tone-wait" : s.ok ? "tone-good" : "tone-bad"}"><h2>${unpushed ? `Build ${esc(s.build)} went out, but its version commit is not on ${esc(this.data.base)}` : s.ok ? `Previous release: build ${esc(s.build)} from ${esc(s.branch || this.data.base)}` : "Release needs attention"}</h2>${s.ok ? `<p>Finished ${when(s.finished || s.since)}</p><p>${(s.carried || s.tasks).length ? (s.carried || s.tasks).map((id) => `<a href="/t/${esc(id)}">${tnum(id)}</a>`).join(", ") : "No tasks"}</p>${skipped}` : ""}${unpushed ? `<p>Push the version commit before cutting another release.</p><pre class="log"><code>${esc(s.unpushed)}</code></pre><div class="actions"><button data-release-push ${this.busy ? "disabled" : ""}>Push it now</button></div>` : ""}<p ${s.ok ? "" : 'class="inline-error" role="alert"'}>${esc(s.result)}</p>${s.ok ? "" : `${log}<div class="actions"><button data-release-ask>Ask an agent what went wrong</button></div><p class="hint">Opens this project's chat with the failure filled in. The agent reads the code and the output and tells you what to change. Nothing is sent until you press Send.</p>`}</div>` : ""}
          <div class="card form"><h2>Cut the release</h2><div><label for="rel-notes">Notes for testers</label><textarea id="rel-notes" data-keep="rel-notes" rows="${Math.max(3, waiting.length + 1)}">${esc(this.notes ?? waiting.map((t) => "- " + t.title + (t.jira_key ? ` (${t.jira_key})` : "")).join("\n"))}</textarea><p class="hint">Handed to the release command as the notes for this build.</p></div>
          ${waiting.length ? `<div><button class="quiet" data-rewrite-notes ${this.drafting ? "disabled" : ""}>Rewrite the notes</button><p class="hint">An agent writes one plain line per change testers will notice, grouped as New, Improved and Fixed. Rewrite replaces what is in the box, including your edits.</p>
          ${this.drafting ? '<p class="hint" role="status">Writing notes for testers… You can edit the notes meanwhile. Your edits are kept.</p>' : ""}
          ${this.draftError ? `<p class="hint" role="alert">Couldn't write tester notes: ${esc(this.draftError)} ${this.edits.has(this.p) ? "Your edits are kept." : "The box shows the task titles instead."} Edit the notes or press Rewrite to try again.</p>` : ""}</div>` : ""}
          ${this.draft?.left_out.length ? `<details class="adv" id="rel-left-out"><summary>Not mentioned to testers (${this.draft.left_out.length})</summary><p class="hint">These tasks are waiting for the build and have nothing testers would notice.</p><ul class="rows">${this.draft.left_out.map(t => `<li><a class="t" href="/t/${esc(t.id)}">${tnum(t.id)}${esc(t.title)}</a><p>${esc(t.why)}</p></li>`).join("")}</ul></details>` : ""}
          <div class="actions"><button class="primary" data-release-start="${warned ? "anyway" : ""}" ${this.busy || this.checking || !this.checks || failed || this.data.feature_state?.running || unpushed ? "disabled" : ""}>${this.busy ? "Starting…" : warned ? "Cut anyway" : "Cut " + esc(build)}</button></div>
          ${unpushed ? `<p class="hint">Push build ${esc(s.build)}'s version commit first, so the next build gets a new number and includes newly accepted tasks.</p>` : ""}
          <p class="hint">Runs this project's release command in Foreman's own copy of the code; your checkout isn't touched. When it finishes, each task above is marked with the build, and its Jira ticket gets the done status, the assignee and the build note.</p></div>`;
      const m = this.data.made, names = this.data.exports || [];
      const mlog = m?.output ? `<div class="prose inset-top"><pre class="log" data-log="made"><code>${esc(m.output)}</code></pre></div>` : "";
      const share = !names.length ? "" : section("Make something to share", null, `<div class="card ${m?.result || m?.running ? `tone-card tone-${m.running ? "info" : m.ok ? "good" : "bad"}` : ""}">${m?.running
        ? `<p><strong>Making ${esc(m.name)}${m.build ? " from build " + esc(m.build) : ""}.</strong> ${m.result ? esc(m.result) + ". " : ""}You can leave this page.</p><div class="actions"><button data-release-stop>Stop</button></div>${mlog}`
        : `${m?.result ? `<p ${m.ok ? "" : 'class="inline-error" role="alert"'}>${esc(m.result)}</p>${m.ok ? `<div class="actions"><button data-reveal>Show the file in Finder</button></div>` : mlog}` : ""}
          <div class="actions">${names.map((x) => `<button data-make="${esc(x)}" ${this.busy || s?.running ? "disabled" : ""}>Make ${esc(x)}</button>`).join("")}</div>
          <p class="hint">Built in Foreman's own copy from ${esc(this.data.base || "the base branch")} as it is now, so right after cutting a build it is exactly that build. Your checkout isn't touched. Set these up under <a href="/p/${esc(this.p)}/settings?section=release">Try it and release in Project settings</a>.</p>`}</div>`);
      const st = this.storage, size = (b) => (b == null ? "size unknown" : b >= 1073741824 ? (b / 1073741824).toFixed(1) + " GB" : Math.max(1, Math.round(b / 1048576)) + " MB");
      const problems = this.preflight?.problems || [];
      const preflight = problems.length ? `<section class="card form tone-card tone-wait"><h2>Before you cut <span class="state tone-wait">${problems.length} to check</span></h2><p>${problems.length} file${problems.length === 1 ? "" : "s"} your build mentions are in your checkout but not in Foreman's copies.</p>
        <p>You can still cut this build. Sharing these files adds them to Foreman's copies.</p>
        <ul class="rows">${problems.map((problem) => `<li><span class="t">${esc(problem.path)}</span><span class="sub">Mentioned in ${problem.mentioned_in.map(esc).join(", ")}</span><div class="actions"><button data-preflight-share="${esc(problem.path)}" ${this.sharing ? "disabled" : ""}>Share it</button></div></li>`).join("")}</ul>
        ${this.preflight.partial ? `<p class="hint">The check reached its time limit. There may be more files.</p>` : ""}</section>` : "";
      const kept = st ? `<div class="card">
        ${setupModule.buildStorageHtml(this.p, st.builds, folderPath)}
        ${st.prepared ? `<p>Prepared files: <strong>${esc(size(st.prepared.bytes))}</strong>. Build folder: <strong>${esc(size(st.prepared.build_bytes))}</strong>. Build copy: <strong>${esc(size(st.prepared.copy_bytes || 0))}</strong>.</p><button data-clear-prepared="${esc(this.p)}">Clear prepared files</button><button data-clear-build="${esc(this.p)}">Clear this project’s build folder</button>` : ""}
        ${st.files.length ? recentRows(st.files, (f) => `<li><span class="t">${esc(f.file.split("/").at(-1))}</span>
          <span class="actions flush">${f.exists ? `<button class="quiet" data-reveal data-file="${esc(f.file)}">Show in Finder</button>` : ""}<button class="quiet" data-kept-delete="${esc(f.file)}">${f.exists ? "Delete" : "Forget"}</button></span><span class="sub meta-line"><span>${esc(f.name)}${f.build ? ", build " + esc(f.build) : ""}</span><span>Made ${esc(when(f.at))}</span><span>${f.exists ? esc(size(f.bytes)) : "No longer on disk"}</span></span></li>`, "rows", "kept-more") : `<p class="soft">No made files are being kept.</p>`}
        ${st.copy ? `<p class="inset-top">Foreman's release copy takes <strong>${esc(size(st.copy.bytes))}</strong>. It holds the installed packages and build leftovers that make the next release faster, and the files above.</p>${folderPath(st.copy.path)}
          <div class="actions"><button data-kept-copy ${s?.running || m?.running ? "disabled" : ""}>Remove the release copy</button></div>
          <p class="hint">Removing it also deletes the files above. Nothing in your checkout or on Develop changes, and Foreman rebuilds the copy the next time you cut a build, which makes that build slower. The size counts large asset folders in full even though they share disk space with your checkout.</p>` : ""}</div>` : this.storageError
        ? `<p class="inline-error" role="alert">${esc(this.storageError)} Close and reopen this section to try again.</p>`
        : `<p class="hint" role="status">Loading storage…</p>`;
      const storage = `<section class="sheet"><details class="adv" id="release-storage"><summary>Kept on this Mac</summary>${kept}</details></section>`;
      patch(el, `${section("Going out in " + build, waiting.length || null, list)}${checksCard}${preflight}${body}${featuresModule.featureReleaseSection(this.data, this, failed, warned, esc)}${jira}${share}${storage}${this.error ? `<p class="inline-error" role="alert">${esc(this.error)}</p>` : ""}`);
      el.querySelector("#release-storage").ontoggle = ({ target }) => {
        if (target.open && !this.storage) void this.loadStorage();
      };
      featuresModule.bindFeatureRelease(el, bind, (branch) => this.act(false, warned, branch));
      el.querySelector("[data-release-check]").onclick = () => this.checkRelease();
      el.querySelectorAll("[data-preflight-share]").forEach((button) => bind(button, "click", async () => {
        const p = this.p, path = button.dataset.preflightShare; this.sharing = true; this.error = null; this.paint();
        try { const { project } = await api(`/api/projects/${encodeURIComponent(p)}`); await api(`/api/projects/${encodeURIComponent(p)}`, { method: "PUT", body: { share: [...new Set([...(project.share || []), path])] } }); await this.checkPreflight(true); }
        catch (e) { this.error = e.message; } finally { this.sharing = false; if (current === this && this.p === p) this.paint(); }
      }));
      const ta = document.getElementById("rel-notes"); if (ta) ta.oninput = () => {
        this.notes = ta.value;
        this.edits.set(this.p, { text: ta.value, released: this.data.state?.ok ? this.data.state.finished : undefined });
      };
      bind(el.querySelector("[data-rewrite-notes]"), "click", () => this.writeNotes(true));
    },
  };
