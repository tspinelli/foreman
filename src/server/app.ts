import { doFirst, taskWaits } from '../core/task-waits.ts';
import { requestTidy } from '../worker/size-tidy.ts';
import { recordReviewOutcomes } from '../core/review-outcomes.ts';
import { classifySpec, cleanSpec } from '../worker/spec-seed.ts';
import { buildSpec, specSummary, undoSpec } from '../core/standing-spec.ts';
import { acceptNotice, acceptNoticeGroup, snoozeNotice, taskNotices } from '../core/task-notices.ts';
import { nodeHealth } from './node-health.ts';
import { nodeExecutable } from '../core/node-runtime.ts';
import { hotFiles } from '../core/hot-files.ts';
import { sharedFileCanHold } from '../worker/landing.ts';
import { setupRoutes } from './setup-routes.ts';
import { decisionRoutes } from './decisions.ts';
import { applyRecommended } from './first-run.ts';
import { savePageCheckVerdict } from './page-check.ts';
import { pictureUpdateCommand } from './picture-update.ts';
import { Environment, problems, repair } from '../worker/environment.ts';
import { machineIncidentMonitor } from '../worker/machine-incidents.ts';
import { machineLive, machineMeasurements, machinePage } from './machine-page.ts';
import { batteryNotice } from '../worker/power-watch.ts';
import { learnedIsolation } from '../core/test-isolation.ts';
import { checkAdmission, runningChecks } from '../worker/build-queue.ts';
import { taskTry, baseTry, baseTryState, createFeature, listFeatures, featureAction, featureReview, launchCheckView } from './features.ts';
import { recentStopRecommendation, reopenedRequest } from './rework.ts';
import { snoozeTask } from './snooze.ts';
import { reviewView, taskSummary } from './task-summary.ts';
import { taskActivity, TaskStages } from './task-stages.ts';
import { featuresFor, featureFinish, featureMoveProblem, waitingForBase } from '../core/features.ts';
import { formatFindings } from '../core/review-rounds.ts';
import { summarizeUsage, usageReadings } from './usage-summary.ts';
import { contextUsage } from './context-usage.ts';
import { usagePeriod } from '../core/store.ts';
import { TASK_CATEGORIES, taskCategory, plannedCategory } from '../core/task-kinds.ts';
import { fileAccess } from '../core/shared.ts';
import { undoPreview } from '../worker/undo.ts';
import { fallbackTitle, inferIntake, retitleLater } from '../worker/intake.ts';
import { createWithTeamChoice, saveTaskTeam } from './team.ts';
import { checkProvider, providerLines, providerNotices, providerView, researchOptions } from './providers.ts';
import { providerState } from '../worker/providers.ts';
import { useLearnedRules } from '../worker/learned-rules.ts';
import { waitingItems } from './waiting.ts';
import { Alerts, schedulerAlerts } from './alerts.ts';
import { CacheHealth } from './cache-health.ts';
import { HealthCheck } from './health.ts';
import { CliUpdates } from './cli-updates.ts';
import { commandsActive, agentRunsActive, cliAdmission } from '../worker/runner.ts';
import { addSources, sourceAction, sourceView, sourceStatus } from '../core/sources.ts';
import { conflictMarkers, resolveTarget, terminalFolderAllowed } from './folders.ts';
import { git, resolveBase } from '../worker/git.ts';
import { required, safeBranch, string, taskCreationInput } from '../core/validation.ts';
import { localBaseNotice } from '../worker/local-base.ts';
import { clearBuildArtifacts, taskBuildSettings } from './builds.ts';
import { buildSpeed, buildTimes } from '../worker/build-copy.ts';
import { StuckOperator } from './operator.ts';
import { buildStorage, CleanupSweep, preparedPruneReport, sweep } from '../worker/cleanup.ts';
import { applyChatSuggestion } from './chat-suggestions.ts';
import { selectionAfter, selectionFeature, suggestedTasks } from './suggested-tasks.ts';
import { withLock } from '../core/files.ts';
import { SelfUpdate } from './self-update.ts';
import { invalidateGraph, projectGraph } from './graph.ts';
import { tuningState, applyTuning, undoTuning, dismissTuning } from './tuning.ts';
import { usageInsights } from './insights.ts';
import { machineCosts } from '../worker/job-needs.ts';
import { liveScheduler, schedulerNotice } from '../worker/scheduler-admission.ts';
import { providerQueueNotices } from '../worker/provider-levels.ts';
import { machineReport } from '../worker/machine.ts';
import { releaseChecks, releasePreflight } from './preflight.ts';
import { summary, latestRelease, MorningSummary } from './summary.ts';
import { projectContext, listSkills, readSkill, improvementStatus, appendLesson } from '../core/context.ts';
import { listProposals, proposalReader, getProposal, proposalFiles, approveProposals, decideProposal, editSkill, enableSkill, propose, requestImprovement } from '../core/proposals.ts';
import { projectChatInfo, projectChatDiff, projectChatTask, endProjectChat } from '../worker/index.ts';
import { TryManager } from '../worker/try.ts';
import { ReleaseManager } from '../worker/release.ts';
import { Telegram } from '../integrations/telegram.ts';
import { Jira } from '../integrations/jira.ts';
import { repoCheck, pickFolder, repoInit, findFolder } from '../core/repositories.ts';
import { ProjectDownload } from './project-download.ts';
import { isForemanProject, removalBlock } from './project-removal.ts';
import { createProxySecret, publicSettings, updatePublicSettings, projectConnections } from '../core/settings.ts';
import { ModelRecommendations } from './model-recommendations.ts';
import { Models } from '../core/models.ts';
import type { ModelOptions } from '../core/models.ts';
import { createServer as httpServer } from 'node:http';
import type { IncomingMessage, ServerResponse, Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { clearBaseChecks } from '../core/base-check-cache.ts';
import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { stat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { ForemanError, ownerActions } from '../core/index.ts';
import type { ForemanStore, Action, Task, Change } from '../core/index.ts';
import { taskNote } from '../core/topic-notes.ts';
import { changeRetiredNote, noteSettings, noteUsage, retirementDate, retiredNote } from '../core/note-usage.ts';
import { searchKnowledge } from '../core/knowledge.ts';
import { send, body, requireJson, staticFile, contentType } from './http.ts';
import { ProxyListener, remoteGuard } from './remote-access.ts';
import type { ProxyOptions } from './remote-access.ts';
import { LiveStream } from './stream.ts';
import { mergeReviewDiff, taskDiff } from './diff.ts';
import { ceilings, currentReading } from '../worker/allowance.ts';
import { reviewRules } from './rules-review.ts';
import { sharedRules } from '../core/rules.ts';
import { draftRule } from './rules.ts';
import { draftReleaseNotes } from './release-notes.ts';
import { androidReleaseRoutes, duringBaseNotesDraft, withReleaseCut } from './release-android-routes.ts';
import { draftSetup, projectPreparation } from './setup.ts';
import { checkWebTry } from '../core/web-try.ts';
import { buildDetails, diagnoseBuild, repairBuild, finishAgentBuild } from './builds.ts';
import { buildDirectoryPath, preparationStorage, clearPrepared } from '../worker/preparation.ts';
import { fileHash } from '../core/skill-files.ts';
import { fetchSkill } from './skill-link.ts';
import { evaluateContext, readEvaluation, proposeEvaluated, evaluatedFiles } from './context-evaluation.ts';
import { LoginItem } from './login-item.ts';
import type { LoginItemOptions } from './login-item.ts';
import type { Worker } from '../worker/index.ts';

function unplannedBacklog(task: Task) {
  return task.backlog && !task.declined && !task.kind && (!task.plan.trim() || task.lane === 'fast' && !task.started_at) && ['inbox', 'queued'].includes(task.state);
}

function uiSnapshot(dir: string) {
  const hash = createHash('sha256');
  const files = new Map<string, Buffer>();
  const names = readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => entry.name);
  for (const name of names.sort()) {
    if (name.startsWith('.')) continue;
    const content = readFileSync(join(dir, name));
    files.set(name, content);
    hash.update(JSON.stringify([name, content.length])).update(content);
  }
  return { version: hash.digest('hex').slice(0, 12), files };
}

export function createServer(store: ForemanStore, options: ProxyOptions & { intake?: typeof inferIntake; uiDir?: string; jira?: Jira; telegram?: Telegram; trying?: TryManager; releases?: ReleaseManager; worker?: Worker; workerEnabled?: boolean; loginItem?: LoginItemOptions; models?: ModelOptions; selfUpdate?: SelfUpdate } = {}): Server {
  const intake = options.intake ?? inferIntake;
  const jira = options.jira ?? new Jira(store);
  const telegram = options.telegram ?? new Telegram(store, jira);
  const releases = options.releases ?? new ReleaseManager(store, jira);
  if (options.worker) options.worker.releasing = () => releases.alive;
  const taskStepRunning = (id: string) => {
    const live = options.worker?.live();
    return Boolean(live?.active.includes(id) || live?.chats.includes(`task:${id}`));
  };
  const stages = new TaskStages(store, taskStepRunning, id => {
    const live = options.worker?.live();
    if (live?.active.includes(id)) return;
    if (live?.chats.includes('task:' + id)) return 'Waiting for the task chat to finish.';
    if (options.workerEnabled === false || live?.closed) return 'Waiting because the worker is off.';
    if (live?.paused) return 'Waiting because the worker is paused.';
  });
  const cleanup = new CleanupSweep(store);
  const uiDir = options.uiDir || fileURLToPath(new URL('../ui/', import.meta.url));
  let ui = uiSnapshot(uiDir);
  const uiVersions = new Map([[ui.version, ui.files]]);
  const stream = new LiveStream(store);
  const alerts = new Alerts(store, telegram, { changed: () => stream.refreshOverview() });
  useLearnedRules(store, alerts);
  const onSchedulerNotice = (message?: string, kind?: string, recovered = false) => {
    stream.refreshOverview();
    const report = message ? alerts.report(kind, { firing: !recovered, value: recovered ? 'Clear' : 'Firing', text: message, recovered })
      : Promise.all(schedulerAlerts.map(id => alerts.report(id, { firing: false, value: 'Clear' })));
    void report.catch(error => store.changes.emit('warning', String(error)));
  };
  const cacheHealth = new CacheHealth(store, alerts, () => cleanup.failure());
  const contextCache = new Map<string, { value: ReturnType<typeof projectContext>; expires: number }>();
  const onStoreChange = (change: Change) => {
    stages.changed(change);
    if (!change.activity && !change.countersOnly) {
      const [area, project, entry] = relative(store.root, change.path).split('/');
      // A proposal or project configuration can affect shared rules and skills.
      const shared = ['', 'skills', 'context', 'foreman.json', 'usage.jsonl'].includes(area) ||
        area === 'projects' && (!project || !entry || entry === 'project.md' || entry === 'proposals');
      if (shared && area !== 'usage.jsonl') invalidateGraph(store);
      else if (entry === 'notes') invalidateGraph(store, project);
      if (shared) contextCache.clear();
      else if (change.project) contextCache.delete(change.project);
    }
  };
  store.changes.on('change', onStoreChange);
  const trying = options.trying ?? new TryManager(store);
  const operator = new StuckOperator(store, trying);
  const loginItem = new LoginItem(options.loginItem);
  let cliMaintenance = false, cliReserved = false, activeRequests = 0;
  const modelResearchEnabled = options.workerEnabled === true && process.env.FOREMAN_WORKER !== 'off' && !process.env.NODE_TEST_CONTEXT;
  const recommendations = new ModelRecommendations(store, modelResearchEnabled,
    () => stream.refreshOverview(), () => !cliMaintenance && !cliReserved);
  const models = new Models(store, options.models, recommendations);
  const selfUpdate = options.selfUpdate ?? new SelfUpdate(store, { enabled: false });
  const download = new ProjectDownload(store);
  selfUpdate.options.waitForDownload = () => download.finished;
  async function idle(allowUpgradePauses = false, recoveringUpgrade = false) {
    if (download.running || trying.alive || releases.alive || !recoveringUpgrade && (await store.listTasks()).some(task => ['planning', 'running', 'checking', 'landing'].includes(task.state) && !(allowUpgradePauses && task.worker?.pause?.kind === 'upgrade'))) return false;
    return options.worker ? options.worker.pauseWhenIdle() : true;
  }
  const storage = async (id: string) => { const project = await store.getProject(id); return { ...await releases.storage(id), prepared: await preparationStorage(store, project), builds: await buildStorage(store, project) }; };
  let changingLoginItem = false, restartDraining = false;
  const cliUpdates = new CliUpdates(store, {
    enabled: selfUpdate.enabled && !process.env.NODE_TEST_CONTEXT && resolve(store.root) === resolve(selfUpdate.root, 'data'),
    idle: async recovering => {
      if (changingLoginItem || restartDraining || activeRequests || agentRunsActive()) return false;
      cliReserved = true;
      try {
        if (!await idle(true, recovering)) return false;
        if (agentRunsActive() || trying.alive || releases.alive) { options.worker?.resume(); return false; }
        cliMaintenance = true; return true;
      } finally { cliReserved = false; }
    },
    resume: () => { cliMaintenance = false; options.worker?.resume(); },
    refresh: () => models.get(true),
  });
  const health = new HealthCheck(store, {
    cache: () => cacheHealth.report,
    enabled: options.workerEnabled === true && process.env.FOREMAN_WORKER !== 'off' && !process.env.NODE_TEST_CONTEXT,
    idle: async () => !cliMaintenance && !cliReserved && !agentRunsActive() && !trying.alive && !releases.alive &&
      !(await store.listTaskSummaries(undefined, ({ state }) => state)).some(state => ['planning', 'running', 'checking', 'landing'].includes(state)),
  });
  const morning = new MorningSummary(store, telegram, health.options.enabled ? () => health.check() : undefined, stages, alerts);
  morning.board = { update: lines => stream.providerNotices(providerNotices(lines)) };
  const admit = async (agent: 'claude' | 'codex') => {
    if (cliMaintenance) throw new ForemanError('Foreman is checking the CLIs. Try again shortly.', 409);
    const pause = (await store.chatPauses())[agent];
    if (pause?.kind === 'upgrade' && pause.until > Date.now()) throw new ForemanError(agent + ' failed its upgrade check. Open Settings to test again.', 409);
  };
  const updateExit = selfUpdate.options.exit;
  const resumeAfterRestartCheck = () => {
    if (!restartDraining) return;
    restartDraining = changingLoginItem = false;
    options.worker?.resume();
  };
  const restartBlocked = () => trying.alive ? 'Wait until Try it finishes before restarting.'
    : download.running ? 'Wait until the project download finishes before restarting.'
    : releases.alive ? 'Wait until the release or make finishes before restarting.' : undefined;
  const holdsChecks = () => selfUpdate.holdsChecks();
  const restartWork = () => runningChecks(store.root);
  const restartBusy = () => agentRunsActive() || commandsActive();
  Object.assign(selfUpdate.options, { exit: (reexec?: boolean, node?: string) => { changingLoginItem = true; updateExit?.(reexec, node); }, idle: async (urgent: boolean) => {
    if (cliReserved || cliMaintenance || changingLoginItem || activeRequests || restartBlocked() || !urgent && restartBusy()) return false;
    restartDraining = changingLoginItem = true;
    options.worker?.pauseForRestart();
    return true;
  }, refreshUi: () => {
    const next = uiSnapshot(uiDir);
    if (next.version === ui.version) return;
    ui = next;
    uiVersions.set(ui.version, ui.files);
    stream.uiUpdated(ui.version);
  }, releasing: () => releases.alive, restartBlocked, restartBusy, restartWork, resume: resumeAfterRestartCheck });
  const nodeBusy = () => Boolean(selfUpdate.inProgress || cliReserved || cliMaintenance || activeRequests ||
    restartBlocked() || restartBusy() || restartWork().length || options.worker?.restartWorkActive());
  const nodeHealthCheck = nodeHealth(store, selfUpdate, {
    changed: () => stream.refreshOverview(), busy: nodeBusy,
    reserve: async () => {
      if (changingLoginItem || nodeBusy()) return false;
      restartDraining = changingLoginItem = true;
      if (!options.worker || await options.worker.pauseWhenIdle(true)) return true;
      resumeAfterRestartCheck();
      return false;
    },
    release: resumeAfterRestartCheck,
  });
  async function readOverview() {
    const records = store.listTaskRecordsForDisplay();
    const proposals = proposalReader(store);
    const [waiting, overview, notices, providers, tasks, alertNotices] = await Promise.all([
      waitingItems(store, undefined, undefined, undefined, proposals), store.overview(task => task, { records, proposals }), models.notices(),
      Promise.all([store.readSettings(), records])
        .then(([settings, tasks]) => providerState(store, settings, false, tasks)),
      records, alerts.notices(),
    ]);
    const schedulerWarnings = [schedulerNotice(store), ...providerQueueNotices(store)].filter(Boolean).map(text => ({ kind: 'machine', text, href: '/machine' }));
    const schedulerWaiting = liveScheduler(store).waitingTasks();
    const now = Date.now(), today = new Date(now).setHours(0, 0, 0, 0);
    const [healthView, staged, cuts] = await Promise.all([
      health.view(waiting), stages.board(overview, taskSummary, tasks, today, now),
      Promise.all(overview.projects.filter(project => project.release).map(project => releases.runningBuild(project.id) ?? latestRelease(store, project.id))),
    ]);
    const landedReleases = cuts.filter(cut => cut && ('anchor' in cut || Date.parse(cut.at) >= today && Date.parse(cut.at) <= now));
    const battery = batteryNotice(store), nodeWarning = nodeHealthCheck.message();
    const { checked_at, items } = healthView;
    return { ...overview, ...staged, environment: problems(store, tasks),
      scheduler_waiting: schedulerWaiting, landed_releases: landedReleases, recent_more: overview.recent.length > 5, waiting, health: { checked_at, failing: items.filter(i => i.status === 'fail').length }, ui_version: ui.version, worker_enabled: options.workerEnabled !== false,
      task_notices: (await taskNotices(store)).filter(notice => overview.projects.some(project => project.id === notice.project)), model_recommendations: await recommendations.view(),
      notices: [...(nodeWarning ? [{ kind: 'node-upgrade', text: nodeWarning, href: '/machine' }] : []), ...(battery ? [battery] : []), ...notices, ...alertNotices, ...schedulerWarnings, ...providerNotices(providerLines(providers))], cli_updates: cliUpdates.view(), self_update: selfUpdate.view() };
  }
  let overviewRequest: ReturnType<typeof readOverview> | undefined;
  const guard = remoteGuard(store), setup = setupRoutes(store, loginItem, models, {
    idle: async setup => !(setup && (activeRequests > 1 || restartBusy())) && await idle(),
    reserve() {
      if (download.running) throw new ForemanError('Wait until the project download finishes before changing start at login or restarting.', 409);
      if (restartDraining) throw new ForemanError('Foreman is waiting to restart. Try again in a moment.', 409);
      if (changingLoginItem) throw new ForemanError('Foreman is restarting. Try again in a moment.', 409);
      changingLoginItem = true;
    },
    release(paused) { changingLoginItem = false; if (paused) options.worker?.resume(); },
    update: selfUpdate.options,
  });
  async function route(req: IncomingMessage, res: ServerResponse) {
    await guard(req);
    // Some actions ignore the body, so check its type before dispatch.
    if (Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding']) requireJson(req);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    let url: URL; let path: string;
    try { url = new URL(req.url || '/', 'http://127.0.0.1'); path = decodeURIComponent(url.pathname); }
    catch { throw new ForemanError('Use a valid URL.'); }
    let match: RegExpMatchArray | null;
    const method = req.method || 'GET';
    if ((cliReserved || cliMaintenance) && !['GET', 'HEAD'].includes(method)) throw new ForemanError('Foreman is checking the CLIs. Try again shortly.', 409);
    if (changingLoginItem && !['GET', 'HEAD'].includes(method)) throw new ForemanError('Foreman is restarting. Try again in a moment.', 409);
    if (!path.startsWith('/api/') && path !== '/api') {
      if (method !== 'GET' && method !== 'HEAD') throw new ForemanError('Use GET to read this page.', 405);
      const notePage = /^\/p\/[a-z0-9-]+\/notes\/(?:(?:research|sources)\/)?[^/]+\.md$/.test(path);
      const asset = /^\/assets\/([a-f0-9]{12})\/([a-z][a-z0-9-]*\.(?:js|css))$/.exec(path);
      const version = asset?.[1] ?? ui.version;
      const files = uiVersions.get(version);
      if (!files) throw new ForemanError('Foreman was updated. Reload to use the new version.', 404);
      return staticFile(res, files, asset ? '/' + asset[2] : notePage ? '/index.html' : path, {
        head: method === 'HEAD', version, immutable: Boolean(asset), acceptEncoding: req.headers['accept-encoding'],
      });
    }
    if (method === 'GET' && path === '/api/stream') return stream.connect(res);
    if (path.endsWith('/decisions') && await decisionRoutes(store, req, res, path, url.searchParams)) return;
    if (method === 'GET' && path === '/api/providers') {
      await models.get();
      return send(res, await providerView(store, url.searchParams.get('project')));
    }
    if (method === 'POST' && path === '/api/providers/test') {
      const { agent } = await body(req);
      if (agent !== 'claude' && agent !== 'codex') throw new ForemanError('Choose Claude or Codex.');
      return send(res, await checkProvider(store, agent, health.options.idle, models));
    }
    if (method === 'GET' && path === '/api/health') return send(res, await health.view());
    if (method === 'POST' && path === '/api/health/check') {
      const group = url.searchParams.get('group');
      if (group !== null && group !== 'remote' && group !== 'cli' && group !== 'disk' && group !== 'secrets') throw new ForemanError('Choose remotes, agent CLIs, secret files or disk space to check.', 400);
      await health.check(group ?? undefined);
      return send(res, await health.view());
    }
    if (method === 'GET' && path === '/api/overview') {
      const start = performance.now();
      const data = await (overviewRequest ??= readOverview().finally(() => { overviewRequest = undefined; }));
      send(res, data, 200, bytes => health.recordOverview(performance.now() - start, bytes));
      return;
    }
    if (method === 'GET' && path === '/api/recent-tasks') {
      const after = url.searchParams.get('after');
      const records = await store.listTaskSummaries(undefined, task => task);
      const rows = records.filter(task => ['done', 'cancelled'].includes(task.state) && !task.declined).slice(0, 20);
      const offset = rows.findIndex(task => task.id === after) + 1;
      if (!offset) throw new ForemanError('The finished list changed. Reload the board to continue.', 409);
      return send(res, { tasks: await stages.rows(rows.slice(offset, offset + 5), taskSummary, records), more: rows.length > offset + 5 });
    }
    if (method === 'GET' && path === '/api/summary') return send(res, await summary(store, url.searchParams.get('since')));
    if (method === 'POST' && path === '/api/summary/send') return send(res, await morning.sendNow());
    if (method === 'GET' && path === '/api/models') return send(res, {
      ...await models.get(url.searchParams.get('refresh') === '1'), recommendations: await recommendations.view(),
    });
    if (method === 'POST' && path === '/api/models/recommendation') {
      const input = await body(req);
      await recommendations.action(input.id, input.action);
      stream.refreshOverview();
      return send(res, { ok: true });
    }
    if (method === 'POST' && (match = path.match(/^\/api\/task-notices\/group\/([\w-]+)(\/dismiss)?$/))) return send(res, await acceptNoticeGroup(store, match[1], !!match[2]));
    if (method === 'POST' && (match = path.match(/^\/api\/task-notices\/([\w-]+)\/snooze$/))) return send(res, await snoozeNotice(store, match[1], (await body(req)).for));
    if (method === 'POST' && (match = path.match(/^\/api\/task-notices\/([\w-]+)(\/dismiss)?$/))) return send(res, await acceptNotice(store, match[1], !!match[2]));
    if (method === 'POST' && path === '/api/models/seen') return send(res, await models.seen());
    if (method === 'GET' && path === '/api/knowledge') {
      const q = url.searchParams.get('q')?.trim();
      if (!q) throw new ForemanError('Enter a word or phrase to search for.');
      const results = await searchKnowledge(store, { q, project: url.searchParams.get('project') || undefined, includeStuck: url.searchParams.get('include_stuck') === '1' });
      return send(res, { groups: Object.groupBy(results, item => item.project) });
    }
    if (method === 'GET' && path === '/api/projects') return send(res, { projects: await store.listProjects() });
    if (path === '/api/find-folder' && method === 'POST') return send(res, await findFolder(await body(req)));
    if (path === '/api/pick-folder' && method === 'POST') return send(res, await pickFolder());
    if (path === '/api/repo-init' && method === 'POST') return send(res, await repoInit((await body(req)).path));
    if (path === '/api/repo-check' && method === 'POST') return send(res, await repoCheck((await body(req)).path, await store.listProjects()));
    if (path === '/api/project-download' && method === 'GET') return send(res, download.view());
    if (path === '/api/project-download' && method === 'POST') {
      const input = await body(req);
      if (changingLoginItem || selfUpdate.inProgress && !download.running) throw new ForemanError('Foreman is checking for updates. Try again shortly.', 409);
      return send(res, download.start(input));
    }
    if (path === '/api/project-download/stop' && method === 'POST') {
      const { id } = await body(req);
      if (typeof id === 'number') await download.stop(id);
      return send(res, download.view());
    }
    if (path === '/api/projects/setup-draft' && method === 'POST') return send(res, await draftSetup(store, await body(req)));
    if (path === '/api/projects' && method === 'POST') {
      const project = await store.saveProject(await body(req));
      download.clear();
      return send(res, { project }, 201);
    }
    if (path === '/api/machine/restart-helper' && method === 'POST') {
      return send(res, await machineIncidents.restart(await body(req)));
    }
    if (path === '/api/machine/repair' && method === 'POST') {
      await repair(store, (await body(req)).id);
      return send(res, { ok: true });
    }
    if (path === '/api/machine/base-check-cache' && method === 'DELETE') {
      await clearBaseChecks(store);
      return send(res, { ok: true });
    }
    if (path === '/api/machine/tidy' && method === 'POST') {
      return send(res, { task: await requestTidy(store, (await body(req)).file) });
    }
    if (path === '/api/machine/page' && method === 'GET') {
      const mode = url.searchParams.get('refresh');
      const measurements = machineMeasurements().then(reading => ({ ...reading, incidents: machineIncidents.view() }));
      if (mode === 'live') return send(res, { ...await machineLive(store), ...await measurements });
      const [page, reading, warnings] = await Promise.all([machinePage(store, mode !== 'panels'), measurements, alerts.view()]);
      const prepared_pruning = await Promise.all(page.projects.map(async project => ({
        project: project.name, ...await preparedPruneReport(store, project.id).catch(() => undefined),
      })));
      return send(res, { ...page, environment: problems(store, await store.listTaskSummaries(undefined, task => task)), ...reading, cache: cacheHealth.report,
        prepared_pruning: prepared_pruning.filter(row => row.at), alerts: warnings, cli_updates: cliUpdates.view(),
        node_warning: nodeHealthCheck.message(), node_restarts: await nodeHealthCheck.history() });
    }
    if (path === '/api/alerts' && method === 'POST') {
      const { id, action } = await body(req);
      await alerts.act(id, action);
      stream.refreshOverview();
      return send(res, { ok: true });
    }
    if (path === '/api/machine/front' && method === 'POST') {
      const { id } = await body(req);
      if (typeof id !== 'string' || !liveScheduler(store).moveToFront(id)) throw new ForemanError('This job is no longer waiting. Pick another waiting job.', 409);
      stream.refreshOverview();
      return send(res, { ok: true, scheduler: 'new' });
    }
    if (path === '/api/machine/costs' && method === 'GET') return send(res, await machineCosts(store));
    if (path === '/api/machine' && method === 'GET') return send(res, await machineReport(store));
    if (path === '/api/setup' && method === 'GET') return setup.status(req, res, url);
    if (path === '/api/setup/fix' && ['GET', 'POST'].includes(method)) return setup.fix(req, res);
    if (path === '/api/setup/defaults' && method === 'POST') return send(res, await applyRecommended(store));
    if (path === '/api/settings' && method === 'GET') {
      const settings = await publicSettings(store);
      return send(res, { ...settings, removed_projects: await store.removedProjects(), proxy_status: await proxy.status(), health: await health.view(), cli_updates: cliUpdates.view(), self_update: selfUpdate.view(), model_warnings: await models.warnings(settings.model_rules), login_item: (await loginItem.inspect()).login_item });
    }
    if (method === 'POST' && path === '/api/settings/restore-project') return send(res, await store.moveProject({ folder: (await body(req)).folder }));
    if (method === 'POST' && path === '/api/settings/login-item') return setup.login(req, res);
    if (method === 'POST' && path === '/api/setup/restart') return setup.restart(req, res);
    if (method === 'POST' && path === '/api/setup/sign-in') return setup.signIn(req, res);
    if (method === 'POST' && path === '/api/cli-updates/check') return send(res, await cliUpdates.check());
    if (method === 'POST' && (path === '/api/cli-updates/test' || path === '/api/cli-updates/update')) {
      const { agent } = await body(req);
      if (agent !== 'claude' && agent !== 'codex') throw new ForemanError('Choose Claude or Codex.');
      return send(res, await (path.endsWith('/update') ? cliUpdates.check(true, undefined, agent) : cliUpdates.check(true, agent)));
    }
    if (method === 'POST' && path.startsWith('/api/self-update/')) {
      const action = path.slice('/api/self-update/'.length);
      if (action === 'check') return send(res, await selfUpdate.check('owner'));
      if (action === 'apply') return send(res, await selfUpdate.check('owner', true));
      if (action === 'restart') { const result = await (nodeHealthCheck.message() ? nodeHealthCheck.restart() : selfUpdate.restartNow()); return send(res, result); }
      if (action === 'dismiss') return send(res, await selfUpdate.dismiss());
      if (action === 'go-back') return send(res, await selfUpdate.goBack());
    }
    if (path === '/api/settings' && method === 'PUT') {
      const settings = await updatePublicSettings(store, await body(req));
      return send(res, { ...settings, proxy_status: await proxy.refresh(res) });
    }
    if (path === '/api/settings/proxy-secret' && method === 'POST') {
      const proxy_secret = await createProxySecret(store);
      return send(res, { proxy_secret, proxy_secret_set: true, proxy_status: await proxy.refresh(res) });
    }
    if (path === '/api/insights') {
      if (method !== 'GET') throw new ForemanError('Use GET to read insights.', 405);
      const dashboard = url.searchParams.has('dashboard') ? Object.fromEntries(url.searchParams) : undefined;
      return send(res, await usageInsights(store, { project: url.searchParams.get('project') || undefined, days: url.searchParams.get('days'), dashboard }));
    }
    if (path === '/api/context/rules-review' && method === 'POST') {
      const input = await body(req);
      if (typeof input.project !== 'string') throw new ForemanError('Choose a project for the rules review.');
      return send(res, await reviewRules(store, input.project));
    }
    if ((match = path.match(/^\/api(?:\/projects\/([^/]+))?\/tuning(?:\/(apply|undo|dismiss))?$/))) {
      const id = match[1], action = match[2];
      if (!action && method === 'GET') return send(res, await tuningState(store, id));
      if (method === 'POST' && action === 'apply') return send(res, await applyTuning(store, id, await body(req)));
      if (method === 'POST' && action === 'dismiss') return send(res, await dismissTuning(store, id, await body(req)));
      if (method === 'POST' && action === 'undo') return send(res, await undoTuning(store, id, await body(req)));
      throw new ForemanError('That request method is not supported here.', 405);
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/graph$/))) { if (method !== 'GET') throw new ForemanError('Use GET to read the graph.', 405); return send(res, await projectGraph(store, match[1])); }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/connections$/)) && method === 'GET') return send(res, await projectConnections(store, match[1]));
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/jira\/connection$/))) {
      if (method === 'PUT') return send(res, await jira.connect(match[1], await body(req)));
      if (method === 'DELETE') return send(res, await jira.disconnect(match[1]));
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/telegram$/))) {
      if (method === 'PUT') return send(res, await telegram.connect(match[1], await body(req)));
      if (method === 'DELETE') return send(res, await telegram.disconnect(match[1]));
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/context\/spec(?:\/(undo))?$/)) && (method === 'POST' || method === 'GET' && !match[2])) {
      const project = await store.getProject(match[1]);
      if (!project.standing_spec) throw new ForemanError('Turn on Keep a standing spec in Project settings first.');
      if (method === 'GET') return send(res, await specSummary(store, project.id, 'read'));
      if (match[2]) await undoSpec(store, project.id);
      else await buildSpec(store, project.id, classifySpec, { clean: cleanSpec, background: true });
      contextCache.delete(project.id);
      return send(res, { ok: true });
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/context$/)) && method === 'GET') {
      const id = match[1], cached = contextCache.get(id);
      if (cached && cached.expires > Date.now()) return send(res, await cached.value);
      const entry = { value: projectContext(store, id), expires: Infinity };
      contextCache.set(id, entry);
      try {
        const data = await entry.value;
        // Repository edits outside Foreman may not emit a store change.
        entry.expires = Date.now() + 60_000;
        return send(res, data);
      } catch (error) {
        if (contextCache.get(id) === entry) contextCache.delete(id);
        throw error;
      }
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/context\/retired-note$/)) && method === 'POST') {
      const project = await store.getProject(match[1]);
      const { file, action } = await body(req);
      if (typeof file !== 'string' || !['restore', 'delete', 'keep', 'retire'].includes(action)) throw new ForemanError('Choose a note and an action.');
      const remove = file.startsWith('sources/') ? () => sourceAction(store, project, file.slice(8, -3), 'delete', {}) : undefined;
      return send(res, await changeRetiredNote(store, project.id, file, action, remove));
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/context\/evaluate$/))) {
      if (method === 'GET') return send(res, { evaluation: await readEvaluation(store, match[1]) });
      if (method === 'POST') return send(res, await evaluateContext(store, match[1], await body(req)));
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/context\/evaluation-files$/)) && method === 'GET') {
      const evaluation = await readEvaluation(store, match[1]), item = evaluation?.verdicts.find(c => c.id === url.searchParams.get('id'));
      if (!item) throw new ForemanError('Choose an item from the saved evaluation.');
      return send(res, { files: (await evaluatedFiles(item))?.map(({ base64, ...file }) => file) ?? [] });
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/context\/skill-link$/)) && method === 'POST') {
      const input = await body(req), item = await fetchSkill({ url: input.url, commit: input.commit });
      if (item.installable === false) throw new ForemanError('This skill is too large to install here.');
      if (fileHash(Buffer.from(item.content)) !== input.sha256) throw new ForemanError('The skill changed. Fetch it again before proposing.', 409);
      const project = await store.getProject(match[1]), skills = await listSkills(store, project);
      const existing = skills.some(s => s.name === item.name && s.scope === 'project');
      return send(res, { proposal: await propose(store, project.id, { kind: existing ? 'skill-update' : 'skill-new', name: item.name, title: `${existing ? 'Update' : 'Add'} ${item.name}`, why: `From ${item.source}.`, after: item.content, as_is: true, project_only: true, files: item.files, cautions: item.cautions }) });
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/context\/propose$/)) && method === 'POST') return send(res, await proposeEvaluated(store, match[1], await body(req)));
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/context\/shared-rules-file$/)) && method === 'PUT') return send(res, { proposal: await propose(store, match[1], { kind: 'shared-rules-file', title: 'Edit shared rules', why: 'Owner edit.', after: (await body(req)).content }) });
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/context\/rules-file$/)) && method === 'PUT') return send(res, { proposal: await propose(store, match[1], { kind: 'rules-file', title: 'Edit the whole rules file', why: 'Owner edit.', after: (await body(req)).content }) });
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/context\/agents\/([^/]+)$/)) && method === 'PUT') return send(res, { proposal: await propose(store, match[1], { kind: 'agent-update', name: match[2], title: `Edit agent ${match[2]}`, why: 'Owner edit.', after: (await body(req)).content }) });
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/skills\/([^/]+)$/))) {
      if (method === 'GET') return send(res, await readSkill(store, await store.getProject(match[1]), match[2]));
      if (method === 'PUT') { const input = await body(req); return send(res, await editSkill(store, match[1], match[2], input.content, typeof input.source === 'string' && input.source ? input.source.slice(0, 500) : undefined)); }
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/skills\/([^/]+)\/enabled$/)) && method === 'POST') return send(res, await enableSkill(store, match[1], match[2], (await body(req)).enabled));
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/rules$/)) && method === 'PUT') return send(res, { proposal: await propose(store, match[1], { kind: 'rule-add', title: 'Update project rules', why: 'Owner edit.', after: (await body(req)).managed }) });
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/proposals$/)) && method === 'GET') return send(res, { proposals: await listProposals(store, match[1]) });
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/proposals\/approve$/)) && method === 'POST') {
      const ids = (await body(req))?.ids;
      if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string')) throw new ForemanError('Select at least one change to approve.');
      return send(res, await approveProposals(store, match[1], ids));
    }
    if ((match = path.match(/^\/api\/proposals\/([^/]+)\/files$/)) && method === 'GET') {
      const proposal = await getProposal(store, match[1]);
      return send(res, { files: (await proposalFiles(store, proposal)).map(({ base64, ...file }) => file) });
    }
    if ((match = path.match(/^\/api\/proposals\/([^/]+)\/(approve|reject)$/)) && method === 'POST') { await body(req); return send(res, { proposal: await decideProposal(store, match[1], match[2] === 'approve') }); }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/improve$/)) && method === 'GET') return send(res, await improvementStatus(store, match[1]));
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/improve$/)) && method === 'POST') { await body(req); return send(res, await requestImprovement(store, match[1])); }
    if ((match = path.match(/^\/api\/(tasks|projects)\/([^/]+)\/suggested-tasks\/(research|review|chat|options)(?:\/([^/]+))?$/)) && ['GET', 'POST'].includes(method)) {
      return send(res, await suggestedTasks(store, match[1] === 'tasks' ? 'task' : 'project', match[2], match[3] as 'research' | 'review' | 'chat' | 'options', match[4], method === 'POST' ? await body(req) : undefined));
    }
    if ((match = path.match(/^\/api\/(tasks|projects)\/([^/]+)\/chat\/suggestions\/([^/]+)\/(\d+)$/)) && method === 'POST') {
      const input = await body(req); return send(res, await applyChatSuggestion(store, match[1] === 'tasks' ? 'task' : 'project', match[2], match[3], Number(match[4]), typeof input.project === 'string' ? input.project : undefined, intake, input.start === true));
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/amend$/)) && method === 'POST') {
      const input = await body(req);
      if (typeof input.message === 'string') return send(res, await applyChatSuggestion(store, 'task', match[1], input.message, null, undefined, intake, input.start === true));
      return send(res, { task: await store.amendTask(match[1], input.text) });
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/chat\/attachments\/([^/]+)$/)) && method === 'GET') {
      const bytes = await store.readChatAttachment('project', match[1], match[2]);
      res.writeHead(200, { 'Content-Type': contentType(match[2]), 'Content-Length': bytes.length, 'Cache-Control': 'no-cache', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(match[2])}` });
      return res.end(bytes);
    }
    if ((match = path.match(/^\/api\/(tasks|projects)\/([^/]+)\/chat\/earlier(?:\/([^/]+))?$/)) && method === 'GET') {
      return send(res, await store.chatConversation(match[1] === 'tasks' ? 'task' : 'project', match[2], match[3]));
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/chat$/))) {
      if (method === 'GET') return send(res, await store.chatConversation('task', match[1]));
      if (method === 'POST') { const input = await body(req); return send(res, await store.sendChat('task', match[1], input.text, input.attachments)); }
      if (method === 'DELETE') { await withLock(await store.chatPath('task', match[1], 'chat-control'), () => store.archiveChat('task', match![1])); return send(res, await store.chatConversation('task', match[1])); }
      throw new ForemanError('That request method is not supported here.', 405);
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/chat(?:\/(diff|task))?$/))) {
      const id = match[1];
      if (match[2] === 'diff' && method === 'GET') return send(res, await projectChatDiff(store, id, url.searchParams.get('full') === '1'));
      if (match[2] === 'task' && method === 'POST') return send(res, { task: await projectChatTask(store, id, (await body(req)).title) });
      if (!match[2] && method === 'GET') return send(res, await projectChatInfo(store, id));
      if (!match[2] && method === 'POST') { const input = await body(req); return send(res, await store.sendChat('project', id, input.text, input.attachments)); }
      if (!match[2] && method === 'DELETE') { await endProjectChat(store, id); return send(res, { messages: [], changes: false }); }
      throw new ForemanError('That request method is not supported here.', 405);
    }

    if ((match = path.match(/^\/api\/projects\/([^/]+)\/jira\/projects$/)) && method === 'GET') return send(res, { projects: await jira.projects(match[1]) });
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/jira\/options$/)) && method === 'GET') return send(res, await jira.options(match[1], url.searchParams.get('key') ?? undefined));
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/jira\/tickets$/)) && method === 'GET') return send(res, { tickets: await jira.tickets(match[1], url.searchParams.get('q') ?? '', url.searchParams.get('refresh') === '1') });
    if (path === '/api/skills/fetch' && method === 'POST') return send(res, await fetchSkill(await body(req)));
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/setup-draft$/)) && method === 'POST') return send(res, await draftSetup(store, await body(req), match[1]));
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/rules\/draft$/)) && method === 'POST') return send(res, await draftRule(store, match[1], await body(req)));
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/release\/android(?:\/(check|push))?$/)) && method === 'POST') return await androidReleaseRoutes(store, releases, req, res, match, method);
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/release\/android\/(settings)$/)) && (method === 'GET' || method === 'PUT')) return await androidReleaseRoutes(store, releases, req, res, match, method);
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/release\/android\/(download)$/)) && method === 'GET') return await androidReleaseRoutes(store, releases, req, res, match, method);
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/release\/notes$/)) && method === 'POST') {
      const { fresh, feature } = await body(req);
      const project = match[1], branch = typeof feature === 'string' && feature.trim() ? feature : undefined;
      const draft = () => draftReleaseNotes(store, project, fresh === true || url.searchParams.get('fresh') === '1', branch);
      return send(res, await (branch ? draft() : duringBaseNotesDraft(store, project, draft)));
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/release$/)) && method === 'GET') {
      const { waiting, jira_pending, ...release } = await releases.view(match[1]);
      return send(res, { ...release,
        waiting: waiting.map(({ id, title, jira_key }) => ({ id, title, jira_key })),
        jira_pending: jira_pending.map(({ id, title, jira_key, jira_pending }) => ({ id, title, jira_key, jira_pending })),
      });
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/release\/preflight$/)) && method === 'GET') return send(res, await releasePreflight(store, match[1], url.searchParams.get('refresh') === '1'));
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/release\/checks$/)) && method === 'GET') return send(res, await releaseChecks(store, releases, match[1], { trying }));
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/release$/)) && method === 'POST') {
      const project = match[1], { notes, anyway, feature } = await body(req);
      return await withReleaseCut(store, project, async () => {
        const result = await releaseChecks(store, releases, project, { trying, cutting: true });
        const failures = result.checks.filter(c => c.status === 'fail');
        if (failures.length || anyway !== true && result.checks.some(c => c.status === 'warn')) {
          return send(res, { ...result, error: failures.length ? failures.map(c => c.title + ': ' + c.detail).join(' ') : 'Review the warnings before choosing Cut anyway.' }, 409);
        }
        return send(res, { state: await releases.start(project, notes, feature, false, result.deferred) });
      });
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/release\/push$/)) && method === 'POST') return send(res, { state: await releases.pushNow(match[1], (await body(req)).feature) });
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/release\/make$/)) && method === 'POST') return send(res, { made: await releases.make(match[1], String((await body(req)).name ?? '')) });
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/release\/reveal$/)) && method === 'POST') return send(res, await releases.reveal(match[1], (await body(req)).file));
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/preparation$/)) && method === 'GET') return send(res, await projectPreparation(store, match[1]));
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/open-folder$/)) && method === 'POST') {
      const project = await store.getProject(match[1]);
      const { folder } = await body(req);
      if (folder !== 'project' && folder !== 'build') throw new ForemanError('Pick the project folder or the build folder.', 400);
      const directory = folder === 'project' ? resolve(project.repo, project.subdir || '') : await buildDirectoryPath(store, project);
      if (!(await stat(directory, { throwIfNoEntry: false }))?.isDirectory()) {
        throw new ForemanError(folder === 'build' ? 'This folder does not exist yet. Foreman makes it during the first build.' : 'The project folder is missing. Check its location on this Mac.', 404);
      }
      const opener = spawn('/usr/bin/open', [directory], { detached: true, stdio: 'ignore' });
      const [code] = await once(opener, 'exit');
      if (code !== 0) throw new ForemanError('Finder could not open this folder. Check its location on this Mac.', 500);
      return send(res, { folder: directory });
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/build-artifacts$/)) && method === 'DELETE') {
      const project = await store.getProject(match[1]);
      await clearBuildArtifacts(store, trying, project);
      return send(res, await preparationStorage(store, project));
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/prepared$/)) && method === 'DELETE') {
      const project = await store.getProject(match[1]);
      if ((await store.listTasks()).some(task => task.project === project.id && (task.trying?.running || ['planning', 'running', 'checking', 'landing'].includes(task.state)))) throw new ForemanError('Wait until this project’s work finishes before clearing prepared files.', 409);
      await clearPrepared(store, project); return send(res, await preparationStorage(store, project));
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/cleanup$/)) && method === 'POST') {
      if (options.workerEnabled !== true || process.env.FOREMAN_WORKER === 'off') throw new ForemanError('Cleanup is unavailable while the worker is disabled.', 409);
      await store.getProject(match[1]);
      const { item } = await body(req);
      if (item !== undefined && (typeof item !== 'string' || !item)) throw new ForemanError('Choose a listed storage item.');
      await sweep(store, match[1], item); return send(res, await storage(match[1]));
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/release\/storage$/)) && method === 'GET') return send(res, await storage(match[1]));
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/release\/storage\/file$/)) && method === 'DELETE') { await releases.deleteFile(match[1], String((await body(req)).file ?? '')); return send(res, await storage(match[1])); }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/release\/storage\/copy$/)) && method === 'DELETE') { await releases.removeCopy(match[1]); return send(res, await storage(match[1])); }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/release\/stop$/)) && method === 'POST') { await releases.stop(match[1]); return send(res, {}); }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/jira\/status$/)) && method === 'GET') return send(res, await jira.status(match[1]));
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/jira\/keep-open$/)) && method === 'PUT') {
      return send(res, { task: await jira.setKeepOpen(match[1], (await body(req)).keep_open) });
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/jira\/note$/)) && method === 'POST') {
      return send(res, await jira.addNote(match[1], await body(req)));
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/jira\/sync$/)) && method === 'POST') return send(res, { task: await jira.syncDone(match[1], (await body(req)).build, true) });
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/jira\/tickets\/([^/]+)$/)) && method === 'GET') return send(res, await jira.ticket(match[1], match[2]));
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/jira\/images\/([^/]+)$/)) && method === 'GET') {
      const image = await jira.image(match[1], match[2]);
      res.writeHead(200, { 'Content-Type': image.type, 'Content-Length': image.bytes.length, 'Cache-Control': 'private, max-age=300' }); res.end(image.bytes); return;
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/jira\/tickets\/([^/]+)\/done$/)) && method === 'POST') return send(res, await jira.markDone(match[1], match[2], (await body(req)).build));
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/jira\/tickets\/([^/]+)\/import$/)) && method === 'POST') {
      const { title, request, note, auto_plan } = await body(req);
      if (title !== undefined) required(title, 'a title');
      if (request !== undefined) string(request, 'ticket text');
      if (note !== undefined) string(note, 'note');
      return send(res, { task: await jira.importTicket(match[1], match[2], auto_plan === true, false, { title, request, note }) }, 201);
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/features\/review$/)) && method === 'GET') {
      const project = await store.getProject(match[1]);
      return send(res, { review: await featureReview(store, project, url.searchParams.get('branch') ?? ''),
        next_build: project.release ? await releases.nextBuild(project.id) : undefined });
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/features\/(finish|abandon|try)$/)) && method === 'POST') {
      const project = await store.getProject(match[1]);
      const { branch } = await body(req);
      return send(res, await featureAction(store, project, branch, match[2] as 'finish' | 'abandon' | 'try'));
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/base-try$/))) {
      if (method === 'GET') return send(res, await baseTryState(store, await store.getProject(match[1]), url.searchParams.get('local') === '1'));
      if (method === 'POST') {
        const { step, commit } = await body(req);
        const result = await baseTry(store, await store.getProject(match[1]), step, commit);
        return 'moved' in result ? send(res, { ...result, error: 'The branch moved. Try again at the new commit.' }, 409) : send(res, result);
      }
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/features$/)) && method === 'POST') {
      return send(res, { feature: await createFeature(store, await store.getProject(match[1]), (await body(req)).name) }, 201);
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/test-isolation$/))) {
      if (method === 'GET') return send(res, { learned: learnedIsolation(await store.getProject(match[1])) });
      if (method === 'POST') return send(res, { learned: await store.undoTestIsolation(match[1], (await body(req)).file) });
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/remove$/)) && (method === 'GET' || method === 'DELETE')) {
      if (method === 'DELETE') return send(res, await store.moveProject({ id: match[1], check: p => removalBlock(store, p, releases, download, options.worker) }));
      const project = await store.getProject(match[1]), blocked = await removalBlock(store, project, releases, download, options.worker);
      return send(res, blocked ? { blocked } : { name: project.name, tasks: (await store.listTaskRecordsForDisplay(project.id)).length, notes: (await store.listNotes(project.id)).length });
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)$/)) && method === 'PUT') {
      const project = await store.saveProject(await body(req), match[1]);
      return send(res, { project, ...await checkWebTry(project) });
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)$/)) && method === 'GET') {
      const id = match[1];
      const records = () => store.listTaskSummaries(id, task => task);
      const tasks = async () => { const rows = await records(); return stages.rows(rows, taskSummary, rows); };
      const finishedParam = Number(url.searchParams.get('finished'));
      const finishedLimit = Number.isSafeInteger(finishedParam) && finishedParam >= 5 ? finishedParam : 5;
      const projectRows = async () => {
        const rows = await records();
        const finished = rows.filter(task => !task.declined && ['done', 'cancelled'].includes(task.state));
        const shown = new Set(finished.slice(0, finishedLimit).map(task => task.id));
        return {
          tasks: await stages.rows(rows.filter(task => !['done', 'cancelled'].includes(task.state) || shown.has(task.id)), taskSummary, rows),
          finished_count: finished.length,
          release_count: waitingForBase(rows).length,
          earlier_feature_stories: finished.filter(task => task.feature && !shown.has(task.id))
            .map(({ id, title, state, feature, feature_work, kind }) => ({ id, title, state, feature, feature_work: feature_work?.action, kind })),
        };
      };
      if (url.searchParams.get('view') === 'project-tasks') return send(res, await projectRows());
      if (url.searchParams.get('tasks_only') === '1') return send(res, { tasks: await tasks() });
      const project = await store.getProject(id);
      if (url.searchParams.get('view') === 'task') {
        const showTry = url.searchParams.get('try') === '1';
        const [build_speed, build_times, next_build] = await Promise.all([
          showTry ? buildSpeed(store, project) : undefined,
          showTry ? buildTimes(store, project) : undefined,
          url.searchParams.get('release') === '1' ? releases.nextBuild(id) : undefined,
        ]);
        return send(res, { project: taskBuildSettings(project), build_speed, build_times, next_build });
      }
      const view = url.searchParams.get('view');
      const branchesFor = () => {
        const signal = AbortSignal.timeout(5000);
        return Promise.all([
          git(project.repo, ['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads/'], signal),
          project.base || resolveBase(project.repo, signal).then(base => base.name),
        ]).then(([refs, base]) => refs.split('\n').filter(name => name !== base && safeBranch(name)));
      };
      if (view === 'branches') return send(res, { branches: await branchesFor() });
      if (view === 'project') {
        const [rows, local_base, features, research, picture_update] = await Promise.all([
          projectRows(), localBaseNotice(store, project).catch(() => null), listFeatures(store, project), researchOptions(store), pictureUpdateCommand(project),
        ]);
        return send(res, { project: { name: project.name, base: project.base, release: Boolean(project.release), fast_lane: project.fast_lane, checks: project.checks, gates: project.gates, jira: project.jira },
          ...rows, local_base, features, ...research, picture_update });
      }
      const [branches, share_access, local_base, build_speed, shared, taskRows, next_build, features] = await Promise.all([
        view === 'settings' ? undefined : branchesFor().catch(() => []),
        fileAccess(project).catch(() => null),
        view === 'settings' ? undefined : localBaseNotice(store, project).catch(() => null),
        view === 'settings' ? undefined : buildSpeed(store, project),
        sharedRules({ ...project, shared_rules: undefined }).catch(() => null),
        view === 'settings' ? undefined : tasks(),
        view === 'settings' ? undefined : releases.nextBuild(id),
        view === 'settings' ? undefined : listFeatures(store, project),
      ]);
      return send(res, { project, branches, share_access, local_base, build_speed, shared_rules_default: shared?.path ?? null, tasks: taskRows, next_build, features, is_foreman: view === 'settings' ? await isForemanProject(project) : undefined });
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/tasks$/)) && method === 'POST') {
      const input = await body(req);
      const infer = (input.title == null || typeof input.title === 'string' && !input.title.trim()) && typeof input.request === 'string' && input.request.trim();
      const projectId = match[1];
      const taskInput = taskCreationInput(input, infer ? fallbackTitle(input.request) : input.title);
      const create = () => createWithTeamChoice(store, projectId, taskInput);
      const task = input.plan_follow_up === true && input.backlog === true && Array.isArray(input.links) && input.links.length === 1
        ? await withLock('plan-follow-up:' + projectId, async () => {
          const matches = await store.listTaskSummaries(projectId, t =>
            t.links?.includes(input.links[0]) && t.title === input.title && t.request === input.request && t.state !== 'cancelled' ? t.id : null);
          const id = matches.find(id => id !== null);
          return id ? store.getTask(id) : create();
        })
        : input.review_follow_up && input.backlog === true && input.after?.length === 1
        ? await withLock('review-follow-up:' + projectId, async () => (await store.listTasks(projectId)).find(t => t.after?.includes(input.after[0]) && t.title === input.title && t.request === input.request && t.state !== 'cancelled') ?? await create())
        : await create();
      if (infer) void retitleLater(store, task, intake(store, task.project, task.request));
      return send(res, { task }, 201);
    }
    if (method === 'GET' && path === '/api/tasks') return send(res, { tasks: (await store.listTaskSummaries(undefined, ({ id, title, project, state }) => ({ id, title, project, state }))).filter(t => !['done', 'cancelled'].includes(t.state)) });
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/(batches|start-selection)$/)) && method === 'POST') {
      const project = match[1], input = await body(req);
      const start = match[2] === 'start-selection', mode = start ? input.mode : 'batch';
      if (!['ordered', 'parallel', 'batch'].includes(mode)) throw new ForemanError('Choose how these tasks should run.');
      return send(res, await withLock(`batch-create:${project}`, async () => {
        const tasks = await store.listTasks(project);
        const reserved = new Set(tasks.filter(t => t.kind === 'batch' && !['done', 'cancelled'].includes(t.state)).flatMap(t => t.batch!.items));
        const eligible = (t: Task) => !reserved.has(t.id) && (mode === 'batch' ? unplannedBacklog(t) :
          t.backlog && !t.declined && ['inbox', 'queued'].includes(t.state));
        let ids = input.tasks ?? [];
        const keys = input.jira ?? [];
        if (![ids, keys].every(a => Array.isArray(a) && a.every(x => typeof x === 'string'))) throw new ForemanError('Tick backlog items or Jira tickets.');
        if (input.next !== undefined) {
          if (mode !== 'batch' || ids.length || keys.length || !Number.isInteger(input.next) || input.next < 2 || input.next > 10) throw new ForemanError('Choose 2 to 10 by priority, or tick items yourself.');
          ids = tasks.filter(eligible).sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.created.localeCompare(b.created)).slice(0, input.next).map(t => t.id);
          if (ids.length < input.next) throw new ForemanError('There are too few available backlog items. Choose a smaller batch.');
        }
        const count = ids.length + keys.length;
        const min = mode === 'batch' ? 2 : 1, max = mode === 'batch' ? 10 : 100;
        if (count < min || count > max || new Set(ids).size !== ids.length || new Set(keys.map((key: string) => key.toUpperCase())).size !== keys.length) throw new ForemanError(`Choose ${min} to ${max} different items.`);
        if (keys.some((key: string) => !/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(key))) throw new ForemanError('Choose a valid Jira ticket.');
        const items: Task[] = [];
        function add(t?: Task) {
          if (!t || !eligible(t) || items.some(item => item.id === t.id)) throw new ForemanError(mode === 'batch' ? 'Choose different unplanned backlog items from this project that are free of other open batches.' : 'Choose different items that are still in this project’s backlog and free of other open batches.');
          items.push(t);
        }
        for (const id of ids) add(tasks.find(t => t.id === id));
        for (const key of keys) add(await jira.importTicket(project, key, false, true));
        let batchFeature: string | undefined;
        if (start) {
          const destination = input.feature !== undefined || input.new_feature !== undefined
            ? { feature: await selectionFeature(store, project, input) } : undefined;
          await store.prepareBacklogSelection(project, items.map((task, index) => ({
            id: task.id, after: current => selectionAfter(mode, items[index - 1]?.id, current.after ?? []),
            auto_plan: mode !== 'batch' && input.auto_plan === true && Boolean(task.jira_key),
          })), destination);
          if (mode !== 'batch') {
            // Stage dependencies before releasing any work. In ordered mode the first task is released last.
            const released = new Map<string, Task>();
            for (const task of [...items].reverse()) released.set(task.id, await store.editTask(task.id, { backlog: false }));
            return { tasks: items.map(task => released.get(task.id)!) };
          }
          batchFeature = destination?.feature;
        }
        const request = items.map(t => `${t.id}: ${t.title}\n${t.request}${t.after?.length ? '\nAlready starts after ' + t.after.join(', ') : ''}`).join('\n\n');
        return { task: await store.createTask(project, { title: `Plan a batch: ${count} items`, request, kind: 'batch' }, t => ({ ...t, feature: batchFeature, batch: { items: items.map(item => item.id) } })) };
      }), 201);
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/batch-approve$/)) && method === 'POST') {
      const id = match[1], { order } = await body(req);
      const task = await store.updateTask(id, async parent => {
        const batch = parent.batch;
        if (parent.kind !== 'batch' || parent.state !== 'ready' || !batch?.plans) throw new ForemanError('Open a batch with a plan ready to approve.');
        if (!Array.isArray(order) || !order.length || new Set(order).size !== order.length || order.some(id => !batch.items.includes(id))) throw new ForemanError('Keep at least one item and list each kept item once.');
        const members = await Promise.all(batch.items.map(id => store.getTask(id)));
        const started = members.filter(t => t.approved_in_batch === id);
        if (started.some(t => order[t.rank!] !== t.id)) throw new ForemanError('Some items were already queued. Keep those items in their approved positions and try again.');
        const kept = order.map(id => members.find(t => t.id === id)!);
        const plans = kept.map(t => batch.plans!.find(p => p.task === t.id)!);
        for (const [i, t] of kept.entries()) {
          if (t.approved_in_batch !== id && !unplannedBacklog(t)) throw new ForemanError(`${t.title} has already started. Drop it before approving.`);
          const dependencies = new Set([...(t.after ?? []), ...plans[i].after.filter(dep => order.includes(dep))]);
          if (dependencies.size > 10) throw new ForemanError(`${t.title} would wait for more than ten tasks. Drop a prerequisite or plan a smaller batch.`);
          for (const dep of dependencies) {
            if (order.indexOf(dep) >= i) throw new ForemanError(`Move ${t.title} below ${kept[order.indexOf(dep)].title}, because it starts after that item.`);
          }
        }
        for (const [i, plan] of plans.entries()) {
          if (kept[i].approved_in_batch === id) continue;
          await store.updateTask(plan.task, t => {
            if (!unplannedBacklog(t)) throw new ForemanError(`${t.title} is no longer waiting in the backlog.`);
            return { ...t, ...plannedCategory(t, plan.category), size: plan.size, steps: [...new Set<Task['steps'][number]>([...plan.steps, 'code', 'check'])], files: plan.files, areas: plan.areas, spec: plan.spec, plan: plan.plan,
              after: [...new Set([...(t.after ?? []), ...plan.after.filter(dep => order.includes(dep))])], requested_gates: plan.steps.includes('security') ? ['security'] : t.requested_gates,
              backlog: false, ...(t.lane === 'fast' ? { lane: 'full' as const, lane_source: 'auto' as const } : {}), state: 'queued', approved_in_batch: id, rank: i };
          });
          await store.appendEvent(plan.task, { type: 'approved', t: new Date().toISOString(), text: `Plan approved in batch ${id}`, data: { from: kept[i].state, to: 'queued' } });
        }
        return { ...parent, batch: { ...batch, approved: order }, state: 'done', needs_you: false, needs_you_reason: '' };
      });
      await store.appendEvent(id, { type: 'done', t: new Date().toISOString(), text: 'Approved the batch plan.', data: { from: 'ready', to: 'done' } });
      return send(res, { task });
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/page-check\/verdict$/)) && method === 'POST') return send(res, { task: await savePageCheckVerdict(store, match[1], await body(req)) });
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/snooze$/)) && method === 'POST') return send(res, await snoozeTask(store, match[1], await body(req)));
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/seen$/)) && method === 'POST') {
      return send(res, { task: await store.updateTask(match[1], task => {
        if (task.snooze && (!task.snooze.until || Date.parse(task.snooze.until) > Date.now())) return task;
        return task.kind === 'research' && task.state === 'ready' ? { ...task, needs_you: false, needs_you_reason: '', research: { ...task.research, seen: true } } : task;
      }) });
    }
    if (method === 'PUT' && (match = path.match(/^\/api\/tasks\/([^/]+)\/team$/))) return send(res, { task: await saveTaskTeam(store, match[1], await body(req)) });
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/research-tasks$/)) && method === 'POST') {
      return send(res, await suggestedTasks(store, 'task', match[1], 'research', '', await body(req)));
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/option-task$/)) && method === 'POST') {
      const id = match[1], input = await body(req);
      return send(res, await withLock(`task-options:${id}`, async () => {
        const task = await store.getTask(id), o = task.options?.[input.index];
        if (!Number.isInteger(input.index) || input.index < 0 || !o) throw new ForemanError('Choose an option from this task.');
        if (o.task) throw new ForemanError('A task has already been created for this option.', 409);
        const child = await store.createTask(task.project, { title: o.title, feature: task.feature, request: `${o.request}\n\nChosen option from: ${task.title} (${task.id})`, backlog: true, links: [task.id], attachments: [{ name: 'options-source-plan.md', base64: Buffer.from(task.plan).toString('base64') }] }, t => ({ ...t, size: o.size }));
        await store.updateTask(id, t => ({ ...t, options: t.options?.map((option, index) => index === input.index ? { ...option, task: child.id } : option) }));
        return { task: child };
      }));
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/handoff$/)) && method === 'POST') {
      let child: Task | undefined;
      await store.updateTask(match[1], async task => {
        if (!task.mismatch || task.mismatch.handoff || task.mismatch.data_file || ['done', 'cancelled'].includes(task.state)) throw new ForemanError('This task cannot be handed off.', 409);
        await store.getProject(task.mismatch.project);
        child = await store.createTask(task.mismatch.project, { title: task.title, request: `${task.request}\n\nHanded off from ${task.project}/${task.id}: ${task.mismatch.reason}` });
        return { ...task, mismatch: { ...task.mismatch, handoff: child.id } };
      });
      await store.transition(match[1], 'cancel', `Handed off to ${child!.project} as ${child!.id}.`);
      return send(res, { task: child }, 201);
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/undo$/)) && ['GET', 'POST'].includes(method)) {
      const id = match[1];
      const { project } = await store.getTask(id);
      return await withLock('release-or-undo:' + project, async () => {
        const task = await store.getTask(id);
        const preview = await undoPreview(await store.getProject(task.project), task, await store.listTasks(task.project));
        if (method === 'GET') return send(res, preview);
        if (!preview.allowed) throw new ForemanError(preview.reason, 409);
        const release = await releases.view(project);
        if (release.state?.running || release.android_state?.running) throw new ForemanError('A release is running. Reopen this section after it finishes.', 409);
        const undo = await store.createTask(task.project, { title: `Undo ${id}: ${task.title}`, request: `Revert the landing commit for ${id}.`, jira_key: task.jira_key, reverts: { task: id, commit: task.landed_commit! } });
        return send(res, { task: undo }, 201);
      });
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/reopen$/)) && method === 'POST') {
      const task = await store.getTask(match[1]), input = await body(req);
      if (task.state !== 'done' || task.kind) throw new ForemanError('Only a finished task can be reported as broken.', 409);
      const note = typeof input.note === 'string' ? input.note.trim() : '';
      if (!note) throw new ForemanError('Describe what is wrong now.');
      return send(res, { task: await store.createTask(task.project, { title: `Fix again: ${task.title}`, feature: task.feature, request: reopenedRequest(task, note), jira_key: task.jira_key, attachments: input.attachments },
        fix => ({ ...fix, lane: 'full', lane_source: 'owner' })) }, 201);
    }
    if (method === 'POST' && path === '/api/terminal') {
      const { path: folder } = await body(req);
      const settings = await store.readSettings();
      if (!await terminalFolderAllowed(settings, await store.listProjects(), folder)) throw new ForemanError("Foreman only opens Terminal in a task's working folder or a project's own folder.", 403);
      const app = settings.terminal_app ?? 'Terminal';
      const opener = spawn('/usr/bin/open', ['-a', app, folder], { detached: true, stdio: 'ignore' });
      const [code] = await once(opener, 'exit');
      if (code !== 0) throw new ForemanError(`Could not open ${app}. Choose a terminal app installed on this Mac in Settings.`, 500);
      return send(res, { path: folder });
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/conflicts$/)) && method === 'GET') {
      const task = await store.getTask(match[1]);
      if (task.state !== 'stuck') throw new ForemanError('This task is no longer waiting for a resolution.', 409);
      const { worktree, files } = await resolveTarget(await store.readSettings(), task);
      return send(res, { files: await conflictMarkers(worktree, files) });
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/run-base-again$/)) && method === 'POST') {
      const input = await body(req) as { gate?: string };
      const id = match[1];
      const check = (current: Task) => {
        const gate = current.gates?.find(g => g.key === input.gate && g.base_reused);
        if (!gate || !['ready', 'stuck'].includes(current.state) || current.landing || current.decision || !current.worker?.result || !current.worktree)
          throw new ForemanError('This check is no longer available to run again. Refresh the task to see its current status.', 409);
        return { gate, result: current.worker.result };
      };
      check(await store.getTask(id));
      await trying.stop(id);
      const task = await store.updateTask(id, current => {
        const { gate, result } = check(current);
        gate.status = 'pending';
        gate.run_base_again = true;
        return { ...current, state: 'queued', needs_you: false, needs_you_reason: '',
          worker: { epoch: randomUUID(), spent_ms: 0, tokens: 0, result } };
      });
      await store.appendEvent(task.id, { t: new Date().toISOString(), type: 'base-check-requested', text: 'Queued checks with a fresh base comparison requested.', data: { to: 'queued', gate: input.gate } });
      return send(res, { task });
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/mark-resolved$/)) && method === 'POST') {
      const result = await store.transition(match[1], 'retry', undefined, { state: 'stuck', beforeSave: async task => {
        const { worktree, files } = await resolveTarget(await store.readSettings(), task);
        const remaining = (await conflictMarkers(worktree, files)).filter(entry => entry.markers);
        if (remaining.length) throw new ForemanError('Some files still have conflict markers: ' + remaining.map(entry => entry.file).join(', '), 409);
        try { await git(worktree, ['--literal-pathspecs', 'add', '--', ...files], AbortSignal.timeout(20000)); }
        catch { throw new ForemanError('Git could not stage the conflicted files. Open the working folder and check git status before trying again.', 409); }
      } });
      if (!result.ok) throw new ForemanError(result.error.message, 409, result.error.code);
      return send(res, { task: result.task });
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/watched$/)) && method === 'POST') {
      const task = await store.getTask(match[1]);
      if (!['planning', 'running', 'checking', 'landing'].includes(task.state)) throw new ForemanError('Open a running task to watch its commands.', 409);
      await store.appendEvent(task.id, { t: new Date().toISOString(), type: 'watched', text: 'You opened a live view of the agent in Terminal.', data: {} });
      return send(res, { ok: true });
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/watch$/)) && ['GET', 'POST'].includes(method)) {
      const task = await store.getTask(match[1]);
      if (!['planning', 'running', 'checking', 'landing'].includes(task.state)) throw new ForemanError('Open a running task to watch its commands.', 409);
      const script = fileURLToPath(new URL('../../scripts/watch-agent.ts', import.meta.url));
      const command = [nodeExecutable(), script, 'http://127.0.0.1:' + req.socket.localPort, task.id].map(arg => "'" + arg.replaceAll("'", "'\\''") + "'").join(' ');
      if (method === 'POST') {
        const opener = spawn('/usr/bin/osascript', ['-e', 'on run argv', '-e', 'tell application "Terminal" to do script (item 1 of argv)', '-e', 'tell application "Terminal" to activate', '-e', 'end run', command], { detached: true, stdio: 'ignore' });
        const [code] = await once(opener, 'exit').catch(() => [1]);
        if (code !== 0) throw new ForemanError('Terminal could not open. Copy the command and paste it into Terminal.', 500);
      }
      return send(res, { command });
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/try(?:\/(stop|refresh|launch-check))?$/))) {
      if (method === 'GET' && !match[2] || method === 'POST') {
        const input = method === 'POST' ? await body(req) : undefined;
        if (input && changingLoginItem) throw new ForemanError('Foreman is restarting. Try again in a moment.', 409);
        return send(res, await taskTry(store, trying, match[1], match[2], input, url.searchParams.get('recheck') === '1'));
      }
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/build(?:\/(diagnose|repair|finish))?$/))) {
      if (!match[2] && method === 'GET') return send(res, await buildDetails(store, match[1]));
      if (match[2] === 'diagnose' && method === 'POST') return send(res, await diagnoseBuild(store, match[1]));
      if (match[2] === 'repair' && method === 'POST') return send(res, { task: await repairBuild(store, trying, match[1], await body(req)) });
      if (match[2] === 'finish' && method === 'POST') return send(res, { task: await finishAgentBuild(store, match[1]) });
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/title-suggestion$/)) && method === 'POST') {
      const task = await store.getTask(match[1]);
      const { title } = await intake(store, task.project, task.title + '\n' + task.request);
      return send(res, { title });
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)$/)) && method === 'PUT') {
      const id = match[1];
      const input = await body(req);
      if (input.do_first !== undefined) return send(res, await doFirst(store, id, input.do_first));
      return send(res, { task: await store.editTask(id, input, () => taskStepRunning(id)) });
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/backlog$/)) && method === 'PUT') {
      await store.orderBacklog(match[1], (await body(req)).order); return send(res, { ok: true });
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)$/)) && method === 'GET') {
      const summaryMode = url.searchParams.get('summary');
      if (summaryMode === '1' || summaryMode === 'related') {
        const task = await store.getTaskSummary(match[1], ({ id, title, state, backlog, kind, unlanded }) => ({
          id, title, state, backlog: Boolean(backlog), ...(summaryMode === 'related' ? { kind, unlanded } : {}),
        }));
        return send(res, { task });
      }
      const view = url.searchParams.get('view');
      if (view === 'review') {
        const id = await store.getTaskSummary(match[1], task => task.id);
        const [events, runs] = await stages.records(id);
        return send(res, { review_rounds: reviewView(events, runs) });
      }
      const { task, launch_check, launch_waiting } = await launchCheckView(store, await store.getTask(match[1]));
      const can_move_to_feature = !featureMoveProblem(task, taskStepRunning(task.id));
      const gate = task.decision?.gate ?? task.gates?.find(g => g.status === 'failed')?.key ?? '';
      const history = view === null || view === 'history' || task.kind === 'research' || task.kind === 'batch';
      const checks = view === null || view === 'checks';
      const active = ['stuck', 'decision'].includes(task.state) && Boolean(gate);
      const [{ events, runs, staged, landing_position }, reviews, features, picture_update] = await Promise.all([
        stages.detail(task),
        history || checks || ['decision', 'done'].includes(task.state) ? store.readReviews(task.id) : [],
        task.feature || can_move_to_feature ? featuresFor(store, task.project) : [],
        ['stuck', 'decision'].includes(task.state) ? store.getProject(task.project).then(pictureUpdateCommand) : undefined,
      ]);
      const projectTasks = can_move_to_feature && features.some(feature => feature.state === 'open') ? await store.listTasks(task.project) : [];
      const task_features = features.map(({ name, branch, state }) => ({
        name, branch, open: can_move_to_feature && state === 'open' && !featureFinish(projectTasks, branch),
      }));
      const showReviewRounds = view === 'overview' || view === 'history';
      const rounds = checks || active || showReviewRounds ? reviewView(events, runs) : {};
      const latest = rounds[gate]?.at(-1);
      const review_rounds = checks ? rounds : {
        ...(showReviewRounds ? { review: rounds.review } : {}),
        ...(active && rounds[gate] ? { [gate]: rounds[gate] } : {}),
      };
      const review_notes = Object.fromEntries(['review', 'security'].map(key =>
        [key, events.findLast(e => e.type === 'gate-finished' && e.data.gate === key && Array.isArray(e.data.notes))?.data.notes ?? []]));
      const test_review_notes = ['review', 'security'].flatMap(key => rounds[key]?.at(-1)?.notes ?? [])
        .filter(note => note.text.startsWith('About a test file:')).map(note => note.text);
      const visibleReviews = history || checks ? reviews : reviews.filter(r => r.gate === 'report');
      const review_note = latest ? 'Fix these:\n' + formatFindings(latest.findings) + '\n\nLeave these for a follow-up:\n' + formatFindings(latest.notes) : '';
      const recommendation = ['stuck', 'decision'].includes(task.state) ? await recentStopRecommendation(store, task, events) : undefined;
      const planStarted = task.state === 'plan-ready' ? events.findLast(event => event.type === 'plan-started') : undefined;
      const planRun = task.state === 'plan-ready' ? runs.findLast(run => (!planStarted || run.started >= planStarted.t) && run.exit === 0 && (run.step === 'plan' || run.step === 'chat' && run.chat_step === 'plan')) : undefined;
      const planCheck = task.state === 'plan-ready' ? events.findLast(event => event.type === 'plan-critic' && (!planStarted || event.t >= planStarted.t)) : undefined;
      const planProject = task.state === 'plan-ready' ? await store.getProject(task.project) : undefined;
      const hot = planProject ? hotFiles(task, await store.listTaskSummaries(task.project, ({ id, project, state, files, change_report }) => ({ id, project, state, files, change_report }))) : {};
      const plan_approval = planProject ? {
        hot_files: hot,
        wait_files: Object.keys(hot).filter(file => sharedFileCanHold(planProject, file)),
        author: planRun && [planRun.agent, planRun.model].filter(Boolean).join(', '),
        follow_ups: (await store.listTaskSummaries(task.project, child => child.links?.includes(task.id) && child.state !== 'cancelled'
          ? { id: child.id, title: child.title, request: child.request } : null)).filter(child => child !== null),
        check: planCheck && (planCheck.text.includes('Using the original plan.') ? 'The plan check could not finish. Review the plan before approving.' : planCheck.data.unresolved ? `${planCheck.data.unresolved} plan check finding(s) still open. See the saved plan for details.` : 'The plan check found no remaining issues.'),
      } : undefined;
      const feature_review = task.feature_work?.action === 'finish'
        ? await featureReview(store, await store.getProject(task.project), task.feature_work.branch, task) : undefined;
      let base_behind;
      if (task.state === 'ready' && task.base && !task.kind && !task.feature && !task.feature_work) {
        const project = await store.getProject(task.project);
        const date = await git(project.repo, ['show', '-s', '--format=%cI', '--end-of-options', task.base, '--'], AbortSignal.timeout(5000)).catch(() => '');
        if (Number.isFinite(Date.parse(date))) {
          const at = new Date(date).toISOString();
          const landings = (await store.listTaskSummaries(task.project, row => row.state === 'done' && Boolean(row.landed_commit) &&
            row.landed_commit !== task.base && !row.feature && row.feature_work?.action !== 'sync' && row.updated > at)).filter(Boolean).length;
          if (landings) {
            const name = project.base || (await resolveBase(project.repo, AbortSignal.timeout(5000)).catch(() => undefined))?.name;
            if (name) base_behind = { name, at, landings };
          }
        }
      }
      const research_title = task.from_research ? await store.getTaskSummary(task.from_research, t => t.title).catch(error => { if (error.status !== 404) throw error; }) : undefined;
      return send(res, { task: { ...task, ...staged }, waits: await taskWaits(store, task), landing_position, feature_review, base_behind, recommendation, plan_approval, can_move_to_feature, task_features, review_rounds, review_note, review_notes, test_review_notes, category_info: taskCategory(task), categories: TASK_CATEGORIES, ...taskActivity(events, history), runs: history ? runs : [], reviews: visibleReviews,
        launch_check, launch_waiting, picture_update, research_title });
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/reviews\/([^/]+)\/findings\/([^/]+)\/wrong$/)) && method === 'POST') {
      const [, id, rid, fid] = match;
      const task = await store.getTask(id);
      const review = await store.updateReview(id, rid, record => {
        const finding = record.findings.find(item => item.id === fid);
        if (record.reused_from || !finding) throw new ForemanError('That original finding was not found.', 404, 'NOT_FOUND');
        if (finding.correction?.kind === 'accepted') throw new ForemanError('This finding was already accepted.', 409);
        finding.correction ??= { kind: 'wrong', at: new Date().toISOString(), by: 'owner' };
      });
      const finding = review.findings.find(item => item.id === fid)!;
      await appendLesson(store, task.project, { kind: 'review-overruled', task: id, key: fid, step: review.step, gate: review.gate, model: review.model, effort: review.effort, finding: finding.text });
      const updated = await store.updateTask(id, async current => {
        recordReviewOutcomes(current, review, item => item.id === fid ? 'waived' : undefined);
        const latest = (await store.readReviews(id)).findLast(record => record.gate === review.gate);
        const gate = current.gates?.find(item => item.key === review.gate);
        if (gate?.status === 'failed' && (latest?.id === rid || latest?.reused_from === rid) &&
            (!gate.commit || gate.commit === latest.commit) && (!gate.content_hash || gate.content_hash === latest.content_hash) && (!gate.context_hash || gate.context_hash === latest.context_hash)) {
          gate.status = 'pending';
          gate.detail = 'An owner marked a finding wrong. Try again to rerun this check.';
        }
        return current;
      });
      return send(res, { task: updated, review });
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/actions\/([^/]+)$/)) && method === 'POST') {
      if (!(ownerActions as readonly string[]).includes(match[2])) throw new ForemanError('Choose one of the actions offered for this task.');
      const input = await body(req);
      const guard = match[2] === 'use-resolution' ? { review: String(input.review ?? '') } : undefined;
      const result = await store.transition(match[1], match[2] as Action, match[2] === 'answer' ? undefined : input.note, guard, { build: input.build, land_first: input.land_first, feature_message: input.feature_message, feature_recheck: input.feature_recheck === true, answers: input.answers, ...(match[2] === 'choose' ? { waive: input.waive, block_only: input.block_only } : {}) });
      if (!result.ok) throw new ForemanError(result.error.message, 409, result.error.code);
      return send(res, { task: result.task });
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/merge-diff$/)) && method === 'GET') return send(res, await mergeReviewDiff(store, await store.getTask(match[1])));
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/diff$/)) && method === 'GET') return send(res, await taskDiff(store, await store.getTask(match[1]), { full: url.searchParams.get('full') === '1', since: url.searchParams.get('since') || undefined }));
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/console$/)) && method === 'GET') {
      const receipt = (await store.readRuns(match[1])).at(-1);
      if (!receipt) return send(res, { run: null, step: null, total: 0, lines: [] });
      const { transcript } = await store.readRunFiles(match[1], receipt.run);
      const lines: string[] = [];
      for (const line of transcript.split('\n')) {
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (event?.type === 'item.started' && ['command_execution', 'commandExecution'].includes(event.item?.type) && typeof event.item.command === 'string') lines.push('$ ' + event.item.command);
        if (!Array.isArray(event?.message?.content)) continue;
        for (const block of event.message.content) {
          if (block?.type !== 'tool_use') continue;
          const input = block.input;
          if (block.name === 'Bash' && typeof input?.command === 'string') lines.push('$ ' + input.command);
          if (['Read', 'Edit', 'Write', 'Grep', 'Glob'].includes(block.name)) {
            const target = input?.file_path ?? input?.pattern ?? input?.path;
            if (typeof target === 'string') lines.push(block.name + ' ' + target);
          }
        }
      }
      const output = lines.flatMap(line => line.split('\n'));
      return send(res, { run: receipt.run, step: receipt.step, total: output.length, lines: output.slice(-300) });
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/log$/)) && method === 'GET') return send(res, { text: await store.readRunLog(match[1], url.searchParams.get('file') ?? '') });
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/snapshot$/)) && method === 'GET') {
      const bytes = await store.readRunImage(match[1], url.searchParams.get('file') ?? '');
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': bytes.length, 'Cache-Control': 'no-cache' });
      return res.end(bytes);
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/attachments$/)) && method === 'POST') return send(res, { task: await store.writeAttachment(match[1], await body(req) as import('../core/types.ts').AttachmentInput) }, 201);
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/attachments\/([^/]+)$/)) && method === 'GET') {
      const bytes = await store.readAttachment(match[1], match[2]);
      res.writeHead(200, { 'Content-Type': contentType(match[2]), 'Content-Length': bytes.length, 'Cache-Control': 'no-cache',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(match[2])}` });
      return res.end(bytes);
    }
    const sourceRoute = path.match(/^\/api\/projects\/([^/]+)\/sources(?:\/([^/]+)(?:\/(original|refresh|summarise))?)?$/);
    if (sourceRoute) {
      const [, id, slug, action] = sourceRoute, project = await store.getProject(id);
      if (!slug && method === 'POST') return send(res, await addSources(store, project, await body(req)), 201);
      if (slug && action === 'original' && method === 'GET') {
        const original = (await sourceAction(store, project, slug, action, {}))!;
        res.writeHead(200, { 'Content-Type': contentType(original.name), 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(original.name)}`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        return res.end(original.bytes);
      }
      if (slug && (!action && ['DELETE', 'PATCH'].includes(method) || method === 'POST' && ['refresh', 'summarise'].includes(action))) {
        await sourceAction(store, project, slug, action || (method === 'PATCH' ? 'update' : 'delete'), await body(req));
        return send(res, { ok: true });
      }
    }
    if ((match = path.match(/^\/api\/notes\/([^/]+)$/)) && method === 'GET') {
      const id = match[1];
      const [notes, { opened, pending }, { pins }] = await Promise.all([
        store.listNotes(id), noteUsage(store, id, false), noteSettings(store, id),
      ]);
      const now = Date.now();
      return send(res, { history_pending: pending, notes: await Promise.all(notes.map(async n => {
        const usage = opened.get(n.file), pin = pins[n.file], last = usage?.last ?? null;
        const end = retirementDate(n, last, pin);
        const retired = Boolean(pin && 'folded' in pin) || !pending && retiredNote(n, last, pin, now);
        const kind = taskNote(n.file) ? 'Task facts' : n.file.startsWith('research/') ? 'Research'
          : n.file.startsWith('sources/') ? 'Source' : 'Topic';
        const note = { ...n, kind, updated_by: await store.noteUpdater(id, n),
          runs: usage?.count ?? 0, tasks: [...(usage?.tasks ?? [])], retired,
          retiring_on: !pending && !retired && end <= now + 7 * 86400000 ? new Date(end).toISOString() : null };
        if (kind !== 'Source') return note;
        const { header, text } = sourceView(n.content);
        return { ...note, content: text, source: sourceStatus(store.root, id, n.file.slice(8, -3), header) };
      })) });
    }
    if ((match = path.match(/^\/api\/notes\/([^/]+)\/((?:(?:research|sources)\/)?[^/]+)$/))) {
      if (method === 'GET') return send(res, await store.readNote(match[1], match[2]));
      if (method === 'PUT') {
        if (match[2].startsWith('sources/')) {
          await sourceAction(store, await store.getProject(match[1]), match[2].slice(8, -3), 'update', await body(req));
          return send(res, await store.readNote(match[1], match[2]));
        }
        const input = await body(req); return send(res, await store.writeNote(match[1], match[2], input.content, undefined, 'You'));
      }
    }
    if (path === '/api/usage' && method === 'GET') {
      const filters = { project: url.searchParams.get('project') || undefined, from: url.searchParams.get('from') || undefined, to: url.searchParams.get('to') || undefined };
      const { from, to } = usagePeriod(filters);
      const [allUsage, tasks] = await Promise.all([store.readUsage({ project: filters.project }), store.listTasks(filters.project).catch(error => {
        if (filters.project && error instanceof ForemanError && error.status === 404) return [];
        throw error;
      })]);
      const usage = allUsage.filter(run => Date.parse(run.started) >= from && Date.parse(run.started) <= to);
      const summary = summarizeUsage(usage, url.searchParams.get('tz') ?? undefined);
      const context_usage = await contextUsage(store, tasks, allUsage, from, to, filters.project);
      const fallbackRuns = usage.flatMap(({ task, step, agent, model, fallback }) => fallback ? [{ task, step, agent, model, fallback }] : []);
      const metrics = usageReadings(usage, allUsage, from, new Set(tasks.map(task => task.id)));
      const taskIds = new Set([...metrics.runs.above15.map(row => row.task), ...summary.biggest.map(group => group.k), ...fallbackRuns.map(run => run.task)]);
      const titles = Object.fromEntries(tasks.filter(task => taskIds.has(task.id)).map(task => [task.id, task.title]));
      const builds = { runs: 0, failed: 0, ms: 0 };
      for (const task of tasks) for (const run of task.build_runs ?? []) {
        const at = Date.parse(run.at);
        if (at < from || at > to) continue;
        builds.runs++;
        builds.failed += Number(!run.ok);
        builds.ms += run.ms;
      }
      for (const id of taskIds) if (id.startsWith('map:')) titles[id] = 'Project map (mapping)';
      for (const id of taskIds) if (id.startsWith('source:')) titles[id] = 'Source summary';
      const readings = await store.readAllowance(), limits = ceilings(await store.readSettings());
      const allowance = Object.fromEntries((['codex', 'claude'] as const).map(agent => [agent, { ...readings[agent], percent: currentReading(readings[agent])?.percent, ceiling: limits[agent] }]));
      return send(res, { allowance, titles, builds, fallbackRuns, context_usage, metrics, ...summary });
    }
    const known = Boolean(sourceRoute) || /^\/api\/(?:projects\/[^/]+\/chat\/attachments\/[^/]+|(?:tasks|projects)\/[^/]+\/chat\/suggestions\/[^/]+\/\d+|tasks\/[^/]+\/amend)$/.test(path) || /^\/api\/(?:overview|projects(?:\/[^/]+(?:\/tasks)?)?|tasks\/[^/]+(?:\/actions\/[^/]+|\/diff|\/merge-diff|\/console|\/snapshot|\/watch|\/watched|\/attachments\/[^/]+)?|notes\/[^/]+(?:\/[^/]+)?|usage|stream)$/.test(path);
    throw new ForemanError(known ? 'That request method is not supported here.' : 'That API endpoint could not be found.', known ? 405 : 404);
  }
  const server = httpServer((req, res) => {
    const mutation = !['GET', 'HEAD'].includes(req.method ?? 'GET') && !req.url?.startsWith('/api/cli-updates/') && !req.url?.startsWith('/api/self-update/');
    if (mutation) activeRequests++;
    void route(req, res).finally(() => { if (mutation) activeRequests--; }).catch(error => {
      if (res.headersSent) { res.destroy(); return; }
      if (error instanceof Environment) error = new ForemanError(error.message, 409);
      const expected = error instanceof ForemanError;
      send(res, { error: expected ? error.message : 'Foreman could not complete that request.', fix: expected ? error.fix : undefined }, expected ? error.status : 500);
    });
  });
  const machineIncidents = machineIncidentMonitor(store);
  server.on('listening', machineIncidents.start);
  server.on('close', machineIncidents.stop);
  const proxy = new ProxyListener(store, server, options);
  server.on('listening', () => { void proxy.refresh(); });
  if (modelResearchEnabled) {
    const checkModels = () => {
      if (!cliMaintenance && !cliReserved) void Promise.all([models.get(), recommendations.wake()])
        .catch(error => store.changes.emit('warning', String(error)));
    };
    const modelTimer = setInterval(checkModels, 60_000).unref();
    server.on('listening', checkModels);
    server.on('close', () => clearInterval(modelTimer));
  }
  server.on('close', () => { void download.stop(); nodeHealthCheck.stop(); proxy.close(); });
  if (!process.env.NODE_TEST_CONTEXT) server.on('listening', () => nodeHealthCheck.start());
  server.on('listening', () => { store.changes.on('scheduler-notice', onSchedulerNotice); if (selfUpdate.enabled) checkAdmission.set(store.root, holdsChecks); if (cliUpdates.options.enabled) cliAdmission.check = admit; stages.start(); health.start(); if (!process.env.NODE_TEST_CONTEXT) cacheHealth.start(); cliUpdates.start(); morning.start(); if (options.workerEnabled === true) { cleanup.start(); operator.start(); } });
  server.on('close', () => { store.changes.off('scheduler-notice', onSchedulerNotice); if (checkAdmission.get(store.root) === holdsChecks && !holdsChecks()) checkAdmission.delete(store.root); stages.stop(); health.stop(); cacheHealth.stop(); cliUpdates.stop(); if (cliAdmission.check === admit) delete cliAdmission.check; store.changes.off('change', onStoreChange); selfUpdate.stop(); cleanup.stop(); operator.stop(); morning.stop(); stream.close(); void trying.close(); void releases.close(); });
  return server;
}
