import { runningStatus } from "./release-status.js";
import { agentsField } from "./team.js";
import { projectTabs } from "./project-tabs.js";
import { view, pdot, projectName, featuresModule, go, current, rememberDependencies, tnum, patch, remember, store, waitingRow, unreadFor, steady, row, recentRows, finishedRow, bind, boardStopAdvice, paintNav } from "./app.js";
import { needsRow, snoozed } from "./needs-row.js";
import { compactStageRail, duration } from "./stage-rail.js";
import { picturesStep, picturesTask } from "./page-task-stop.js";
import { imagePreview } from "./ui-helpers.js";
import { esc, api, section, tokens } from "./view-helpers.js";

function projectComposer(branchOptions, otherProjects) {
  return `<form class="composer" id="composer" autocomplete="off">
    <div class="project-compose-row">
      <label for="c-title">New task</label>
      <input class="title-input" id="c-title" type="text" placeholder="What needs doing?" maxlength="140">
      <button class="primary" id="c-go" aria-controls="c-extra" aria-expanded="false">Add task</button>
    </div>
    <div id="c-extra" class="stack" hidden>
      <fieldset class="task-kind"><legend>I'd like to</legend><div class="task-kind-options"><label><input type="radio" name="c-kind" value="change" checked> Change something</label><label><input type="radio" name="c-kind" value="research"> Research a question</label></div></fieldset>
      <p class="hint" id="c-kind-hint">Describe what should change and how you will check it.</p>
      <p class="hint" id="c-pictures-hint" hidden></p>
      <div id="c-deep-field" hidden><label class="pick"><input type="checkbox" id="c-deep-review" aria-describedby="c-deep-hint"> Deep review</label>
        <p class="hint" id="c-deep-hint">Use the strongest available model for a thorough review.</p>
        ${agentsField("c-team-choice")}</div>
      <div id="c-second-field" hidden><label class="pick"><input type="checkbox" id="c-second-opinion" aria-describedby="c-second-hint"> Second opinion</label>
        <p class="hint" id="c-second-hint">A model from another provider checks the first report against the code. This gets one extra Deep review allowance.</p></div>
      <div id="c-lane-field"><label for="c-lane">How to run it</label><select id="c-lane" aria-describedby="c-lane-hint"><option value="">Automatic</option><option value="fast">Quick change</option><option value="full">Full process</option></select><p id="c-lane-hint" class="hint">Automatic follows the project setting. Quick change starts coding immediately and adds full checks if the finished change exceeds the limits. Full process starts with a plan.</p></div>
      <div><label for="c-req">Details</label><textarea id="c-req" rows="3" placeholder="What's wrong or wanted, and how you'll know it's right. Paste or drop screenshots here."></textarea></div>
      <details class="adv" id="c-also-field">
        <summary>Also read other projects</summary>
        <p class="hint">Agents on this task can read each ticked project's folder as it is now, plus its Git history. They cannot change anything there, and secret files stay hidden. Off by default.</p>
        <div class="stack">${otherProjects.map(({ id, name }) =>
          `<label class="pick"><input type="checkbox" value="${esc(id)}"> ${esc(name)}</label>`).join("") || '<p class="empty">No other projects on this board.</p>'}</div>
      </details>
        <div><label for="c-feature">Add to a feature</label>
          <select id="c-feature" aria-describedby="c-feature-hint"><option value="">Project base</option></select>
          <p class="hint" id="c-feature-hint">Choose a feature to start and land this task on its branch.</p></div>
      ${branchOptions}
      <div class="files" id="c-files"></div>
      <p class="hint" id="c-files-hint" hidden>These files will be attached to the task. Press × to remove one.</p>
      <div class="composer-foot">
        <button type="button" id="c-attach">Attach files</button><input id="c-file" type="file" multiple hidden>
        <span class="actions flush"><button id="c-backlog" aria-describedby="c-backlog-hint">Save to backlog</button><button type="button" class="quiet" id="c-close">Cancel</button></span>
      </div>
      <p class="hint" id="c-backlog-hint">Save to backlog keeps the task without starting it.</p>
    </div>
    <p class="inline-error" id="c-err" role="alert" hidden></p>
  </form>`;
}

function projectRelease(href, release, count, error) {
  const build = release?.next_build;
  const lastBuild = release?.state?.ok && release.state.build;
  const stages = (release?.progress?.stages || []).map(stage => ({
    ...stage, state: stage.state === "failed" ? "stuck" : stage.state,
  }));
  const running = runningStatus(release);
  return `<section class="card project-summary"><h2>Release</h2>
    <p>${build ? `Build ${esc(build)}, ` : ""}${count ? `${count} ${count === 1 ? "task" : "tasks"} ready to go out` : "There is nothing new to send."}</p>
    ${compactStageRail(stages, esc)}
    <p class="hint${release?.state?.ok === false && !running ? " board-failed" : ""}">${error ? "Could not load build status. Open Release to try again." : !release ? "Loading build status…" : running ? "A build is running." : release.state?.ok === false ? "The last build failed. Open Release for details." : lastBuild ? `Build ${esc(lastBuild)} went out.` : "Open Release to review checks and notes."}</p>
    <a class="btn${running || count ? " board-primary" : ""}" href="${href}${running ? "#" + running : ""}">${running ? "View release" : build && count ? `Cut build ${esc(build)}` : "Open Release"}</a></section>`;
}

function featureProgress(stories) {
  const groups = new Map();
  const stages = stories.map(task => {
    const state = task.state === "stuck" ? "stuck" : task.state === "done" ? "done" : task.state === "cancelled" ? "skipped"
      : task.needs_you ? "waiting on you" : ["planning", "running", "checking", "landing"].includes(task.state) ? "in progress" : "not started";
    const label = task.state === "ready" && task.needs_you ? "ready to accept" : task.state === "plan-ready" ? "plans waiting on you"
      : task.state === "cancelled" ? "cancelled" : task.state === "queued" ? "queued" : state;
    groups.set(label, (groups.get(label) || 0) + 1);
    return { name: task.title, state };
  });
  return `${compactStageRail(stages, esc)}<p>${stories.length} ${stories.length === 1 ? "story" : "stories"}${groups.size ? ": " + [...groups].map(([label, count]) => `${count} ${count === 1 && label === "plans waiting on you" ? "plan waiting on you" : label}`).join(", ") : ""}</p>`;
}

function projectNeedsRow(t, now) {
  return t.stale ? waitingRow(t, true) : needsRow(t, { advice: boardStopAdvice(t), now, showProject: false, snooze: true });
}

export const project = {
    files: [], readingFiles: 0,
    async load({ p }) {
      this.p = p; this.data = null; this.releaseData = null; this.releaseError = false; this.files = [];
      view.innerHTML = `
        <div class="page-head project-head"><h1 class="pc-title"><span id="p-dot">${pdot(p)}</span><span id="p-name">${esc(projectName(p))}</span></h1><nav id="p-tools" class="project-tabs" aria-label="Project pages"></nav></div>
        ${projectComposer(featuresModule.taskBranchOptions(), store.overview.projects.filter(project => project.id !== p))}
        <div id="p-body" class="stack"><p class="empty">Loading…</p></div>
        <div class="grid project-summaries"><div id="p-base-try"><p class="hint project-summary" role="status">Checking the base branch…</p></div><div id="p-release" hidden></div><div id="feature-list"></div></div>
        ${featuresModule.featureSection()}
        <div id="p-more" class="stack"></div>`;
      this.finishedLimit = 5;
      this.finishedBusy = false;
      this.finishedError = null;
      featuresModule.bindProjectFeatures(p, api, go, () => this.p === p && current === this && this.refresh(false, false, true));
      this.localTry = featuresModule.bindBaseTry(document.getElementById("p-base-try"), p, api, go, esc, true, patch);
      this.wireComposer();
      await this.refresh();
    },
    wireComposer() {
      const form = document.getElementById("composer"), err = document.getElementById("c-err"), filesEl = document.getElementById("c-files");
      const title = document.getElementById("c-title"), extra = document.getElementById("c-extra");
      const addButton = document.getElementById("c-go");
      const expand = (open) => {
        extra.hidden = !open;
        addButton.setAttribute("aria-expanded", String(open));
      };
      title.addEventListener("focus", () => expand(true));
      document.getElementById("c-close").addEventListener("click", () => {
        addButton.focus();
        expand(false);
      });
      document.getElementById("c-attach").addEventListener("click", () => document.getElementById("c-file").click());
      const after = document.getElementById("c-after"), afterList = document.getElementById("c-after-list");
      const options = document.getElementById("c-options");
      const branch = document.getElementById("c-from"), branchStatus = document.getElementById("c-from-empty");
      let branchesLoaded = false, branchesLoading = false;
      options.addEventListener("toggle", async () => {
        if (!options.open || branchesLoaded || branchesLoading) return;
        branchesLoading = true;
        branchStatus.hidden = false;
        branchStatus.textContent = "Loading branches…";
        try {
          const { branches } = await api(`/api/projects/${encodeURIComponent(this.p)}?view=branches`);
          branch.innerHTML = '<option value="">None</option>' + branches.map(name => `<option value="${esc(name)}">${esc(name)}</option>`).join("");
          branch.disabled = false;
          branchStatus.hidden = branches.length > 0;
          branchStatus.textContent = "No other branches in this project.";
          branchesLoaded = true;
        } catch (error) { branchStatus.textContent = error.message + " Close and reopen this section to try again."; }
        finally { branchesLoading = false; }
      });
      const selectedAfter = () => [...afterList.querySelectorAll("input:checked")];
      const alsoField = document.getElementById("c-also-field");
      const selectedAlso = () => [...alsoField.querySelectorAll("input:checked")];
      const updateAfter = () => {
        const selected = selectedAfter();
        document.getElementById("c-after-sum").textContent = selected.map(input => input.value).join(", ") || "None";
        afterList.querySelectorAll("input").forEach(input => { input.disabled = selected.length >= 10 && !input.checked; });
      };
      afterList.addEventListener("change", updateAfter);
      after.addEventListener("keydown", (e) => {
        if (e.key !== "Escape" || !after.open) return;
        e.preventDefault();
        after.open = false;
        after.querySelector("summary").focus();
      });
      const researchSelected = () => form.querySelector('input[name="c-kind"]:checked').value === "research";
      const details = document.getElementById("c-req"), pictures = document.getElementById("c-pictures-hint");
      const updatePictures = this.updatePictures = () => {
        pictures.hidden = researchSelected() || !picturesTask(title.value + " " + details.value);
        if (!pictures.hidden) pictures.textContent = picturesStep(this.data?.picture_update);
      };
      title.addEventListener("input", updatePictures);
      details.addEventListener("input", updatePictures);
      const deepReview = document.getElementById("c-deep-review");
      const teamChoice = document.getElementById("c-team-choice");
      const secondOpinion = document.getElementById("c-second-opinion");
      const secondField = document.getElementById("c-second-field");
      const updateSecondOpinion = this.updateSecondOpinion = () => {
        secondField.hidden = !(researchSelected() && deepReview.checked && this.data?.second_opinion_available);
        if (secondField.hidden) secondOpinion.checked = false;
      };
      deepReview.addEventListener("change", updateSecondOpinion);
      const updateKind = () => {
        const research = researchSelected();
        document.getElementById("c-lane-field").hidden = research;
        document.getElementById("c-deep-field").hidden = !research;
        updateSecondOpinion();
        form.querySelector('label[for="c-title"]').textContent = research ? "Question" : "New task";
        document.getElementById("c-title").placeholder = research ? "What would you like to find out?" : "What needs doing?";
        document.getElementById("c-req").placeholder = research ? "Add context or anything you'd like investigated. Paste or drop screenshots here." : "What's wrong or wanted, and how you'll know it's right. Paste or drop screenshots here.";
        document.getElementById("c-kind-hint").textContent = research
          ? "Get a report with sources and suggested next steps. Research never changes code. It cannot open local ports, start a browser or simulator, build or install. To see the app running, use Try it on a task. To measure or change something, add a Change task instead."
          : "Describe what should change and how you will check it.";
        updatePictures();
        document.getElementById("c-go").textContent = research ? "Start research" : "Add task";
      };
      form.querySelectorAll('input[name="c-kind"]').forEach(input => input.addEventListener("change", updateKind));
      try {
        const key = "foreman-new-task-draft-" + this.p, draft = JSON.parse(sessionStorage.getItem(key) || 'null');
        if (draft) {
          sessionStorage.removeItem(key);
          document.getElementById("c-title").value = draft.title || '';
          document.getElementById("c-req").value = draft.request || '';
          form.querySelector(`input[name="c-kind"][value="${draft.kind === 'research' ? 'research' : 'change'}"]`)?.click();
          updateKind();
          expand(true);
        }
      } catch {}
      const showFiles = () => {
        filesEl.innerHTML = this.files.map((f, i) => `<span class="${f.preview ? "thumb" : "chip"}">${f.preview ? imagePreview(f.preview, f.name) : esc(f.name)} <button type="button" class="${f.preview ? "thumb-remove" : "quiet"}" data-remove-file="${i}" aria-label="Remove ${esc(f.name)}">×</button></span>`).join("");
        form.querySelector("#c-files-hint").hidden = !this.files.length;
      };
      filesEl.addEventListener("click", (e) => {
        const button = e.target.closest("[data-remove-file]");
        if (!button) return;
        const index = Number(button.dataset.removeFile);
        this.files.splice(index, 1);
        showFiles();
        const next = filesEl.querySelectorAll("[data-remove-file]")[Math.min(index, this.files.length - 1)];
        (next || form.querySelector("#c-go")).focus();
      });
      const add = async (list) => {
        if (list.length) expand(true);
        for (const f of list) {
          this.readingFiles++;
          const dataUrl = await new Promise((ok) => {
            const r = new FileReader();
            r.onload = () => ok(String(r.result));
            r.onerror = r.onabort = () => ok(null);
            r.readAsDataURL(f);
          }).finally(() => this.readingFiles--);
          if (!dataUrl) continue;
          this.files.push({ name: f.name || `pasted-${this.files.length + 1}.png`, base64: dataUrl.split(",")[1] || "", preview: f.type.startsWith("image/") ? dataUrl : "" });
        }
        showFiles();
      };
      document.getElementById("c-file").addEventListener("change", (e) => { add([...e.target.files]); e.target.value = ""; });
      form.addEventListener("paste", (e) => { const fs = [...(e.clipboardData?.files || [])]; if (fs.length) { e.preventDefault(); add(fs); } });
      form.addEventListener("dragover", (e) => { e.preventDefault(); form.classList.add("drag"); });
      form.addEventListener("dragleave", () => form.classList.remove("drag"));
      form.addEventListener("drop", (e) => { e.preventDefault(); form.classList.remove("drag"); add([...e.dataTransfer.files]); });
      const feature = document.getElementById("c-feature");
      feature.addEventListener("change", () => this.paint());
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        if (extra.hidden && !title.value.trim() && !document.getElementById("c-req").value.trim()) {
          title.focus();
          return;
        }
        const req = document.getElementById("c-req"), btn = addButton;
        if (!title.value.trim() && !req.value.trim()) { err.textContent = "Enter a title or describe the task in Details."; err.hidden = false; req.focus(); return; }
        btn.disabled = true; document.getElementById("c-backlog").disabled = true; btn.textContent = "Adding…"; err.hidden = true;
        try {
          const research = researchSelected();
          await api(`/api/projects/${encodeURIComponent(this.p)}/tasks`, { method: "POST", body: {
            ...featuresModule.taskBranchFields(feature), title: title.value.trim(), request: req.value,
            ...(research ? { kind: "research", team_choice: teamChoice.value, deep_review: deepReview.checked, second_opinion: !secondField.hidden && secondOpinion.checked }
              : { lane: form.querySelector("#c-lane").value || undefined }),
            attachments: this.files.map(({ name, base64 }) => ({ name, base64 })), backlog: e.submitter?.id === "c-backlog",
            also_read: selectedAlso().map(input => input.value),
            after: selectedAfter().map(input => input.value), links: document.getElementById("c-links").value.split("\n"),
          } });
          selectedAfter().forEach(input => { input.checked = false; });
          selectedAlso().forEach(input => { input.checked = false; });
          alsoField.open = false;
          updateAfter(); after.open = false;
          featuresModule.resetTaskBranches(feature); title.value = ""; req.value = ""; document.getElementById("c-links").value = ""; this.files = []; showFiles();
          deepReview.checked = false;
          teamChoice.value = "auto";
          updateSecondOpinion();
          options.open = false;
          expand(false);
          btn.disabled = false;
          btn.focus();
          await this.refresh();
        } catch (ex) { err.textContent = ex.message; err.hidden = false; }
        btn.disabled = false; document.getElementById("c-backlog").disabled = false; updateKind();
      });
    },
    async refresh(tasksOnly = false, loadingMore = false, ownerAction = false) {
      const partial = tasksOnly && this.data;
      const releaseRequest = partial ? null : (this.releaseRequest = {});
      const request = this.projectRequest = api(`/api/projects/${encodeURIComponent(this.p)}?view=${partial ? "project-tasks" : "project"}&finished=${this.finishedLimit}`);
      try {
        const data = await request;
        if (this.localTry) await this.localTry;
        if (this.projectRequest !== request) return;
        this.data = partial ? { ...this.data, ...data } : data;
        await rememberDependencies(this.data.tasks, this.data.tasks);
        this.error = this.finishedError = null;
      } catch (e) {
        if (this.localTry) await this.localTry;
        if (this.projectRequest !== request) return;
        if (loadingMore) this.finishedError = e.message;
        else this.error = e.message;
      }
      if (this.projectRequest !== request || current !== this) return;
      if (!partial && !this.error) {
        this.updateSecondOpinion();
        this.updatePictures();
      }
      this.paint(ownerAction);
      if (!partial && this.data?.project.release && !this.error) void this.refreshRelease(releaseRequest);
    },
    async refreshRelease(releaseRequest) {
      const p = this.p;
      try {
        const release = await api(`/api/projects/${encodeURIComponent(p)}/release`);
        if (this.p !== p || current !== this || this.releaseRequest !== releaseRequest) return;
        this.releaseData = release;
        this.releaseError = false;
      } catch {
        if (this.p !== p || current !== this || this.releaseRequest !== releaseRequest) return;
        this.releaseError = true;
      }
      this.paint();
    },
    paint() {
      const body = document.getElementById("p-body"); if (!body) return;
      const more = document.getElementById("p-more");
      if (this.error) {
        patch(more, "");
        return patch(body, `<p class="inline-error" role="alert">${esc(this.error)}</p>`);
      }
      if (!this.data) return;
      const { project, tasks, features = [] } = this.data; remember(tasks);
      if (this.data.deep_review_budget) {
        const { minutes, tokens: limit } = this.data.deep_review_budget;
        const time = minutes % 60 === 0 ? `${minutes / 60} h` : `${minutes} min`;
        document.getElementById("c-deep-hint").textContent = `Use the strongest available model for a thorough review, up to ${time} and ${tokens(limit)} tokens. Change these limits in Settings under Agents and models.`;
      }
      featuresModule.showFeatures(features, tasks, esc, patch, featureProgress, this.data.earlier_feature_stories, this.p);
      const feature = document.getElementById("c-feature");
      const laneSelect = document.getElementById("c-lane");
      laneSelect.querySelector('[value="fast"]').disabled = Boolean(project.fast_lane?.off);
      if (project.fast_lane?.off && laneSelect.value === "fast") laneSelect.value = "";
      patch(document.getElementById("p-name"), esc(project.name)); document.title = project.name + " — Foreman";
      patch(document.getElementById("p-dot"), pdot(this.p));
      const base = `/p/${encodeURIComponent(this.p)}`;
      const ownerItems = (store.overview.waiting || []).filter(item => item.project === this.p);
      patch(document.getElementById("p-tools"), projectTabs({ base, p: this.p, current: "tasks", tasks, esc, store, unreadFor }));
      const releaseHost = document.getElementById("p-release");
      releaseHost.hidden = !project.release;
      if (project.release) patch(releaseHost, projectRelease(base + "/release", this.releaseData, this.data.release_count ?? 0, this.releaseError));
      const by = (f) => tasks.filter((t) => !t.declined && f(t)).sort((a, b) => b.updated.localeCompare(a.updated));
      const afterList = document.getElementById("c-after-list");
      const candidates = by((t) => (t.feature || "") === feature.value && !["done", "cancelled", "declined"].includes(t.state));
      const candidateIds = candidates.map(t => t.id).sort().join(" ");
      if (afterList.dataset.ids !== candidateIds) {
        const selected = new Set([...afterList.querySelectorAll("input:checked")].map(input => input.value));
        patch(afterList, candidates.map(t => `<label data-key="${esc(t.id)}" class="pick"><input type="checkbox" value="${esc(t.id)}" ${selected.has(t.id) ? "checked" : ""}> ${esc(t.title)} ${tnum(t.id)}</label>`).join("") || `<p class="empty">No open tasks to wait for.</p>`);
        afterList.dataset.ids = candidateIds;
        afterList.dispatchEvent(new Event("change"));
      }
      const needs = by((t) => t.needs_you), working = by((t) => !t.backlog && !t.needs_you && (["planning", "queued", "running", "checking", "landing"].includes(t.state) || (t.kind === "research" && t.state === "ready")));
      const now = Date.now(), awake = needs.filter(t => !snoozed(t, now)), sleeping = needs.filter(t => snoozed(t, now));
      const needsRows = items => `<ul class="rows project-needs">${items.map(t => projectNeedsRow(t, now)).join("")}</ul>`;
      const repaintSnooze = () => { this.snoozeChanged = true; this.paint(); paintNav(); };
      clearTimeout(this.snoozeTimer);
      const ends = sleeping.filter(t => t.snooze.until).map(t => Date.parse(t.snooze.until));
      if (ends.length) this.snoozeTimer = setTimeout(repaintSnooze, Math.max(0, Math.min(...ends) - Date.now()));
      const priority = (a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.created.localeCompare(b.created);
      const waiting = by((t) => t.state === "inbox" && !t.backlog).sort(priority);
      const finished = by((t) => ["done", "cancelled"].includes(t.state));
      const weekStart = new Date();
      weekStart.setHours(0, 0, 0, 0);
      weekStart.setDate(weekStart.getDate() - (weekStart.getDay() + 6) % 7);
      const thisWeek = finished.filter(t => t.kind !== "research" && t.state === "done" && Date.parse(t.updated) >= +weekStart);
      const older = finished.filter(t => (t.kind !== "research" || t.state === "cancelled") && !thisWeek.includes(t));
      const reports = by(t => t.kind === "research" && ["ready", "done"].includes(t.state));
      const limit = project.gates?.landing_limit ?? 0;
      const onTheWay = tasks.filter(t => !t.backlog && !t.kind && t.feature_work !== "try" && ["checking", "ready", "landing"].includes(t.state)).length;
      const landingHint = limit ? `<p class="hint">${onTheWay} ${onTheWay === 1 ? "task" : "tasks"} built and not yet landed (limit ${limit}). At the limit, other tasks wait their turn.</p>` : "";
      const queueLine = t => {
        if (["inbox", "queued"].includes(t.state) && (t.overlap || t.after?.length)) return;
        const stage = t.stages?.find(s => s.waiting_reason || s.state === "in progress");
        if (stage?.waiting_reason) return stage.waiting_reason;
        if (t.state !== "checking") return;
        const label = stage?.label || store.activity.get(t.id) || "";
        const live = store.overview.running?.find(task => task.id === t.id)?.stages?.find(s => s.current && s.name === stage?.name);
        const left = live?.waiting_reason ? undefined : live?.remaining_ms;
        return left > 0 && !/\bleft\b/i.test(label) ? `${label ? label + ", " : ""}${left < 60000 ? "less than a minute" : "about " + duration(left)} left` : label;
      };
      const finishedRows = (items) => `<ul class="rows">${items.map(t => finishedRow(t, { where: false })).join("")}</ul>`;
      patch(body, `
        ${awake.length || ownerItems.length ? section("Needs you", awake.length + ownerItems.length, needsRows([...awake, ...ownerItems]), "section-group") : ""}
        ${sleeping.length ? `<details class="adv" data-key="snoozed"><summary>Snoozed: ${sleeping.length}</summary>${needsRows(sleeping)}</details>` : ""}
        ${section("In motion", working.length || null, landingHint + (working.length ? `<ul class="rows">${steady(working).map((t) => row(t, { where: false, move: true, sub: queueLine(t) })).join("")}</ul>` : `<p class="empty">Add a task above to see its progress here.</p>`))}`, undefined, this.snoozeChanged);
      this.snoozeChanged = false;
      body.querySelectorAll("[data-snooze]").forEach(button => bind(button, "click", async () => {
        const row = button.closest("li"), id = row.dataset.key;
        try {
          const result = await api(`/api/tasks/${encodeURIComponent(id)}/snooze`, { method: "POST", body: { for: button.dataset.snooze }, action: { control: button, busy: "Saving snooze…", error: row.querySelector('[role="alert"]') } });
          for (const task of [...this.data.tasks, ...store.overview.needs_you, ...store.overview.running]) {
            if (task.id === id) task.snooze = result.snooze;
          }
          repaintSnooze();
        } catch {}
      }));
      patch(more, `
        ${waiting.length ? section("Waiting to start", waiting.length, recentRows(waiting, (t) => row(t, { where: false, move: true, sub: queueLine(t) }), "rows", "waiting-more")) : ""}
        <p id="project-backlog" data-key="Backlog"><a href="${base}/tickets">Open Backlog and Jira</a></p>
        <details class="adv" data-key="Done this week"><summary>Done this week, ${thisWeek.length}${this.data.finished_count > finished.length ? " shown" : thisWeek.length === 1 ? " task" : " tasks"}</summary>
          ${thisWeek.length ? finishedRows(thisWeek) : '<p class="empty">No completed tasks this week.</p>'}
          ${older.length ? `<details class="adv"><summary>Earlier or cancelled tasks</summary>${finishedRows(older)}</details>` : ""}</details>
        <details class="adv" data-key="Research reports"><summary>Research reports (${reports.length} shown)</summary>
          ${reports.length ? finishedRows(reports) : '<p class="empty">Finished research reports will appear here.</p>'}</details>
        ${this.data.finished_count > finished.length ? `<button type="button" data-more-finished ${this.finishedBusy ? "disabled" : ""}>${this.finishedBusy ? "Loading finished tasks…" : "Show more finished tasks and reports"}</button>` : ""}
        ${this.finishedError ? `<p class="inline-error" role="alert">${esc(this.finishedError)} Try Show more finished tasks and reports again.</p>` : ""}
        ${this.data.local_base ? `<p class="hint" role="status">${esc(this.data.local_base.text)}</p>` : ""}
        ${!project.checks?.length && !["types", "lint", "tests"].some(key => project.gates?.[key]) ? `<p class="hint">This project has no checks, so tasks land without being tested. <a href="${base}/settings#pf-setup-review">Set them up</a></p>` : ""}`);
      const moreFinished = more.querySelector("[data-more-finished]");
      if (moreFinished) moreFinished.onclick = async () => {
        this.finishedBusy = moreFinished.disabled = true;
        moreFinished.textContent = "Loading finished tasks…";
        this.finishedError = null;
        this.finishedLimit = finished.length + 5;
        try { await this.refresh(true, true); }
        finally { this.finishedBusy = false; this.paint(); }
      };
    },
  };
