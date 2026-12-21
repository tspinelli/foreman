import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { atomicWrite, textFile, withLock } from '../core/files.ts';
import { defaultCodingModel, modelCatalog } from '../core/models.ts';
import { projectConnections } from '../core/settings.ts';
import { defaultSettings, type ForemanStore } from '../core/store.ts';
import type { ModelRule, Settings } from '../core/types.ts';
import { worktreeRoot } from '../worker/cleanup.ts';
import { quickChangeLimits } from '../worker/config.ts';
import { providerState } from '../worker/providers.ts';
import { findGitleaks } from '../worker/secret-scan.ts';
import { timeMachineAdvice, timeMachineStatus } from './disk-health.ts';
import { fixPreview } from './setup-fix.ts';
import type { LoginItem } from './login-item.ts';

const routingLabels = { plan: 'Planning', execute: 'Coding', review: 'Review', research: 'Research' };
const budgetLabels = { minutes: 'Minutes per task', tokens: 'Tokens per task' };
type Stage = keyof typeof defaultSettings.model_rules;
type Limit = keyof Settings['budget'];
const ruleText = (rule: ModelRule) => [rule.agent === 'claude' ? 'Claude' : 'Codex', rule.model || 'default model', rule.effort && rule.effort + ' effort'].filter(Boolean).join(' ');

function recommendations(settings: Settings, missingBudget: string[], codingModel: string) {
  const rules = settings.model_rules;
  const fields = [];
  for (const key of Object.keys(defaultSettings.model_rules) as Stage[]) {
    const step = key === 'execute' ? 'code' : key;
    const rule = Array.isArray(rules) ? rules.find(row => row.step === step) : rules[key];
    const recommended: ModelRule = key === 'execute'
      ? { ...defaultSettings.model_rules.execute, model: codingModel } : defaultSettings.model_rules[key];
    const matches = rule?.agent === recommended.agent && rule.model === recommended.model && rule.effort === recommended.effort;
    fields.push({ label: routingLabels[key], recommended: ruleText(recommended), current: rule && ruleText(rule),
      state: !rule ? 'missing' : matches ? 'matching' : 'different',
      apply() {
        if (Array.isArray(rules)) rules.push({ step, ...recommended });
        else rules[key] = { ...recommended };
      } });
  }
  for (const key of Object.keys(defaultSettings.budget) as Limit[]) {
    const recommended = defaultSettings.budget[key], current = settings.budget[key], missing = missingBudget.includes(key);
    fields.push({ label: budgetLabels[key], recommended: recommended.toLocaleString('en-US'), current: missing ? undefined : current.toLocaleString('en-US'),
      state: missing ? 'missing' : current === recommended ? 'matching' : 'different',
      apply() { settings.budget[key] = recommended; } });
  }
  return fields;
}

export async function applyRecommended(store: ForemanStore) {
  const applied: string[] = [], kept: string[] = [];
  const codingModel = defaultCodingModel((await modelCatalog(store, false, true)).codex);
  await store.writeSettings((settings, missing) => {
    for (const row of recommendations(settings, missing, codingModel)) {
      if (row.state === 'different') kept.push(`${row.label}: ${row.current} (recommended ${row.recommended})`);
      if (row.state === 'missing') {
        row.apply();
        applied.push(`${row.label}: ${row.recommended}`);
      }
    }
    if (applied.length) return settings;
  });
  return { applied, kept };
}

export async function setupStatus(store: ForemanStore, loginItem: LoginItem, finishOnly = false, refreshAgents = false, local = true) {
  const marker = await store.path('setup.json');
  const recorded = async () => Boolean(JSON.parse(await textFile(marker, '{}')).finished_at);
  const saved = await recorded();
  if (finishOnly && saved) return { finished: true };
  const tasks = await store.listTaskSummaries(undefined, task => ({ worker: { pause: task.worker?.pause } }));
  if (finishOnly && tasks.length) return { finished: true };

  const projects = await store.listProjects();
  if (finishOnly && !projects.length) return { finished: false };
  const missing: string[] = [], settings = await store.readSettings(missing), folder = worktreeRoot(settings);
  const codingModel = defaultCodingModel((await modelCatalog(store, false, true)).codex);
  const [providers, git] = await Promise.all([
    providerState(store, settings, refreshAgents, tasks),
    promisify(execFile)('git', ['--version'], { timeout: 5000 }).then(() => true, () => false),
  ]);
  const mac = { node: process.versions.node, nodeReady: Number.parseInt(process.versions.node) >= 26, git };
  const ready = Boolean(mac.nodeReady && git && projects.length && Object.values(providers).some(provider => provider.usable));
  if (ready && !saved) await withLock(marker, async () => {
    if (!await recorded()) await atomicWrite(marker, JSON.stringify({ finished_at: new Date().toISOString() }) + '\n');
  });
  const finished = saved || ready || tasks.length > 0;
  if (finishOnly) return { finished };

  const [backup, login, scanner, connections] = await Promise.all([
    timeMachineStatus(folder), loginItem.inspect().then(result => result.login_item).catch(() => null), findGitleaks(process.env),
    Promise.all(projects.map(async project => {
      const { jira, telegram } = await projectConnections(store, project.id);
      return { project: project.id, jira: jira.configured, telegram: telegram.paired };
    })),
  ]);
  return {
    mac: { ...mac, fix: local ? { node: mac.nodeReady ? null : fixPreview('node'), git: git ? null : fixPreview('git') } : undefined },
    providers, ready, finished, projects: projects.length, tasks: tasks.length, firstProject: projects[0]?.id,
    copies: { folder, backup: backup ?? 'unknown', advice: timeMachineAdvice(folder) }, login,
    extras: { jira: connections.find(row => row.jira)?.project, telegram: connections.find(row => row.telegram)?.project, gitleaks: Boolean(scanner) },
    recommended: {
      fields: recommendations(settings, missing, codingModel).map(({ apply, ...field }) => field), quickChangeLimits,
      customLimits: projects.filter(p => p.fast_lane?.lines != null || p.fast_lane?.files != null).map(p => p.name),
      quickChangesOff: projects.filter(p => p.fast_lane?.off).map(p => p.name),
    },
  };
}
