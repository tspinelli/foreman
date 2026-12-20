# Foreman

Foreman runs a local board for coding work. Give it a request or import a Jira ticket. It sends work to the signed-in Claude and Codex CLIs, runs your project's checks, and shows you the result. When you accept a change, Foreman queues it to land. You can also use the board to ask research questions and cut releases.

Foreman checks daily for Claude and Codex CLI updates. Choose Update in Settings to install and verify a version.

**Settings → Agents and models → Models by kind of task** uses local results only. Apply or dismiss a proposal yourself, or undo a change in history. Previously applied settings and history remain available. Published guidance reviews and new effort or model trials have been removed.

Foreman compares first runs for the same kind and step in the last 30 days. Each rule needs 15 completed tasks with a confirmed kind. Open and cancelled tasks, guessed kinds, recorded environment failures, provider pauses and fallbacks are excluded. The proposal shows both sets of results and exclusion counts. A shortfall appears under the task kind.

Any lead in unchanged acceptance wins, then a lower stuck rate, then fewer fix rounds per task. Median duration and then median new tokens only separate alternatives that already beat the current settings. A lower model in the retry order, an unfamiliar model change or lower effort requires 25 tasks per side and at least 15 percentage points more unchanged acceptance. The stricter rule also applies if switching to or from automatic could lower effort. Automatic can reach high on every step and can go as low as medium for planning or low for coding. Default effort counts as medium.

## Install and open the board

Use a Mac with Node.js 26 or later and Git. Foreman runs directly from source, with no build step. Install and sign in to at least one of the `claude` and `codex` CLIs on this Mac. Foreman can use both when available. Set your Git author name and email and make sure Git can reach your project's remote if you want Foreman to push.

From the Foreman checkout, run:

```sh
npm ci --ignore-scripts
npm start
```

Open [http://127.0.0.1:4317](http://127.0.0.1:4317). Foreman listens on loopback. The default port is `4317`. Set `FOREMAN_PORT` to change it. If the port is already taken, this instance stands down before opening the data folder.

Foreman creates a separate Git repository for its records on first run. The default data folder is `./data` relative to where you start it. Set `FOREMAN_DATA` to use a different folder. Task records, project settings and notes live there. Connection credentials live in a private, Git-ignored file in that folder. The primary Mac board uses `~/Library/Caches/Foreman` for rebuildable files. Set `FOREMAN_CACHE` to select another cache folder.

### Add your first project

1. Open **Set up Foreman**. The checklist reports Node and Git status, agent sign-in, recommended settings, working-copy backup status, start at login and optional connections. You can reopen it from **Settings**.
2. Choose **Add a project** and select a local Git checkout or a project subfolder in it. Review the detected settings and choose the base branch, setup and check commands as needed. Save the project.
3. On the project page, enter a task title and describe the outcome and how to tell it works. Start it or choose **Save to backlog** to keep it for later. You can also open **Backlog and Jira** to import a ticket once Jira is connected.

## From request to landed

**Quick change** uses the fast lane. Dependency and package-version requests automatically use the full lane so the planner can request published records, including a specific file from an npm tarball. This also applies if you edit an unstarted automatic quick change or add the dependency work from chat. If coding or a fix is blocked from accessing a package registry, Foreman replans once with the missing fact. Any high-risk recovery plan, including a report-only one, waits for your approval. A low or normal-risk recovered quick change continues automatically. A low or normal-risk recovered full-process plan follows the normal approval rules, including approval for changed scope and the **Approve plans automatically** setting. Changing the request or plan allows another automatic recovery. Feature-branch, revert and proposal landings pause with the missing fact so they can resume landing. If the fact is still unavailable, add the answer in a task note and choose Try again. Other eligible tasks go straight to code and run the type, lint and related-test gates as applicable. The default diff limits are 40 added and removed lines in total and three files. If a diff exceeds those limits or touches protected areas such as dependencies, native build configuration or migrations, Foreman moves it to the full lane. You can change the limits or turn quick changes off per project.

After coding, the task shows the review risk and what in the committed diff determined it. **Low** covers plain documentation, styles, tests, comment-only edits, pictures and snapshots when the diff stays out of protected areas. Foreman runs the applicable checks and uses one lightweight pass when the task would otherwise get adversarial review. It skips security review, the plan check and the arbiter. A blocking finding stops the task for your input, with waiver choices for test-scan findings. Other findings become notes. Only style edits get the page-layout gate at this tier. **Normal** is the minimum for agent instructions, skills, shared and project rules, and prompt files, even for Markdown or comment-only edits. Normal keeps the usual review triggers and up to two ordinary automatic fix attempts per gate. The arbiter can step in if a blocker survives a fix round. The plan check requires a surviving adversarial review blocker. A security finding alone does not trigger it. **High** keeps the usual plan check and arbiter rules and requires both adversarial review and security review by a provider other than the coder's. Sensitive paths, dependency changes, migrations and build or signing changes can make a diff high risk.

Foreman checks risk again after edits and keeps the higher tier once a review has found a blocker. Use **Raise review risk** on the task before it starts or while it is stopped to set a higher minimum. Before a task has a tier, the plan check runs as usual. Once a tier is known, it applies to subsequent plans. Turning off **Check plans before approval** disables the plan check for every tier. Landing checks, secret scanning, acceptance and the separate low-risk auto-accept folder rules still apply.

**Full process** starts with read-only planning. Foreman can ask questions, show a plan for approval or identify work that must land first. Low- and normal-risk code plans queue automatically and stay visible on the task. Use **Stop and change the plan** while the task is queued or running. The planner lists sensitive operations such as deleting or migrating data or changing permissions on the plan. These raise the estimate to high even for ordinary files. New high-risk code plans need approval unless an existing queue rule applies, such as a small plan or a replan for scope you already approved. Plans with explicit approval concerns or unresolved findings wait for approval. If the plan check fails or the plan includes a Before you approve section, only existing queue rules can queue it. Reports you asked to queue still queue automatically. Choosing Full process yourself keeps its existing approval step. Automatic queueing does not count as approval of the listed operations. If the actual diff exceeds the approved risk, Foreman asks you to approve the higher risk before review. When you replan a task with work already in its copy, Foreman keeps a higher tier from an earlier queued plan or a risk increase you approved. Turn off **Approve plans automatically** in Project settings to review full-process plans before coding starts. Acceptance and landing checks work as before. You can approve a plan for later or send it back with a note.

Foreman prepares dependencies and generated files in a disposable Git worktree based on the project's base branch. The default worktree root is `~/Development/foreman-worktrees`. The agent edits that copy and returns a result with suggested checks. When a task in **Starts after** or a shared-file wait resumes after the other task lands, Foreman updates its existing copy to include the landed work before running the agent. If the update fails, Foreman explains the stop and holds back Ready and Try it.

Foreman runs the gates. Planner requests can add checks to the project's policy.

- **Types, lint and related tests.** Foreman runs configured type and lint commands. It selects tests linked to the change when the project has a supported related-test setup. The task shows what ran and why.
- **Bug fix proof.** Foreman uses the category, reported symptoms, failure links and plan to identify fixes. Put `Bug fix: yes` or `Bug fix: no` on a separate line in the request, owner notes or plan to override detection. Owner notes take priority. The Related tests gate runs new or edited named cases against the original source with the task’s tests and fixtures. At least one must fail there and pass with the change. Missing cases, cases that all pass on the base, and cases that fail with the change go back for a normal fix round. Foreman puts the proof or its skip reason first under How to check it. Documentation, styling, pictures, configuration and test-only changes are exempt. Projects without a test command skip the comparison. Foreman selects cases for supported runners, including pytest, Jest and Playwright. For JavaScript tests behind wrappers such as `just test`, Foreman looks for the nearest package and runs supported scripts there, including `react-scripts test` and `playwright test`. If Foreman cannot select individual cases for the changed test files, such as Swift tests, or the tests cannot compile against the base, the agent must include an `Alternative proof:` line describing how the fix was checked. An unsupported test command, an unreadable package manifest, startup failures, timeouts and other problems running the proof record why proof could not be established, and the task continues. For attached failure evidence, Foreman includes the agent’s reported replay outcome or records that none was supplied.
- **Failure evidence.** Link a stuck or failed task by task ID to carry its available check details, log excerpt and pictures into a new task in the same project. Failure notices include their recorded report. The agent uses the evidence, including logs and pictures you attach, to make a fixture and names the evidence and replay outcome in the result. Foreman lists the filenames and labels the agent’s replay as unverified alongside the independently checked test outcome.
- **Project checks and builds.** Full-lane work also runs configured project checks and can require a build for native changes. If the tests command is a wrapper such as `just test`, set `gates.picture_update` to the command Foreman should use to regenerate expected screenshots. Foreman tries the update once per commit and restores changes if the update touches an unreported file. After a restart, Foreman restores recorded unfinished pictures and repeats the check. If other files changed, it lists them and waits for you to save or discard those changes. Try again reruns the check. A retry note goes to the coding agent once the copy is clear. A new task-copy commit allows another picture update, and Changes keeps each before-and-after pair. The reviewer gets the saved pictures as attachments. If it cannot view them, it continues reviewing the code and leaves the picture comparison to you on Changes.
- **Requirements.** Planned tasks list one item per Done when line or bullet. For quick changes the coder lists up to 30 single-line requirements in your words, each up to 300 characters. Foreman adds any numbered point or bullet whose wording is missing, or uses the request’s points and paragraphs if the coder supplies no list. Owner notes add one item per line or bullet. A single paragraph of 80 characters or more splits at sentence endings. Lowercase continuation fragments stay with the preceding item. Existing lists keep their numbering. Approval and acceptance notes stay off the list, as does a line that only introduces what follows, such as “One safety point before landing”. Request changes and Change the plan keep earlier items active unless a later instruction directly contradicts them. Correcting an impossible plan or dropping work already landed can also cross out superseded criteria. Coding and fixes get the full list. Prefilled retry findings stay out of the checklist. Reviewers can mark explanations in your notes as context and say why. Each active requirement needs a verdict and evidence. Missing answers, unmet requirements and behaviour without a named covering test block review unless waived or excluded by the review scope. Visual items need no test. Visual checks the reviewer cannot confirm appear in your check steps.
- **Adversarial and security review.** Full-lane review is required for medium and large tasks, work that moved out of the fast lane, and changes that trigger review rules such as sensitive files or weakened tests. Sensitive paths also require security review. Foreman prefers a reviewer from the other provider. It can use a different model or a fresh session when necessary.
- **Page layout.** Where page checks are available, Foreman compares the changed pages with the base, saves before and after screenshots, and flags new layout problems.

Foreman compares eligible check failures with the base and can give failing gates up to two scoped fix rounds. The launch gate gets one. The task records each round. Eligible base results are reused for up to three days when the project, base commit, command and preparation inputs match. The Checks tab links to the original base log and offers **Run base again** on tasks that can be checked again. This stops any active **Try it** session for that task before queueing the checks. On **Machine**, **Clear saved base results** clears this cache. If review findings persist, Foreman can ask another agent to sort them, limit the next fix to specific findings, or ask you to decide how to proceed.

At **Ready**, read the result and use **Try it** to choose a web, simulator or device target offered by the project. Foreman can use a fast command for eligible changes or queue a full build. The task shows progress and logs. Use **Request changes** to send work back with a note.

Projects with an `android` folder or an Expo configuration that supports Android also offer **Android emulator** on tasks and on the project's base branch. Pick up to one emulator and any connected Android phones or tablets, then choose **Build and try**. For phones, enable USB or wireless debugging and accept the debugging prompt. A phone run needs a plain Expo or React Native debug command and one combined APK from the standard android/app module. Foreman builds once, installs by serial and shows each result. Keep the run open so the apps can load their code from Metro. Stop leaves installed apps in place. Foreman boots it if needed, queues a full build, then installs and opens the app on its own Metro port. Landing waits for the run. **Stop** ends the build and Metro and closes an emulator Foreman started for this run. Emulators you opened stay open. If Android tools or virtual devices are missing, the row tells you what to add in Android Studio. Foreman looks for the SDK using `ANDROID_HOME`, `ANDROID_SDK_ROOT`, then `~/Library/Android/sdk`. It uses `JAVA_HOME` or an installed JDK, preferring Java 17 when looking up an installed JDK.

**Project settings → Release build launch check** also covers Android app changes. After the other checks pass, Foreman queues a release build using the existing debug key and turns off Sentry auto-upload for that build. It needs native `android` files, a build whose debug signing Foreman can verify, and a closed emulator. If Git ignores the project's `debug.keystore`, list its path under **Local files each task needs** so Foreman can copy it for this check. Foreman opens its own temporary, read-only instance, watches the app for 20 seconds, then shuts down that instance. The Android check has up to 20 minutes, including queue time. Results and any crash output appear in the task's **Checks** tab. An Android result never starts a fix round or prevents **Accept**. The setting is off by default.

**Accept** queues the task for landing. Foreman checks the candidate against the latest base, runs the applicable landing checks, and scans for secrets when Gitleaks is installed. It can batch compatible tasks and run checks on the combined result. Each task gets its own squashed commit, and Foreman pushes to the target branch when there is a remote. A conflict or a new check failure can stop the landing for repair or another decision. For a local-only project, Foreman keeps the landed commit on the task branch. Cleanup of finished copies is a separate operation. When only documentation files conflict, Foreman keeps your Accept if the agent touches only those files, the checks pass, and the rest of the task’s change is unchanged, with eligible documentation including README and CHANGELOG files with text extensions or no extension, plus Markdown under `docs/` or the project-relative folders listed in `docs_folders` in the project file.

The built-but-not-landed limit defaults to four per project. Checking, ready and landing code tasks count toward it. At the limit, Foreman holds new builds while existing work can continue. Set `gates.landing_limit` to `0` for no cap. The separate `landing_batch_size` setting defaults to four tasks per batch.

In **Project settings**, **Low-risk landing** can accept eligible work automatically after its gates pass. It starts off. Choose repository folders that hold no screens. Foreman limits automatic acceptance to small, verified changes and excludes sensitive, native, data and screen changes. Those tasks still go through landing checks.

Foreman records 13 task states: `inbox`, `planning`, `questions`, `plan-ready`, `queued`, `running`, `checking`, `ready`, `landing`, `stuck`, `decision`, `done`, `cancelled`. Inbox and queued tasks on the board and task page say what they are waiting for. When nothing blocks a start, the line says it starts within the next few seconds.

Stuck tasks and decisions without choices show a short recommendation on the board card and above the task actions. It names a button and explains why to use it. When a task stops, Foreman chooses the line from its recorded reason and check results. For an unfamiliar stop the worker asks a small model once, without tools, and saves its answer with the stop event. Opening either screen only reads the saved advice. If the worker is off or the model cannot answer, unfamiliar stops show just the reason and available actions. You decide whether to act.

After a CLI upgrade, Foreman checks subscription access up to three times. If those checks fail,
Foreman pauses that provider and tests it again every 15 minutes when no work is running. The board
and Machine show when the pause started, the rollback command, and a Test again button. A successful
check lifts the pause and lets waiting tasks resume. Tasks waiting on an upgrade check do not hold
up routine CLI updates. Codex read-only task steps require Foreman's scoped file tools at startup.
They also use a read-only shell on offline turns and a read-only Git tool where history is available.
If Codex cannot read the task copy while the other provider needs sign-in, is paused for an upgrade,
or is waiting for a known subscription reset, a required step waits and resumes automatically.
If an optional plan check or revision cannot read the task copy, Foreman keeps the original plan.

## Research and project context

Choose a research task to get a report before making changes. The report records findings and sources and can propose tasks for you to create. You can ask a follow-up or finish the report. Use **Also read** to give the run read-only access to selected additional projects.

Planning and review run read-only. Claude has Read, Glob and Grep, with Foreman's read-only Git and file tools when those tools are attached. Research can also use read-only SQLite tools for configured references. For local probes, research can run sandboxed shell commands with disposable scratch space. If project settings allow web research, it runs in a separate turn from shell probes. Claude runs in plan mode when neither shell nor Foreman's tool servers are needed and uses `dontAsk` when they are. Foreman starts both CLIs without interactive permission prompts.

Use a project's **Context** page to manage notes, rules, agents and skills. You can evaluate a skill link or fetch a skill without an evaluation. Foreman shows proposed changes and companion files for approval before applying them. Repository file proposals can become tasks that land through the normal checks.

## Releases

An accepted Cut takes you to the live build status. Opening Release while a build runs takes you back to that status.

Configure the release command and any release checks in **Project settings**. Open **Release** to see landed tasks waiting for a build and the checks before you cut. For base-branch releases, finished tasks without a recorded landing commit stay out of the list, count and draft notes. Foreman can draft tester-facing notes from the listed tasks. Review and edit the notes before choosing **Cut**.

Foreman runs the configured command in a separate release copy. It passes the notes file, branch and build number as `FOREMAN_NOTES`, `FOREMAN_BRANCH` and `FOREMAN_BUILD`. The command performs the project's build or upload. If it makes a version commit, Foreman pushes that commit. For a base-branch release, Foreman records the build against landed tasks whose commits are included and updates eligible Jira tickets.

Set `release_notes_file` per project to keep the reviewed notes in the repository. Use a repository-relative JSON path. For base-branch builds, Foreman adds an entry with the build, date and notes, and includes it in the release command's version commit before pushing. This option requires a readable build number and a release command that commits the new build version.

You can also cut a build from an open feature branch for testers. A feature build leaves the feature separate from the base and does not mark the stories as shipped on the base release.

### Android release (Beta)

Open **Release** on a project with an Android app to see the setup checklist. Before cutting, set a real app id in the app and add your Play upload keystore path, alias and passwords under **Project settings → Try it and release**. Foreman also needs the Android SDK, a Java JDK, and a readable iOS version name. Foreman stores the signing details privately and signs the bundle after Gradle finishes.

Review the Android tester notes and choose **Cut Android build**. With no tasks waiting for release, the Android notes start with the reviewed notes from the latest successful iOS release. Android edits survive failed or stopped builds and reset when an Android build succeeds or the release batch changes. The build uses the iOS app target’s version name and an increasing Android version code. Foreman pushes the version lines to the base branch and keeps the latest signed `.aab` in its cache for download. Android Beta builds skip Sentry uploads and leave shipped tasks and Jira alone.

To upload to **Play internal testing**, enable Play App Signing, upload the first bundle by hand in Play Console, and add the JSON key for a service account with access to the app. Foreman checks access using a temporary Play edit. Play receives the Android notes as entered, up to 500 characters. If upload is skipped or fails, the Android card and build log explain what happened and the signed bundle stays available to download. If Play saves it as a draft, finish it in Play Console. [Play edit workflow](https://developers.google.com/android-publisher/edits/)

## Connections

### Jira

In **Project settings → Jira and Telegram**, connect your Jira Cloud site, email and API token, or reuse another project's connection. Choose the Jira project and set its start status, done status and final assignee as needed. Open **Backlog and Jira** to browse tickets and import one. Repeated imports reuse the existing task. Foreman imports explicitly public comments.

- On first start, Foreman attempts the configured start transition if Jira offers it.
- On a successful base **Cut**, for each included, eligible linked task, Foreman moves the issue to the configured done status, sets the configured assignee, and adds the internal comment `Resolved in build <build>.` when it has a build number. It only applies the status and assignment you configured for that Jira project.
- If the project has no release command, Foreman applies the configured completion status and assignee when the task becomes done. A build comment requires a recorded build number. When Jira cannot apply a completion update, the task shows the problem and can retry it.

### Telegram

1. Send `/newbot` to **@BotFather** to create a bot. In **Project settings → Jira and Telegram**, connect its token or choose **Use the same bot as** another project. Each project has its own connection.
2. In the intended private chat or group, send `/pair <code>` using the six-digit code shown in Foreman. For a group with a topic per project, turn on **Topics** and give the bot administrator permission to manage topics and send messages.
3. Wait for **Paired.** and choose **Check pairing** in Foreman. The sender and chat that claim the code own that connection. To change chats, disconnect the project and pair it again.

Bot menu commands: `/status`, `/task`, `/new`, `/help`.

`/status` shows work in progress and tasks that need you. Use `/task <task-number>` for a task card and `/new <description>` to save work to the backlog. Telegram messages can also carry notes and task actions. Keep Foreman running to receive them. It polls Telegram over an outbound connection.

## Settings and machine

Start with **Settings** and **Project settings**. Global settings are stored in `foreman.json` in the data folder. Project settings are stored in the project's `project.md` record there.

| Setting | Default and use |
| --- | --- |
| `providers` | Both providers are enabled unless switched off. A provider must also be installed and signed in. |
| `model_rules` | Claude Opus for planning and review, and Codex `gpt-6.1-sol` for coding. Research normally uses the planning choice. Independent review can choose a different provider or model. |
| `model_rules_small`, `model_rules_by_category` | No overrides on a fresh install. Use the model table to choose by task size, kind or project. |
| `budget`, `deep_review_budget` | Regular work starts at 45 minutes and 2,000,000 tokens. Deep review starts at 240 minutes and 10,000,000 tokens. |
| `ceilings` | Pause new use of a provider when its reported allowance usage reaches the ceiling. Codex defaults to 90% and Claude has no preset ceiling. |
| `escalation` | Enabled by default. Foreman can raise coding effort or change models on eligible retries. The default model ceilings are Claude Opus and the highest ranked available Codex model. |
| `heavy_at_once`, `scheduler` | Foreman ignores these older keys. The scheduler runs automatically and uses available CPU and memory to decide when heavy jobs can start. |
| `cores_share_while_active`, `test_files_at_once` | In **Machine**, set the CPU share Foreman can use while you are using the Mac. It defaults to 90%. In **Settings**, use **Test files at once** to limit parallel test files. Automatic Node test concurrency uses the core count minus two, bounded to 1–16, and drops under load. A project can set its own test-file limit. |
| `landing_batch_size`, `gates.landing_limit` | Four tasks per landing batch and four built-but-not-landed tasks per project. |
| `fast_lane`, `research_web` | Quick changes and web research are allowed by default. Set them per project. |
| `base`, `setup`, `prepare`, `checks`, `gates`, `try` | Project settings control the branch, preparation commands, checks and Try it targets. Review what Foreman detects when you add the project. |
| `android_command` | Optional Try it build command for the chosen Android emulator. Leave it blank to use the detected Android script or Expo or React Native default. Custom scripts must include `{port}` and `{device}` and build locally. The detected Expo command requires the project to have no Expo build cache provider configured. |
| `folders` | No board folders by default. Create and arrange project groups on the board. |
| `worker.worktree_root` | Defaults to `~/Development/foreman-worktrees`. Set an absolute path to use a different drive or folder. |

More budget adds 45 minutes and 2,000,000 tokens to the task. If the Tests gate alone ran out of time, More budget adds 45 minutes to that gate.

The task’s Tests gate counts 45 minutes of active test commands. Waiting for the Mac or another check uses none of that time. Before tests start, task and landing checks (including Update and Finish) show the wait and keep checking the Mac for up to 60 minutes. Tests start automatically when the Mac calms down. If it stays busy for the full hour, choose **Try again** when it is quieter. When tests fail on a busy Mac, Foreman retries the command when the Mac calms down or confirms the failing files individually when it can identify them. After comparing against the base, Foreman sends more than three new failures from a calm run or a whole-command retry to the agent without individual reruns. Picture-only failures still go through confirmation and the usual picture update checks. If time runs out during those checks, the agent gets the failures so far, with outstanding cases marked “not yet confirmed against the base”. After time runs out, the next Tests gate gets a fresh allowance even if the agent made no changes.

If time runs out before any result, Foreman shows which command ran out of time. Try again and More test time reuse a saved failed run from an interrupted comparison when the task copy is clean and the commit and command still match. Try again keeps the time already spent.

Open **Machine** to see running and waiting jobs, resource readings, cache size and cleanup status. Expand **Largest source files** to compare Foreman’s ten largest committed source files with their sizes 14 days ago. Growth of at least 5% prompts an optional tidy suggestion. File size never blocks work or creates a task. The scheduler admits jobs based on available resources. Setup reports Time Machine coverage for working copies. Machine reports coverage for the cache and warns about backup, indexing, size or cleanup problems. Use **System Settings → General → Time Machine → Options** to add exclusions yourself.

When idle before 6 a.m. local time, Foreman can run the full suite for projects with related tests configured. It uses a temporary copy and stops the nightly job when other work needs the machine. A supported project can also run its full suite before release. In Foreman’s own repository, a first nightly failure appears under **Suggestions from Foreman**. If any of those tests fail again on the next nightly run, the notice turns red in **Needs you** and shows how many nights the streak has lasted. A passing run clears the notice as **Fixed itself** in **Earlier suggestions**. A new streak starts only when none of the previous run’s failing tests fail again. Pre-release failures go straight to **Needs you**. Other projects still get a task for a suite failure.

Foreman checks the task folder, Node, agent sign-in and tool startup before work. Foreman waits for missing programs it supplied, including the Node path it started from, and checks listening ports for server commands that require a specific port and for Playwright web servers. Vite, serve and Next.js dev or start commands skip this check unless a flag requires the exact port. After a Playwright server timeout, it waits only if a configured port is still busy after cleanup, including reused ports and configs in subfolders used by wrapper scripts. It stops a verified leftover server from an idle task copy and retries the check once. The check log keeps the first run’s output, a retry note and the retry’s output. For Playwright tests Foreman checks the browser builds selected by the installed project configuration. The board and Machine show **Waiting on the Mac** when a prerequisite fails. This includes prerequisite failures before a landing fetch, merge or push. Tasks keep their place and retry after the prerequisite passes without spending a fix round or task budget. If the same problem blocks the immediate retry, Foreman follows the normal failure path. Once the agent or check gets past it, a later occurrence waits again. Start-up checks retry environment failures without opening a Fix again task. Nightly and pre-release checks do not open repair tasks for these failures. Machine can test a provider, stop a verified leftover server from an idle task copy or run the local Playwright installer when you press the button. Stop other servers yourself. After a Node upgrade restart Foreman. Retry a manual Try it or release command yourself after fixing the cause.

## Safety and permissions

- Claude and Codex use subscription login. Foreman strips API keys, access tokens and alternate provider settings from agent and command environments. Integration tokens are for the board's Jira and Telegram connections.
- Foreman keeps task edits in its own Git copies. Agents are instructed to leave the owner checkout, credentials and other projects alone, and to leave pushing, merging, deploying, installing and launching apps to Foreman or the owner. Coding permissions allow task-copy edits and the Git metadata needed for local work. Read-only tools enforce file restrictions, including blocked credential paths. Shell commands run under the coding sandbox, with the task instructions still governing their use.
- Foreman itself pushes landed work and runs the release command when authorized. It preserves your branch selection and uncommitted edits. After a push, it can fast-forward a clean local base when safe. Turn off `keep_local_base` per project to manage local updates yourself.
- Setup, check and release commands are trusted commands you configure. They run with credential-stripped environments. Review them before saving. They run without the agent's filesystem sandbox.

## Start at login on macOS

Automatic maintenance findings appear in the collapsed **Suggestions from Foreman** card below **Needs you**. The notice gives a short reason, such as how often a problem occurred and which projects it affected. Open **Technical detail** for the evidence and the brief that **Add to backlog** saves as a task, or choose **Dismiss** to clear the suggestion. Use the actions below a group of review follow-ups to add them all to the backlog as one task linked to the reviewed task or dismiss them all. Open the group to act on each follow-up individually. Adding the group leaves the new task in the backlog until you start it. You can snooze a suggestion for one day, one week, or until you reopen it. Use **Wake** under **Snoozed suggestions** to reopen it yourself. Newer evidence brings it back early. After dismissal or task creation, the same finding can return only when there is newer evidence. Foreman’s first nightly test failure appears as a suggestion. When the same tests fail on a second night, the notice moves to **Needs you** in red. A passing nightly run clears the open nightly notices. Feature-branch updates stay in **Needs you** with **Start the update**, alongside pre-release test failures and self-update problems. **Earlier suggestions** lists the latest ten notices first, with **Show older** for the rest. Each entry keeps the finding and a link to any task you create. A candidate that crashes during startup with a stack frame in its own source can still create a repair task automatically. A missing Node executable or a busy port leaves the update pending for up to three automatic attempts. Choose **Update now** to retry after that.

On the Mac hosting Foreman, use **Turn on start at login** in Setup or the login toggle in Settings. Turning it on restarts Foreman. Turning the service off can stop the running board.

From Terminal you can also run `npm run install-login-item`. It writes `~/Library/LaunchAgents/dev.foreman.plist` for this checkout. Stop the manually started board before running the printed `launchctl bootstrap` command. The login item restarts the service after an exit and writes logs under `data/logs/`. Reinstall it if the checkout or Node executable moves.

If Homebrew removes the Node executable that launched Foreman, new helpers use the
supported Node at the original launch path. The Board and Machine page show a
Restart action. Under the login item, Foreman restarts automatically when idle and
records the restart on Machine. Tasks whose helpers failed because the old Node
disappeared resume after restart without using a fix attempt.

To remove it, use `npm run uninstall-login-item` and run the printed `launchctl bootout` command to stop the loaded service.

## Work on Foreman itself

See [Developing Foreman](docs/DEVELOPING.md) for the source layout, HTTP and store contracts, and test commands.
