import { projectTeamField } from "./team.js";
import { esc, store, pcOf, PROJECT_COLORS, jiraKeys, modelRuleFields, testFileLimits } from "./app.js";
import { retentionField } from "./setup.js";

function releaseTargetOptions(targets, selected) {
  return '<option value="">Find it automatically</option>' + targets.map(({ name }) =>
    `<option value="${esc(name)}"${name === selected ? " selected" : ""}>${esc(name)}</option>`).join("");
}

export function readAutomaticPlanApproval() {
  return { approve_plans_automatically: document.getElementById("pf-auto-plan")?.checked };
}

export function projectFieldGroups(pr, branches) {
  const base = branches?.length
    ? `<select id="pf-base">${branches.map((b) => `<option ${b === pr.base ? "selected" : ""}>${esc(b)}</option>`).join("")}</select>`
    : `<input id="pf-base" class="path" type="text" value="${esc(pr.base || "")}" placeholder="The repository's main branch">`;
  return {
    basics: `${store.overview.self_update?.self_project === pr.id ? "<p>This is the Foreman you are using</p>" : ""}
    <div class="two"><div><label for="pf-name">Name</label><input id="pf-name" type="text" value="${esc(pr.name || "")}" required><p class="hint">This name appears on the board.</p></div><div><label for="pf-base">Start new work from</label>${base}<p class="hint">The branch each task begins from.</p></div></div>
    <div><label for="pf-task-prefix">Task number prefix</label><input id="pf-task-prefix" type="text" value="${esc(pr.task_prefix || "")}" placeholder="${esc((pr.id || "").split("-")[0])}" aria-describedby="pf-task-prefix-help">
    <p class="hint" id="pf-task-prefix-help">Letters and digits that start new task numbers, for example react-0076. Existing tasks keep their numbers. Leave empty to use the start of the project id.</p></div>
    <div><label><input type="checkbox" id="pf-keep-local" role="switch" ${pr.keep_local_base !== false ? "checked" : ""}> Keep my local base branch up to date</label><p class="hint">After Foreman pushes, it fast-forwards this branch in your own folder. It never merges, resets or switches branches, and leaves the branch alone if you have changes.</p></div>
    ${pr.id ? `<div class="setting-row"><div><strong id="pf-color-label">Project colour</strong></div><div class="setting-control"><div class="swatches" role="radiogroup" aria-labelledby="pf-color-label" aria-describedby="pf-color-help">${PROJECT_COLORS.map((c) => `<label title="${c}"><input type="radio" name="pf-color" value="${c}" ${(pr.color || pcOf(pr.id)) === c ? "checked" : ""}><span style="--pc:var(--pc-${c})"></span><span class="sr">${c}</span></label>`).join("")}</div><p class="hint" id="pf-color-help">Marks this project’s name and tasks.</p></div></div>` : ""}`,
    build: `<details class="adv" data-build-gate><summary>Build gate</summary><div class="form">
      <label><input type="checkbox" id="pf-build-enabled" role="switch" aria-describedby="pf-build-hint" ${pr.build_gate?.enabled ? "checked" : ""}> Compile the app when a task changes native files</label>
      <p class="hint" id="pf-build-hint">Foreman compiles native changes for the simulator before the task reaches Ready. JavaScript-only changes skip this check.</p>
      ${pr.id ? '<div class="actions flush"><button type="button" class="quiet" disabled>Use the detected command</button></div><p class="hint" data-build-detection role="status">Looking for a simulator compile command…</p>' : ""}
      <div><label for="pf-build-command">Simulator compile command</label><input id="pf-build-command" class="path" type="text" value="${esc(pr.build_gate?.command || "")}" aria-describedby="pf-build-command-hint"><p class="hint" id="pf-build-command-hint">Use a command that compiles without signing, installing or launching the app.</p></div>
      <p class="hint" data-build-time></p>
    </div></details>
    ${pr.id ? `<details class="adv" id="release-launch" data-release-launch><summary>Release build launch check</summary><div class="form">
      <label><input type="checkbox" id="pf-release-launch-check" role="switch" aria-describedby="pf-release-launch-check-hint" ${pr.release_launch_check === true ? "checked" : ""}> Check release builds on iOS and Android before a task is ready</label>
      <p class="hint" id="pf-release-launch-check-hint">Foreman builds and opens release copies for the app platforms it detects after the other checks pass. Android results appear in Checks and you can still accept the task. App tasks take several minutes longer. Off by default.</p>
      <div class="form" data-ios-release-launch>
      <div class="actions flush"><button type="button" class="quiet" disabled>Use the detected command</button></div>
      <p class="hint prose" data-release-launch-detection role="status">Looking for a release simulator build command…</p>
      <div><label for="pf-release-launch-command">Release simulator build command</label>
        <input id="pf-release-launch-command" class="path" type="text" value="${esc(pr.release_launch_command || "")}" placeholder="Use the detected command" aria-describedby="pf-release-launch-hint">
        <p class="hint" id="pf-release-launch-hint">Foreman uses this to build an iOS release copy for its own simulator. Leave empty to use the detected command. The command must not sign, install or launch the app.</p></div></div>
    </div></details>` : ""}`,
    critic: `<div><label><input type="checkbox" id="pf-plan-critic" role="switch" aria-describedby="pf-plan-critic-hint" ${pr.plan_critic !== false ? "checked" : ""}> Check plans before approval</label><p class="hint" id="pf-plan-critic-hint">Foreman checks the plan for contradictions and missing pieces before approval. It uses another provider when available, then another model, then the same model in a fresh session. Turn off to save usage.</p></div>
      <div><label><input type="checkbox" id="pf-auto-plan" role="switch" aria-describedby="pf-auto-plan-hint" ${pr.approve_plans_automatically !== false ? "checked" : ""}> Approve plans automatically</label>
      <p class="hint" id="pf-auto-plan-hint">Queue low- and normal-risk plans. Turn this off to review every plan before it queues.</p></div>`,
    research: `<label><input type="checkbox" id="pf-research-web" role="switch" ${pr.research_web !== false ? "checked" : ""}> Research may use the web</label><p class="hint">Allow research agents to consult online sources.</p>
    ${projectTeamField(pr)}
    ${modelRuleFields("research", "research", pr.model_rules?.research, pr.model_rules?.plan || store.overview.settings?.model_rules?.plan || { agent: pr.agent || "claude", model: "" }, "Same as planning")}
    <div class="two"><div><label for="pf-research-minutes">Research time limit (minutes)</label><input type="number" min="1" id="pf-research-minutes" value="${pr.research_budget?.minutes ?? 45}"><p class="hint">Limit the time available for a research run.</p></div><div><label for="pf-research-tokens">Research token limit</label><input type="number" min="1" id="pf-research-tokens" value="${pr.research_budget?.tokens ?? 2000000}"><p class="hint">Limit token use in a research run.</p></div></div>
    <p class="hint">Deep review has its own limit for all projects. Change it in <a href="/settings?section=agents">Settings under Agents and models</a>.</p>`,
    preparation: `<div><label for="pf-setup">Get it ready</label><input id="pf-setup" class="path" type="text" value="${esc(pr.setup || "")}" placeholder="npm ci"><p class="hint">Runs once in each fresh copy, before any work. Usually the install command.</p></div>
    <div><label for="pf-packages">Package folders</label><input id="pf-packages" class="path" value="${esc(pr.prepare?.packages?.join(", ") ?? "")}" placeholder="Detect automatically"><p class="hint">Folders with their own lockfile, separated by commas. Use . for the project root. Empty detects them.</p></div>
    <div><label for="pf-pods">CocoaPods folders</label><input id="pf-pods" class="path" value="${esc(pr.prepare?.pods?.join(", ") ?? "")}" placeholder="Detect automatically"><p class="hint">Folders containing Podfiles, separated by commas.</p></div>
    <div><label for="pf-generated">Generated native folders</label><input id="pf-generated" class="path" value="${esc(pr.prepare?.generated?.join(", ") ?? "")}" placeholder="Detect automatically"><p class="hint">Generated native output folders, separated by commas.</p></div>
    <div class="two"><div><label for="pf-install">Dependency install command</label><input id="pf-install" class="path" value="${esc(pr.prepare?.install_command || "")}" placeholder="Detect from each lockfile"><p class="hint">Override how Foreman installs dependencies.</p></div><div><label for="pf-pod-command">CocoaPods command</label><input id="pf-pod-command" class="path" value="${esc(pr.prepare?.pod_command || "")}" placeholder="pod install"><p class="hint">Override how Foreman installs CocoaPods.</p></div></div>
    <div><label for="pf-build-dir">Build folder inside this project's Foreman cache</label><input id="pf-build-dir" class="path" value="${esc(pr.prepare?.build_dir || "")}" placeholder="Use this project's cache folder"><p class="hint">A relative folder inside Foreman's cache. Full commands can use FOREMAN_BUILD_DIR for incremental builds. Direct xcodebuild commands receive -derivedDataPath automatically.</p></div>
    <div><label for="pf-share">Local files each task needs</label><textarea id="pf-share" class="code" rows="3" placeholder=".env&#10;assets/db">${esc((pr.share || []).join("\n"))}</textarea><p class="hint">Files and folders git ignores that the app needs to run, one per line. Foreman copies them from your checkout into each task's copy. It never changes your originals.</p></div>
    <label for="pf-protected">Other files to protect</label><textarea id="pf-protected" class="code" rows="2"></textarea><p class="hint">Enter a path relative to the project folder on each line to protect a file with an ordinary name.</p>
    <details class="adv"><summary>Agent file access</summary><p class="hint">Clear a box to withhold a shared file from the agent’s task copy. Foreman restores shared files for preparation, checks, Try it and release. If Git contains a protected file, agents can still edit the copy, but Git history is restricted. Reload after adding shared paths to see them here.</p>${pr.share_access?.length ? `<ul class="rows">${pr.share_access.map(({path, readable}) => `<li><label><input type="checkbox" data-agent-path="${esc(path)}" ${readable ? "checked" : ""}> Allow agents to read ${esc(path)}</label></li>`).join("")}</ul>` : `<p class="empty">${pr.share_access === null ? "Could not list files. Check the repository and shared paths." : "No shared or protected files listed."}</p>`}</details>`,
    tests: `<div class="two"><div><label for="pf-g-types">Type check</label><input id="pf-g-types" class="path" type="text" value="${esc(pr.gates?.types || "")}" placeholder="npx tsc --noEmit"><p class="hint">Run this command to check types before landing.</p>
      <label class="pick"><input type="checkbox" id="pf-g-types-strict" role="switch" aria-describedby="pf-g-types-strict-hint" ${pr.gates?.types_strict ? "checked" : ""}> Fail on any type error</label><p class="hint" id="pf-g-types-strict-hint">Turn this on to block tasks and landing even for errors already in the project. Leave it off to check only for new errors.</p></div>
      <div><label for="pf-g-lint">Lint</label><input id="pf-g-lint" class="path" type="text" value="${esc(pr.gates?.lint || "")}" placeholder="npx eslint {files}"><p class="hint">Run this linter before landing.</p></div></div>
    <div><label for="pf-g-tests">Related tests</label><input id="pf-g-tests" class="path" type="text" value="${esc(pr.gates?.tests || "")}" placeholder="npx jest --findRelatedTests {files} --passWithNoTests"><p class="hint">Include {files} to let Foreman select test files from the changes.</p></div>
    <div><label for="pf-picture-update">Picture update command</label>
      <input id="pf-picture-update" class="path" value="${esc(pr.gates?.picture_update || "")}" placeholder="just help-screenshots" aria-describedby="pf-picture-hint">
      <p class="hint" id="pf-picture-hint">For a UI change that only fails picture comparisons, Foreman runs this command and checks the result again. Leave blank to use automatic updates for supported Playwright commands.</p></div>
    <details class="adv"><summary>Full suite and test files</summary><div class="form">
      <div><label for="pf-g-tests_full">Full test suite</label><input id="pf-g-tests_full" class="path" type="text" value="${esc(pr.gates?.tests_full || "")}" placeholder="npm test"><p class="hint">Runs overnight when the board is idle and before release. Leave empty to derive the command from Related tests.</p><label><input type="checkbox" id="pf-g-tests-full-at-landing" role="switch" ${pr.gates?.tests_full_at_landing ? "checked" : ""}> Run the full suite at landing</label><p class="hint">Enable this to check every test before landing. Leave it off to check the files affected by newer work.</p></div>
      <div><label for="pf-test-files-at-once">Test files at once</label><select id="pf-test-files-at-once" class="short-field"><option value="">Use global setting</option>${testFileLimits.map(n => `<option value="${n}" ${n === pr.gates?.test_files_at_once ? 'selected' : ''}>${n}</option>`).join('')}</select><p class="hint">Choose a limit for this project’s supported test runners or use the limit in Settings.</p></div>
      ${[["tests_always", "Always run these tests", "Choose a file or enter one project-relative path per line. These tests run alongside related tests and serve as smoke tests when Foreman finds no match."], ["tests_alone", "Tests that must run alone", "Choose a Node test or enter one project-relative path per line. Use this list for files you always want isolated. Foreman also uses the project's tracked run-alone list."]].map(([key, label, hint]) => `<div><label for="pf-g-${key}">${label}</label><select aria-label="Add a file to ${label.toLowerCase()}" data-test-picker="pf-g-${key}" hidden></select><textarea id="pf-g-${key}" class="code" rows="2">${esc((pr.gates?.[key] || []).join("\n"))}</textarea><p class="hint">${hint}</p></div>`).join("")}
    </div></details>`,
    security: `<div><label for="pf-g-sens">Security review paths</label><input id="pf-g-sens" class="path" type="text" value="${esc((pr.gates?.sensitive || []).join(", "))}" placeholder="auth, token, sync, package.json"><p class="hint">Words in file paths, separated by commas. Touching one adds an adversarial review and a security check.</p></div>`,
    quick: `<details class="adv"><summary>Quick changes</summary><div class="form">
      <label><input id="pf-quick" role="switch" type="checkbox" ${pr.fast_lane?.off ? "" : "checked"}> Allow quick changes</label><p class="hint">When on, new direct tasks start coding right away unless you choose Full process.</p>
      <div class="two"><div><label for="pf-quick-lines">Maximum changed lines</label><input id="pf-quick-lines" type="number" min="1" required value="${esc(pr.fast_lane?.lines ?? 40)}"><p class="hint">Count additions and deletions together. Larger changes get the full checks.</p></div>
      <div><label for="pf-quick-files">Maximum changed files</label><input id="pf-quick-files" type="number" min="1" required value="${esc(pr.fast_lane?.files ?? 3)}"><p class="hint">Touching more files switches the task to full checks. Sensitive changes always get full checks.</p></div></div></div></details>`,
    extraChecks: `<div><label for="pf-checks">Checks</label><textarea id="pf-checks" class="code" rows="3" placeholder="One command per line">${esc((pr.checks || []).join("\n"))}</textarea><p class="hint">Enter one extra command per line. Each runs every round unless you add file patterns below.</p><div id="check-patterns"></div><label><input type="checkbox" id="pf-checks-serial" role="switch" ${pr.checks_one_at_a_time ? "checked" : ""}> Run this project's checks one at a time</label><p class="hint">Wait for one task’s checks to finish before running checks for another task in this project. Type checks do not wait for other checks and still follow CPU and memory limits.</p></div>`,
    targets: `<div><label for="pf-try">Try it</label><textarea id="pf-try" class="code" rows="3" aria-describedby="pf-try-hint" placeholder="iPhone | just sim-iphone | npx expo start --dev-client">${esc((pr.try || []).map((x) => [x.name, x.full, x.fast || "", x.native?.join(", ") || "", x.clean_flag || ""].join(" | ")).join("\n"))}</textarea>
      <p id="pf-try-hint" class="hint">Use one line per target with these fields in order. Name | full command | optional faster command that loads code into an installed app | optional comma-separated native paths | optional clean build flag. Leave native paths empty to use detected defaults.
      Foreman fills {port} with a free local port. Use {device} in one full command and leave the faster command empty to build once and install on all selected devices.
      To offer a clean build, add its flag in the fifth field. Foreman puts the flag at {clean}, if present, or at the end of the command.</p>
      <div class="hint" role="status" data-try-suggestion hidden></div></div>
      ${pr.id ? `<div data-android-command ${pr.android_command ? "" : "hidden"}><label for="pf-android-command">Android command</label>
        <input id="pf-android-command" class="path" maxlength="2000" value="${esc(pr.android_command || "")}" aria-describedby="pf-android-command-hint">
        <p id="pf-android-command-hint" class="hint"><span data-android-detected></span> Leave this empty to use the detected command. For your own script, include {port} for Metro and {device} for the selected emulator.</p></div>` : ""}
      ${pr.id ? `<div><label for="pf-release-target">Release build target</label>
        <select id="pf-release-target" aria-describedby="pf-release-target-hint">${releaseTargetOptions(pr.try || [], pr.release_target)}</select>
        <p class="hint" id="pf-release-target-hint">Choose the Try it target that builds and installs a release app. Find it automatically uses the first device or simulator command Foreman recognises as a release build.</p></div>` : ""}
      <div><label><input id="pf-screen-proof" role="switch" type="checkbox" ${pr.screen_proof?.enabled ? "checked" : ""}> Prove simulator fixes with screenshots</label>
        <p class="hint">For a fix you reported on a device, Foreman can capture the screen before and after on your simulator.</p></div>
      <div><label for="pf-screen-proof-command">Screen proof command</label><input id="pf-screen-proof-command" class="path" value="${esc(pr.screen_proof?.command || "")}" aria-describedby="pf-screen-proof-hint">
        <p class="hint" id="pf-screen-proof-hint">Enter a Maestro command before turning this on. {flow} is the steps file, {out} is the screenshots folder, and {device} is the required simulator ID.</p></div>`,
    releaseCommand: `<div><label for="pf-release">Release command</label><input id="pf-release" class="path" type="text" value="${esc(pr.release || "")}" placeholder="cd ios && bundle exec fastlane beta"><p class="hint">Builds and uploads a release. Foreman runs it in its own clean copy of the base branch, pushes the version commit it makes, then updates the Jira tickets that went out. Leave empty to update Jira when you choose Accept and land instead.</p></div>`,
    releaseOptions: `<div><label for="pf-release-checks">Extra checks before a release</label><textarea id="pf-release-checks" rows="3" placeholder='security find-identity -v -p codesigning | grep -q "Apple Distribution"'>${esc((pr.release_checks || []).join("\n"))}</textarea><p class="hint">Enter one read-only command per line. These run when you open the Release page, check again or cut a release. Exit 0 passes. Any other exit stops the cut. Leave empty to use only the standard checks.</p></div>
    <div><label for="pf-release-style">Style for tester notes</label><textarea id="pf-release-style" rows="2" maxlength="2000" placeholder="Short, friendly, English. Max 10 lines.">${esc(pr.release_style || "")}</textarea><p class="hint">Set the length, tone or language for notes on the Release page. Leave empty for short plain English.</p></div>
    <div><label><input id="pf-release-notes-on" role="switch" type="checkbox" ${pr.release_notes_file ? "checked" : ""}> Save release notes into the repo</label>
    <p class="hint">Save the notes for users in the same commit as the build number so the app can show what changed.</p></div>
    <div><label for="pf-release-notes-file">Release notes file path</label><input id="pf-release-notes-file" class="path" type="text" value="${esc(pr.release_notes_file || "")}" placeholder="release-notes/builds.json">
    <p class="hint">Turn on the switch and enter a path inside the repo to save notes there.</p></div>
    <div><label for="pf-exports">Things to make for a release</label><textarea id="pf-exports" class="code" rows="2" placeholder="a simulator build | just sim-package | dist/sim/app.zip">${esc((pr.exports || []).map((x) => [x.name, x.command, x.file].join(" | ")).join("\n"))}</textarea><p class="hint">One line per button on the Release page: name | command | the file it produces (a path inside the project). If the command prints the file's path as its last line, Foreman uses that.</p></div>`,
    coder: `<div><label for="pf-agent">Usual coder</label><select id="pf-agent"><option value="codex" ${pr.agent === "codex" ? "selected" : ""}>Codex</option><option value="claude" ${pr.agent === "claude" ? "selected" : ""}>Claude</option></select><p class="hint">Use this agent when the project has no more specific coding rule.</p></div>`,
    rules: `<div><label for="pf-shared-mode">Shared rules file</label><select id="pf-shared-mode"><option value="auto" ${pr.shared_rules === undefined ? "selected" : ""}>Use the detected workspace file</option><option value="file" ${pr.shared_rules ? "selected" : ""}>Choose a file</option><option value="off" ${pr.shared_rules === "" ? "selected" : ""}>Turn shared rules off</option></select><p class="hint">Choose which shared instructions agents read for this project.</p></div><div><label for="pf-shared-rules">Shared rules file path</label><input id="pf-shared-rules" class="path" type="text" aria-label="Shared rules file path" value="${esc(pr.shared_rules || "")}" placeholder="Absolute path, for example /Users/you/Development/Workspace/AGENTS.md"><p class="hint">${pr.shared_rules_default ? `Detected default: ${esc(pr.shared_rules_default)}.` : "The default is AGENTS.md in the folder above the project repository, when present."} Choose a file to use the path above. Agents read it before project rules.</p></div>
    <div><label for="pf-rules">Rules for agents</label><textarea id="pf-rules" rows="4" placeholder="Short, plain rules every agent should follow in this project.">${esc(pr.rules || "")}</textarea><p class="hint">Agents get these instructions when they work on the project.</p>
      ${pr.id ? `<div class="rule-help"><label for="pf-rule-ask">Get help writing a rule</label>
        <div class="field-row"><input id="pf-rule-ask" type="text" placeholder="Say it in your own words, e.g. leave the assets folder alone except the database"><button type="button" id="pf-rule-go">Draft a rule</button></div>
        <p class="hint">An agent looks at the project (read only) and writes the rule. It may ask you a question first. Review the draft, then choose Add to rules to save it.</p>
        <div id="pf-rule-out"></div></div>` : ""}</div>`,
    connections: `${pr.id ? '<section class="card form"><h2>Jira connection</h2><div id="pf-jira-connection"></div></section>' : ''}
    ${pr.id ? "" : '<p class="hint">After adding this project, connect Jira in Project settings.</p>'}
    <section class="card form" id="pf-jira-tickets" hidden><h2>Jira tickets</h2><p class="hint">Link this project to Jira and choose what Foreman changes on a ticket.</p>
    <div><label for="pf-jira">Jira project keys</label><input id="pf-jira" class="path" type="text" value="${esc(jiraKeys(pr.jira).join(", "))}" placeholder="Optional, for example HELP"><p class="hint">One key, or several separated by commas. Each key gets its own choices below. After adding a key, choose when to update its tickets.</p><div id="pf-jira-pick"></div></div>
    <div id="pf-jira-opts"></div>
    </section>${pr.id ? '<section class="card form"><h2>Telegram</h2><p class="hint">Choose a bot and pair this project with a chat.</p><div id="pf-tg-connection"></div></section>' : ''}`,
  };
}

export function projectFields(project, branches) {
  const fields = projectFieldGroups(project, branches);
  return `<section class="card form"><h2>Project</h2>${fields.basics}${fields.build}${fields.critic}</section>
    <section class="card form"><h2>Research</h2>${fields.research}</section>
    <details class="adv" id="pf-adv"><summary>Advanced: setup, checks and try-it commands</summary><div class="form">
    <section class="card form"><h2>Getting a copy ready</h2><p class="hint">What Foreman does to each fresh copy of the code before any work.</p>${fields.preparation}</section>
    <section class="card form"><h2>Checks</h2><p class="hint">A task cannot be marked ready until these pass.</p>
      ${fields.tests}${fields.security}${fields.quick}${retentionField(project)}${fields.extraChecks}</section>
    <section class="card form"><h2>Trying it yourself</h2><p class="hint">The buttons you get on a finished task.</p>${fields.targets}</section>
    <section class="card form"><h2>Releases</h2><p class="hint">Cutting a build from the project's Release page.</p>${fields.releaseCommand}${fields.releaseOptions}</section></div></details>
    <section class="card form"><h2>Agents</h2>${fields.coder}${fields.rules}</section>${fields.connections}`;
}

function tryTargets(text) {
  return text.split("\n").map(l => l.split("|").map(x => x.trim())).filter(x => x[0] && x[1])
    .map(([name, full, fast, native, flag]) => ({ name, full, ...(fast ? { fast } : {}), ...(native ? { native: native.split(",").map(x => x.trim()).filter(Boolean) } : {}), clean_flag: flag || undefined }));
}

export function syncReleaseTargets(form, selected) {
  const picker = form.querySelector("#pf-release-target");
  picker.innerHTML = releaseTargetOptions(tryTargets(form.querySelector("#pf-try").value), selected ?? picker.value);
}

export function readTryFields(v) {
  return {
    try: tryTargets(v("pf-try")),
    android_command: document.getElementById("pf-android-command")?.value.trim(),
    release_target: document.getElementById("pf-release-target")?.value,
    release_launch_check: document.getElementById("pf-release-launch-check")?.checked,
    release_launch_command: document.getElementById("pf-release-launch-command")?.value.trim(),
    screen_proof: { enabled: document.getElementById("pf-screen-proof").checked, command: v("pf-screen-proof-command") },
  };
}
