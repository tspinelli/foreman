import {
  api, bind, current, esc, featuresModule, folderPath, go, patch, pollWhenVisible, projectName,
  recentRows, section, setupModule, tnum, trail, view, when,
} from "./app.js";
import { md } from "./view-helpers.js";
import { runningStatus, showStatus } from "./release-status.js";
import { mountAndroidRelease } from "./page-release-android.js";
import { releaseStepper } from "./release-stepper.js";
import { notesEntry, notesProblems } from "./release-notes-file.js";

const duration = ms => `${Math.max(1, Math.round(ms / 60000))} min`;

function repoNotesWarning(entry) {
  return notesProblems(entry.notes).map(line =>
    `This line may mention a file or code: "${line}". You can reword it or cut anyway.`).join(" ");
}

export const release = {
  releaseClick,
  edits: new Map(),
  async load({ p }) {
    this.pendingStatus = null;
    this.leadFeature = new URLSearchParams(location.search).get("feature");
    this.selectedFeature = this.leadFeature; this.lead = null; this.confirmBase = false;
    this.featureNotes = { branch: null, prefill: null, text: "", loading: false, error: "" };
    this.storage = null; this.storageRequest = null; this.storageError = null;
    this.p = p; this.data = null; this.preflight = null; this.checks = null; this.checking = false; this.notes = null; this.batch = null; this.draft = null; this.draftError = null; this.drafting = null; this.error = null; document.title = "Release — " + projectName(p);
    view.innerHTML = `<div class="page-head">${trail([`/p/${p}`, projectName(p)])}<h1>Release</h1></div>
      <div id="rel-lead" class="stack" hidden></div><div class="stack"><div id="rel" class="stack"><p class="empty">Loading…</p></div><div id="rel-android"></div><div id="rel-base-try"><p class="hint project-summary" role="status">Checking the base branch…</p></div></div>`;
    this.localTry = featuresModule.bindBaseTry(document.getElementById("rel-base-try"), p, api, go, esc, false, patch);
    this.paintAndroid = mountAndroidRelease(document.getElementById("rel-android"), this);
    await this.refresh();
    if (current === this && this.p === p) showStatus(runningStatus(this.data) || location.hash.slice(1).match(/^(?:(?:feature|android)-)?release-status$/)?.[0]);
    if (current !== this || this.p !== p || !this.data?.command) return;
    if (!this.data.state?.running && !this.data.feature_state?.running) this.checkRelease();
    this.checkPreflight();
  },
  async writeNotes(fresh, control = null) {
    const p = this.p, request = {}, originalEdit = this.edits.get(p);
    this.drafting = request; this.draftError = null; this.paint();
    try {
      const draft = await api(`/api/projects/${encodeURIComponent(p)}/release/notes`, { method: "POST", action: { control, managed: true }, body: { fresh } });
      if (this.drafting !== request) return;
      this.draft = draft;
      if (fresh && this.edits.get(p) === originalEdit) this.edits.delete(p);
      this.notes = this.edits.get(p)?.text ?? draft.notes;
    } catch (e) {
      if (this.drafting !== request) return;
      this.draftError = e.message; this.draft = null; this.notes = this.edits.get(p)?.text ?? null;
    } finally {
      if (this.drafting === request) { this.drafting = null; if (current === this) this.paint(!!control); }
    }
  },
  async checkRelease(control = null) {
    const p = this.p, request = {};
    this.checking = request; this.error = null; this.paint();
    try {
      const { checks } = await api(`/api/projects/${encodeURIComponent(p)}/release/checks`, { method: "GET", action: { control, managed: true } });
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
  async refresh(status, ownerAction = false) {
    const p = this.p, refresh = {};
    if (status) this.pendingStatus = status;
    this.pendingRefresh = refresh;
    try {
      const data = await api(`/api/projects/${encodeURIComponent(p)}/release`);
      if (this.localTry) await this.localTry;
      if (this.p !== p || this.pendingRefresh !== refresh || current !== this) return;
      const wasRunning = this.data?.state?.running || this.data?.feature_state?.running || this.data?.made?.running || this.data?.android_state?.running;
      this.data = data;
      this.lead = data.features?.find(f => f.branch === this.leadFeature);
      if (this.lead) this.selectedFeature = this.lead.branch;
      else this.confirmBase = false;
      if (wasRunning && data.command && !data.state?.running && !data.feature_state?.running && !data.made?.running && !data.android_state?.running) void this.checkRelease();
      const released = data.state?.ok ? data.state.finished : undefined;
      const edit = this.edits.get(p);
      if (released && edit && edit.released !== released) this.edits.delete(p);
      const batch = JSON.stringify([data.waiting.map(t => t.id).sort(), data.state?.running, released, data.command]);
      if (this.batch !== batch) {
        this.batch = batch; this.drafting = null; this.draft = null; this.draftError = null;
        this.notes = this.edits.get(p)?.text ?? null;
        if (data.command && data.waiting.length && !data.state?.running) this.writeNotes(false);
      }
    } catch (e) {
      if (this.localTry) await this.localTry;
      if (this.p !== p || this.pendingRefresh !== refresh) return;
      this.error = e.message;
    }
    if (document.getElementById("release-storage")?.open) void this.loadStorage();
    const target = this.pendingStatus;
    this.pendingStatus = null;
    this.paint(ownerAction || !!target);
    if (target) showStatus(target);
    clearTimeout(this.timer);
    if (this.data?.state?.running || this.data?.feature_state?.running || this.data?.made?.running || this.data?.android_state?.running) this.timer = pollWhenVisible(() => { if (current === this) this.refresh(); }, 3000);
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
  async act(stop, anyway, feature, control) {
    const p = this.p;
    let accepted = false;
    this.error = null; this.busy = true; this.releaseAction = stop ? "Stopping the release…" : "Starting the release…"; this.confirmBase = false; this.paint();
    try { await api(`/api/projects/${encodeURIComponent(this.p)}/release${stop ? "/stop" : ""}`, { method: "POST", body: stop ? {} : featuresModule.releaseFields(anyway, feature), action: { control, managed: true } }); accepted = !stop; } catch (e) { this.error = e.message; if (e.checks) this.checks = e.checks; }
    this.busy = this.releaseAction = false; if (current === this && this.p === p) await this.refresh(accepted && (feature ? "feature-release-status" : "release-status"), !stop);
  },
  checksHtml(failed, warned) {
    if (this.checking) return '<p class="hint" role="status">Checking release readiness…</p>';
    const items = this.checks || [];
    const rows = checks => `<ul class="rows">${checks.map(c => `<li><div><strong>${esc(c.title)}</strong> <span class="state tone-${{ pass: "good", warn: "wait", fail: "bad" }[c.status]}">${{ pass: "Passed", warn: "Warning", fail: "Failed" }[c.status]}</span><div class="prose${c.status === "fail" ? " stage-failure" : ""}">${md(c.detail)}</div>
      ${c.fix ? `<div class="prose hint">${md(c.fix)}</div>` : ""}${c.output ? `<details class="adv"><summary>Command output</summary><pre class="log">${esc(c.output)}</pre></details>` : ""}</div></li>`).join("")}</ul>`;
    const again = `<button type="button" class="quiet" data-release-check ${this.busy ? "disabled" : ""}>Check again</button>`;
    if (items.length && !failed && !warned) return `<details class="adv" id="release-passing-checks"><summary>All ${items.length} passed</summary>${rows(items)}${again}</details>`;
    return `<div class="stack"><h3>Checks before you cut</h3>${items.length ? rows(items.filter(c => c.status !== "pass")) : ""}<p class="hint" role="status">${failed ? "Fix the failed checks, then check again." : warned ? "Review the warnings before choosing Cut anyway." : "Choose Check again to check release readiness."}</p><div>${again}</div></div>`;
  },
  paint() {
    const el = document.getElementById("rel"); if (!el) return;
    if (!this.data) return patch(el, this.error ? `<p class="inline-error" role="alert">${esc(this.error)}</p>` : `<p class="empty">Loading…</p>`);
    const { command, next_build: n, notes_file: notesFile, notes_time_zone: notesTimeZone, waiting, state: s } = this.data;
    const notesText = this.notes ?? waiting.map(t => "- " + t.title + (t.jira_key ? ` (${t.jira_key})` : "")).join("\n");
    this.paintAndroid?.(!waiting.length && s?.ok ? this.notes ?? s.notes ?? "" : notesText);
    const leadEl = document.getElementById("rel-lead");
    leadEl.hidden = !command || !this.lead;
    const pending = this.data.jira_pending || [];
    const jira = pending.length ? section("Jira update pending", pending.length, `<ul class="rows">${pending.map((t) => `<li><a class="t" href="/t/${esc(t.id)}">${esc(t.title)} (${esc(t.jira_key)}) ${tnum(t.id)}</a><p>${esc(t.jira_pending.reason)}</p><div class="actions"><button data-sync="${esc(t.id)}" data-build="${esc(t.jira_pending.build)}">Try the Jira update again</button></div></li>`).join("")}</ul>`) : "";
    if (!command) return patch(el, `<p class="empty">This project has no release command yet. <a href="/p/${esc(this.p)}/settings?section=release">Add one under Try it and release in Project settings</a>.</p>${jira}`);
    const feature = this.data.feature_state;
    const featureRun = feature?.running && !s?.running ? this.data.features?.find(f => f.branch === feature.branch)?.name || feature.branch : "";
    const live = s?.running ? s : feature?.running ? feature : null;
    const baseLive = s?.running ? s : null;
    const progress = this.data.progress;
    const build = baseLive?.build || n;
    const label = build ? "Build " + build : "Next build";
    const listed = baseLive ? baseLive.tasks.map(id => waiting.find(t => t.id === id) || { id, title: id }) : waiting;
    const list = listed.length ? recentRows(listed, t => `<li data-key="${esc(t.id)}"><a class="t" href="/t/${esc(t.id)}">${esc(t.title)}${t.title === t.id ? "" : " " + tnum(t.id)}</a>${t.jira_key ? `<span class="sub">${esc(t.jira_key)}</span>` : ""}</li>`, "rows", "release-more-tasks", 3)
      : `<p class="empty">${baseLive ? "There are no base-branch tasks in this release." : "There is nothing new to send. You can still cut a build."}</p>`;
    const failed = this.checks?.some(c => c.status === "fail");
    const warned = !failed && this.checks?.some(c => c.status === "warn");
    const unpushed = s?.ok && s.unpushed;
    const base = this.data.base || "the base branch";
    const cut = featuresModule.baseCutButton(this, warned, this.busy || this.checking || !this.checks || failed || this.data.made?.running || unpushed || feature?.running || this.data.android_state?.running, esc);
    const shipped = s?.carried?.length ?? ((s?.tasks?.length || 0) - (s?.skipped?.length || 0));
    const releaseProgress = this.releaseAction ? `<p class="hint" role="status">${esc(this.releaseAction)}</p>` : "";
    const stop = baseLive ? `<button type="button" class="quiet" data-release-stop ${this.releaseAction ? "disabled" : ""}>Stop release</button>` : "";
    const entry = notesFile && !baseLive ? notesEntry(n, notesText, new Date(), notesTimeZone) : null;
    const warning = entry ? repoNotesWarning(entry) : "";
    const notes = baseLive ? `<div><h3>Notes for testers</h3>
      ${s.notes ? `<p class="source-text">${esc(s.notes)}</p>` : `<p class="empty">${s.notes === "" ? "No tester notes were included." : "Tester notes are unavailable for this build."}</p>`}</div>` : `<div class="form" id="release-notes">
      <div><label for="rel-notes">Notes for testers</label><textarea id="rel-notes" data-keep="rel-notes" rows="4">${esc(notesText)}</textarea><p class="hint">Handed to the release command as the notes for this build.</p>
        ${entry ? `<p id="rel-notes-file-warning" class="hint source-text" role="status" ${warning ? "" : "hidden"}>${esc(warning)}</p>` : ""}</div>
        ${entry ? `<div><div class="sec-head"><h3>Release notes preview</h3></div>
          ${n ? `<p class="source-text" id="rel-preview">${esc(entry.notes.join("\n\n") || "Add notes above to preview them.")}</p>` : '<p class="hint">Foreman needs a build number before it can preview the entry.</p>'}
          <details class="adv" id="rel-notes-file" data-live><summary>Raw entry for ${esc(notesFile)}${n ? ` for build ${esc(n)}` : ""}</summary>
          ${n ? `<pre class="log source-text"><code>${esc(JSON.stringify(entry, null, 2))}</code></pre>` : ""}
          <p class="hint">Foreman adds this at the top of the file in the version commit. Headings, list marks, Jira keys and task ids are left out. Edit the notes above to change it.</p></details></div>` : ""}
        ${waiting.length ? `<div><button class="quiet" data-rewrite-notes ${this.drafting ? "disabled" : ""}>Rewrite the notes</button><p class="hint">An agent writes a short list of changes users will notice. Rewrite replaces what is in the box, including your edits.</p>
        ${this.drafting ? '<p class="hint" role="status">Writing notes for testers… You can edit the notes meanwhile. Your edits are kept.</p>' : ""}
        ${this.draftError ? `<p class="hint" role="alert">Couldn't write tester notes: ${esc(this.draftError)} ${this.edits.has(this.p) ? "Your edits are kept." : "The box shows the task titles instead."} Edit the notes or press Rewrite to try again.</p>` : ""}</div>` : ""}
        ${this.draft?.left_out.length ? `<details class="adv" id="rel-left-out"><summary>Not mentioned to testers (${this.draft.left_out.length})</summary><p class="hint">These tasks are waiting for the build. See why each one was left out of the draft.</p><ul class="rows">${this.draft.left_out.map(t => `<li><a class="t" href="/t/${esc(t.id)}">${esc(t.title)}${t.title === t.id ? "" : " " + tnum(t.id)}</a><p>${esc(t.why)}</p></li>`).join("")}</ul></details>` : ""}
      </div>`;
    const [status, tone] = baseLive ? ["Building", "info"] : failed ? ["Checks failed", "bad"]
      : s?.ok === false ? ["Last build failed", "bad"]
      : !listed.length ? ["Nothing to send", "quiet"] : ["Ready", "good"];
    const stepper = releaseStepper(progress, !!baseLive, s?.output, s?.replaced);
    const summary = `<section class="card stack"><div class="sec-head"><h2 id="release-status" tabindex="-1">${esc(label)}</h2><span class="n">${listed.length} ${listed.length === 1 ? "task" : "tasks"} ${baseLive ? "in this release" : "ready to go out"}</span>
      <span class="state tone-${tone}">${status}</span></div><p class="hint">Usually about ${duration(progress.total_ms)}.</p>
      ${releaseProgress}${baseLive ? `${this.releaseAction ? "" : stepper}<div class="actions">${stop}</div>` : ""}
      ${list}${notes}
      ${!baseLive ? this.checksHtml(failed, warned) + `<div class="actions">${cut}</div>` : ""}
      ${!baseLive && featureRun ? `<p class="hint">Wait for the ${esc(featureRun)} build to finish. Then you can cut from ${esc(base)}.</p>` : ""}
      ${!baseLive ? '<p class="hint">The release command must set the app’s build number to the exact value Foreman passes as <code>FOREMAN_BUILD</code> before uploading.</p>' : ""}
      ${!baseLive && s?.build_note ? `<p class="hint">${esc(s.build_note)}</p>` : ""}
      ${s?.pods_retry ? `<p class="hint" role="status">${esc(s.pods_retry)}</p>` : ""}
      ${this.error ? `<p class="inline-error" role="alert">${esc(this.error)}</p>` : ""}</section>`;
    const log = s?.output || s?.ok === false ? `<details class="adv card" id="${feature?.running ? "base-release-log" : "release-log"}" ${s.ok === false ? "open" : ""}><summary>Build log</summary>
      <pre class="log" data-log="release"><code>${esc(s.output || "No build output recorded.")}</code></pre></details>` : "";
    const skipped = (s?.skipped || []).map(({ id, reason }) => `<p class="hint"><a href="/t/${esc(id)}">${tnum(id)}</a> is still waiting: ${reason === "no-commit" ? "Foreman had no recorded commit for it" : "its commit isn't in the released code yet"}.</p>`).join("");
    const previous = unpushed ? `<div class="card form"><h2>Push the previous version commit</h2><p>Build ${esc(s.build)} went out. Push its version commit before cutting again.</p><pre class="log"><code>${esc(s.unpushed)}</code></pre><button data-release-push ${this.busy ? "disabled" : ""}>Push it now</button></div>` : "";
    const earlier = this.data.earlier_builds || [];
    const history = `<details class="adv card" id="earlier-builds"><summary>Earlier builds${earlier.length ? ` (${earlier.length})` : ""}</summary>
      ${earlier.length ? `<ul class="rows">${earlier.map(item => `<li><strong>Build ${esc(item.build || "(number unknown)")}</strong>
        <time datetime="${esc(item.at)}">${esc(when(item.at))}</time>
        <span class="sub">${item.tasks.map(t => `<a href="/t/${esc(t.id)}">${esc(t.title || t.id)}${t.jira_key ? ` (${esc(t.jira_key)})` : ""}</a>`).join(", ") || "No tasks recorded"}</span></li>`).join("")}</ul>`
      : '<p class="empty">Completed builds will appear here after you cut a release.</p>'}</details>`;
    const m = this.data.made, names = this.data.exports || [];
    const mlog = m?.output ? `<div class="prose inset-top"><pre class="log" data-log="made"><code>${esc(m.output)}</code></pre></div>` : "";
    const share = !names.length ? "" : section("Make something to share", null, `<div class="card ${m?.result || m?.running ? `tone-card tone-${m.running ? "info" : m.ok ? "good" : "bad"}` : ""}">${m?.running
      ? `<p><strong>Making ${esc(m.name)}${m.build ? " from build " + esc(m.build) : ""}.</strong> ${m.result ? esc(m.result) + ". " : ""}You can leave this page.</p><div class="actions"><button data-release-stop>Stop</button></div>${mlog}`
      : `${m?.result ? `<div class="prose${m.ok ? "" : " inline-error"}" ${m.ok ? "" : 'role="alert"'}>${md(m.result)}</div>${m.ok ? `<div class="actions"><button data-reveal>Show the file in Finder</button></div>` : mlog}` : ""}
        <div class="actions">${names.map((x) => `<button data-make="${esc(x)}" ${this.busy || live || this.data.android_state?.running ? "disabled" : ""}>Make ${esc(x)}</button>`).join("")}</div>
        <p class="hint">Built in Foreman's own copy from ${esc(this.data.base || "the base branch")} as it is now, so right after cutting a build it is exactly that build. Your checkout isn't touched. Set these up under <a href="/p/${esc(this.p)}/settings?section=release">Try it and release in Project settings</a>.</p>`}</div>`);
    const st = this.storage, size = (bytes) => bytes == null ? "size unknown" : setupModule.storageSize(bytes);
    const problems = this.preflight?.problems || [];
    const localAdvice = this.preflight?.local_build_advice;
    const preflight = problems.length || localAdvice ? `<section class="card form release-preflight"><h2>Before you cut ${problems.length ? `<span class="state">${problems.length} to check</span>` : ""}</h2>
      ${localAdvice ? `<p class="hint">Your release runs over SSH. This check is advice for local builds only.</p>` : ""}
      ${problems.length ? `<p>These paths are mentioned in build inputs and exist only in your checkout. You can still cut this build. Share it adds the selected path to Foreman’s copies.</p>
      <ul class="rows">${problems.map((problem) => {
        const files = problem.mentioned_in, more = files.length - 3;
        const names = (paths) => paths.map((path) => `<code>${esc(path)}</code>`).join(", ");
        return `<li><span class="t">${esc(problem.path)}</span>
          ${problem.share_blocked ? "" : `<div class="actions"><button data-preflight-share="${esc(problem.path)}" ${this.sharing ? "disabled" : ""}>Share it</button></div>`}
          <div class="sub">Mentioned in ${names(files.slice(0, 3))}
            ${more > 0 ? `<details class="adv"><summary>and ${more} more</summary>${names(files.slice(3))}</details>` : ""}
          </div>
          ${problem.share_blocked ? `<p class="sub">${problem.bytes == null ? "Foreman could not measure this folder. Check its size in your checkout." : `Data folder, not needed to build (${esc(problem.bytes < 1048576 ? "1 MB" : setupModule.preparedSize(problem.bytes))}).`}</p>` : ""}
        </li>`;
      }).join("")}</ul>` : ""}
      ${this.preflight.partial ? `<p class="hint">The check reached its time limit. There may be more files.</p>` : ""}</section>` : "";
    const kept = st ? `<div class="card">
      ${setupModule.buildStorageHtml(this.p, st.builds, folderPath)}
      ${st.prepared ? `<p>Prepared files: <strong>${esc(size(st.prepared.bytes))}</strong>. Build folder: <strong>${esc(size(st.prepared.build_bytes))}</strong>. Build copy: <strong>${esc(size(st.prepared.copy_bytes || 0))}</strong>.</p><button data-clear-prepared="${esc(this.p)}">Clear prepared files</button><button data-clear-build="${esc(this.p)}">Clear this project’s build folder</button>` : ""}
      ${st.files.length ? recentRows(st.files, (f) => `<li><span class="t">${esc(f.file.split("/").at(-1))}</span>
        <span class="actions flush">${f.exists ? `<button class="quiet" data-reveal data-file="${esc(f.file)}">Show in Finder</button>` : ""}<button class="quiet" data-kept-delete="${esc(f.file)}">${f.exists ? "Delete" : "Forget"}</button></span><span class="sub meta-line"><span>${esc(f.name)}${f.build ? ", build " + esc(f.build) : ""}</span><span>Made ${esc(when(f.at))}</span><span>${f.exists ? esc(size(f.bytes)) : "No longer on disk"}</span></span></li>`, "rows", "kept-more") : `<p class="soft">No made files are being kept.</p>`}
      ${st.copy ? `<p class="inset-top">Foreman's release copy takes <strong>${esc(size(st.copy.bytes))}</strong>. It holds the installed packages and build leftovers that make the next release faster, and the files above.</p>${folderPath(st.copy.path)}
        <div class="actions"><button data-kept-copy ${live || m?.running || this.data.android_state?.running ? "disabled" : ""}>Remove the release copy</button></div>
        <p class="hint">Removing it also deletes the files above. Nothing in your checkout or on Develop changes, and Foreman rebuilds the copy the next time you cut a build, which makes that build slower. The size counts large asset folders in full even though they share disk space with your checkout.</p>` : ""}</div>` : this.storageError
      ? `<p class="inline-error" role="alert">${esc(this.storageError)} Close and reopen this section to try again.</p>`
      : `<p class="hint" role="status">Loading storage…</p>`;
    const storage = `<section class="sheet"><details class="adv" id="release-storage"><summary>Kept on this Mac</summary>${kept}</details></section>`;
    const last = !live && s?.ok ? `<details class="adv card" id="last-build"><summary>Last build ${esc(s.build || "")} ${esc(when(s.finished || s.since))}</summary>
      <p>Build ${esc(s.build || "(number unknown)")} went out from ${esc(s.branch || base)} with ${shipped} ${shipped === 1 ? "task" : "tasks"}.</p>${stepper}${skipped}${log}</details>`
      : s?.ok === false && !baseLive ? `<section class="card stack"><h2 class="stage-failure">Last release failed</h2>
        <div class="prose">${md(s.result || "Review the build log for details.")}</div>${stepper}${log}<div><button data-release-ask>Ask an agent what went wrong</button></div></section>` : baseLive ? log : "";
    const baseHtml = `${summary}${last}${preflight}${previous}${history}`;
    const featureHtml = featuresModule.featureReleaseSection(this.data, { ...this, busy: this.busy || this.data.android_state?.running }, failed, warned, esc,
      feature ? releaseStepper(this.data.feature_progress, feature.running, feature.output, feature.replaced) : "");
    const [leadPart, basePart] = featuresModule.releaseOrder(this.lead, featureHtml, baseHtml, esc(base));
    patch(leadEl, leadPart);
    patch(el, basePart + jira + share + storage);
    el.querySelector("#release-storage").ontoggle = ({ target }) => {
      if (target.open && !this.storage) void this.loadStorage();
    };
    featuresModule.bindFeatureRelease(view, bind, (branch, control) => this.act(false, warned, branch, control));
    featuresModule.bindFeatureNotes(view, this, api);
    bind(view.querySelector("#feature-release-branch"), "change", event => {
      this.selectedFeature = event.target.value;
      if (!this.selectedFeature) this.featureNotes = { ...this.featureNotes, branch: null, loading: false, error: "" };
      this.paint();
    });
    bind(el.querySelector("[data-release-check]"), "click", event => this.checkRelease(event.currentTarget));
    el.querySelectorAll("[data-preflight-share]").forEach((button) => bind(button, "click", async () => {
      const p = this.p, path = button.dataset.preflightShare; this.sharing = true; this.error = null; button.disabled = true; button.textContent = "Adding the file…";
      try { const { project } = await api(`/api/projects/${encodeURIComponent(p)}`); await api(`/api/projects/${encodeURIComponent(p)}`, { method: "PUT", body: { share: [...new Set([...(project.share || []), path])] }, action: { control: button, managed: true } }); await this.checkPreflight(true); }
      catch (e) { this.error = e.message; } finally { this.sharing = false; button.disabled = false; if (current === this && this.p === p) this.paint(true); }
    }));
    const ta = document.getElementById("rel-notes");
    if (ta) ta.oninput = () => {
      this.notes = ta.value;
      this.edits.set(this.p, { text: ta.value, released: this.data.state?.ok ? this.data.state.finished : undefined });
      this.paintAndroid?.(ta.value);
      const alert = el.querySelector("#rel-notes-file-warning");
      if (alert) {
        const edited = notesEntry(n, ta.value, new Date(), notesTimeZone);
        const code = el.querySelector("#rel-notes-file code");
        const preview = el.querySelector("#rel-preview");
        if (preview) preview.textContent = edited.notes.join("\n\n") || "Add notes above to preview them.";
        if (code) code.textContent = JSON.stringify(edited, null, 2);
        alert.textContent = repoNotesWarning(edited);
        alert.hidden = !alert.textContent;
      }
    };
    bind(el.querySelector("[data-rewrite-notes]"), "click", event => this.writeNotes(true, event.currentTarget));
  },
};

function releaseClick(target, page) {
  const kd = target.closest("[data-kept-delete]"), kc = target.closest("[data-kept-copy]");
  if (kd || kc) {
    const v = page; v.error = null;
    if (kc && !kc.dataset.sure) { kc.dataset.sure = "1"; kc.textContent = "Press again to remove it for good"; return true; }
    api(`/api/projects/${encodeURIComponent(v.p)}/release/storage/${kd ? "file" : "copy"}`, { method: "DELETE", body: kd ? { file: kd.dataset.keptDelete } : {} }).then((st) => { v.storage = st; }).catch((ex) => { v.error = ex.message; }).finally(() => v.paint(true));
    return true;
  }
  const mk = target.closest("[data-make]"), rv = target.closest("[data-reveal]");
  if (mk || rv) {
    const v = page; v.error = null; v.busy = true; v.releaseAction = mk ? "Starting the build…" : "Opening Finder…"; v.paint();
    api(`/api/projects/${encodeURIComponent(v.p)}/release/${mk ? "make" : "reveal"}`, {
      method: "POST", body: mk ? { name: mk.dataset.make } : (rv.dataset.file ? { file: rv.dataset.file } : {}), action: { control: mk || rv, managed: true },
    }).catch(ex => { v.error = ex.message; }).finally(() => { v.busy = v.releaseAction = false; v.refresh(); });
    return true;
  }
  const push = target.closest("[data-release-push]");
  if (push) {
    const v = page; v.error = null; v.busy = true; v.releaseAction = "Pushing the version commit…"; v.paint();
    api(`/api/projects/${encodeURIComponent(v.p)}/release/push`, {
      method: "POST", body: { feature: push.dataset.releasePush || undefined }, action: { control: push, managed: true },
    }).catch(ex => { v.error = ex.message; }).finally(() => { v.busy = v.releaseAction = false; v.refresh(null, true); });
    return true;
  }
  const ask = target.closest("[data-release-ask]");
  if (ask) {
    const v = page, failed = ask.dataset.releaseAsk === "feature" ? v.data?.feature_state : v.data?.state;
    const out = (failed?.output || "").split("\n").slice(-60).join("\n");
    try { sessionStorage.setItem("foreman-chat-draft-project-" + v.p, `The release for this project failed. Work out why from the output below, look at the code if you need to, and tell me exactly what to change: a file in the project, the release command, or the git-ignored files Foreman copies into its working copies. Do not change anything yet.\n\nLast output of the release command:\n${out}`); } catch {}
    go(`/p/${v.p}/chat`); return true;
  }
  const relStart = target.closest("[data-release-start]"), relStop = target.closest("[data-release-stop]");
  if (relStart && featuresModule.confirmBaseCut(page)) return true;
  if (relStart || relStop) { page.act(Boolean(relStop), relStart?.dataset.releaseStart === "anyway", undefined, relStart || relStop); return true; }
}
