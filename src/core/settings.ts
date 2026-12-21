import { readFile, mkdir, writeFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createHash, randomBytes, randomUUID, randomInt } from 'node:crypto';
import type { ForemanStore } from './store.ts';
import type { Settings } from './types.ts';
import { withLock, missing, textFile, atomicWrite } from './files.ts';
import { ForemanError, defaultCoresShareWhileActive, mapStaleDefaults } from './types.ts';
import { ceilings } from '../worker/allowance.ts';
import { defaultCeiling, escalationLadder, modelRule, retryModels } from '../worker/config.ts';
import { modelCatalog } from './models.ts';
import { object, terminalApps, testFileConcurrency, mergeCategoryRules, mergeModelRules, httpsOrigin, proxyAddress, validCoresShare } from './validation.ts';
export interface JiraConnection { site: string; email: string; token: string }
export interface TelegramBot { token: string; bot_username?: string; offset?: number }
export interface TelegramConnection {
  bot: string; owner_id?: number; chat_id?: number; chat_title?: string; is_forum?: boolean; thread?: number; pairing_code?: string;
}
export interface AndroidUploadKey {
  path: string; alias: string; store_password: string; key_password: string;
}
export interface AndroidPlayKey { email: string; private_key: string }
export interface AndroidReleaseConnection { upload?: AndroidUploadKey; play?: AndroidPlayKey }
export interface Secrets {
  bots?: Record<string, TelegramBot>;
  projects?: Record<string, { jira?: JiraConnection; telegram?: TelegramConnection; android_release?: AndroidReleaseConnection }>;
  proxy_secret?: string;
}
export const secretTemporaryPath = (path: string) => join(dirname(path), '.' + randomUUID() + '.tmp');
export async function readSecrets(store: ForemanStore): Promise<Secrets> {
  try { return JSON.parse(await readFile(await store.path('secrets.json'), 'utf8')); }
  catch (error) { if (missing(error)) return {}; throw new ForemanError('Could not read connection settings.', 500); }
}
export async function updateSecrets(store: ForemanStore, update: (secrets: Secrets) => void) {
  const path = await store.path('secrets.json');
  return withLock(path, async () => {
    const secrets = await readSecrets(store); update(secrets);
    const ignorePath = await store.path('.gitignore');
    const ignored = await textFile(ignorePath, '');
    const additions = ['secrets.json', '.*.tmp'].filter(pattern => !ignored.split('\n').includes(pattern));
    if (additions.length) await atomicWrite(ignorePath, ignored + (ignored.endsWith('\n') || !ignored ? '' : '\n') + additions.join('\n') + '\n');
    await mkdir(dirname(path), { recursive: true }); const temp = secretTemporaryPath(path);
    try { await writeFile(temp, JSON.stringify(secrets, null, 2) + '\n', { mode: 0o600, flag: 'wx' }); await rename(temp, path); }
    finally { await rm(temp, { force: true }); }
    return secrets;
  });
}
export async function readProxySecret(store: ForemanStore): Promise<string | undefined> {
  const secret = (await readSecrets(store))?.proxy_secret;
  if (typeof secret === 'string' && /^[A-Za-z0-9_-]{43}$/.test(secret)) return secret;
}
export async function createProxySecret(store: ForemanStore): Promise<string> {
  const secret = randomBytes(32).toString('base64url');
  await updateSecrets(store, saved => { saved.proxy_secret = secret; });
  return secret;
}
/** Called by store initialization, before integrations or API handlers can read secrets. */
export async function migrateSecrets(store: ForemanStore) {
  type Legacy = Secrets & { jira?: JiraConnection; telegram?: TelegramBot & Omit<TelegramConnection, 'bot'> & { topics?: Record<string, number> } };
  const old = await readSecrets(store) as Legacy;
  if (!old.jira && !old.telegram) return;
  const projects = await store.listProjects();
  await updateSecrets(store, saved => {
    const secrets = saved as Legacy;
    secrets.projects ??= {};
    if (secrets.jira) {
      for (const project of projects) (secrets.projects[project.id] ??= {}).jira ??= { ...secrets.jira };
      delete secrets.jira;
    }
    if (secrets.telegram) {
      const old = secrets.telegram, bot = randomUUID();
      secrets.bots ??= {};
      if (projects.length) secrets.bots[bot] = { token: old.token, bot_username: old.bot_username, offset: old.offset };
      const codes = new Set(Object.values(secrets.projects).map(p => p.telegram?.pairing_code));
      for (const project of projects) {
        let pairing_code: string | undefined;
        if (!old.owner_id || !old.chat_id) {
          do { pairing_code = String(randomInt(100000, 1000000)); } while (codes.has(pairing_code));
          codes.add(pairing_code);
        }
        (secrets.projects[project.id] ??= {}).telegram ??= {
          bot, owner_id: old.owner_id, chat_id: old.chat_id, chat_title: old.chat_title, is_forum: old.is_forum,
          thread: old.topics?.[project.id], ...(pairing_code ? { pairing_code } : {}),
        };
      }
      delete secrets.telegram;
    }
  });
}
export async function providerNoticeDestinations(store: ForemanStore) {
  const secrets = await readSecrets(store), destinations = new Map<string, string>();
  for (const project of (await store.readSettings()).projects) {
    const connection = secrets.projects?.[project]?.telegram;
    if (!connection?.owner_id || !connection.chat_id || !secrets.bots?.[connection.bot]) continue;
    const destination = createHash('sha256').update(JSON.stringify([connection.bot, connection.chat_id])).digest('hex');
    if (!destinations.has(destination)) destinations.set(destination, project);
  }
  return destinations;
}

export async function projectConnections(store: ForemanStore, projectId: string) {
  await store.getProject(projectId);
  const secrets = await readSecrets(store), connections = secrets.projects?.[projectId];
  const jira = connections?.jira, telegram = connections?.telegram, bot = telegram && secrets.bots?.[telegram.bot];
  const paired = Boolean(telegram?.owner_id && telegram.chat_id);
  const shared = telegram ? Object.entries(secrets.projects ?? {}).filter(([id, p]) => id !== projectId && p.telegram?.bot === telegram.bot).map(([id]) => id) : [];
  return {
    jira: { configured: Boolean(jira), ...(jira ? { site: jira.site, email: jira.email } : {}) },
    telegram: { configured: Boolean(bot), paired, ...(bot?.bot_username ? { bot_username: bot.bot_username } : {}),
      ...(telegram?.chat_title ? { chat_title: telegram.chat_title } : {}),
      ...(!paired && telegram?.pairing_code ? { pairing_code: telegram.pairing_code } : {}), ...(shared.length ? { shares_bot_with: shared } : {}) },
  };
}
export function boardOrigin(settings: Settings): string {
  return httpsOrigin(settings.board_address) || `http://127.0.0.1:${process.env.FOREMAN_PORT || '4317'}`;
}
export function deepReviewBudget(settings: Settings) {
  return settings.deep_review_budget ?? { minutes: 240, tokens: 10_000_000 };
}
export async function publicSettings(store: ForemanStore) {
  const settings = await store.readSettings();
  const catalog = await modelCatalog(store, false, true);
  return { providers: settings.providers ?? {}, retry_models: { codex: retryModels(catalog, 'codex'), claude: retryModels(catalog, 'claude') }, escalation: settings.escalation ?? {}, default_escalation_ceiling: defaultCeiling(catalog),
    coding_ladder: escalationLadder(settings, {} as any, 'medium', catalog),
    deep_review_budget: deepReviewBudget(settings),
    terminal_app: settings.terminal_app ?? 'Terminal', terminal_apps: terminalApps,
    board_address: settings.board_address ?? '', other_address: settings.other_address ?? '', tailscale_login: settings.tailscale_login ?? '',
    proxy_address: settings.proxy_address ?? '', allowed_sign_in: settings.allowed_sign_in ?? '',
    proxy_secret_set: Boolean(await readProxySecret(store).catch(() => undefined)),
    map_stale_commits: settings.map_stale_commits ?? mapStaleDefaults.map_stale_commits, map_stale_days: settings.map_stale_days ?? mapStaleDefaults.map_stale_days,
    cores_share_while_active: settings.cores_share_while_active ?? defaultCoresShareWhileActive,
    ceilings: ceilings(settings), self_update_auto: settings.self_update_auto ?? true, landing_batch_size: settings.landing_batch_size ?? 4, test_files_at_once: settings.test_files_at_once, morning_summary: settings.morning_summary ?? '08:00',
    model_rules_by_category: settings.model_rules_by_category ?? {},
    model_rules_small: settings.model_rules_small ?? {},
    model_rules: Object.fromEntries(['plan', 'execute', 'review'].map(step => [step, modelRule(settings, {} as any, step === 'execute' ? 'code' : step as any)])) };
}
export async function updatePublicSettings(store: ForemanStore, input: any) {
  if (!object(input)) throw new ForemanError('Send settings as an object.');
  return withLock(store.root + '/public-settings', async () => {
    const settings = await store.readSettings();
    if (input.deep_review_budget !== undefined) {
      const budget = input.deep_review_budget;
      if (!object(budget) || !Number.isSafeInteger(budget.minutes) || budget.minutes < 1 || !Number.isSafeInteger(budget.tokens) || budget.tokens < 1) {
        throw new ForemanError('Enter a whole number of minutes and tokens above zero for Deep review.');
      }
      settings.deep_review_budget = { minutes: budget.minutes, tokens: budget.tokens };
    }
    if (input.providers !== undefined) {
      if (!object(input.providers)) throw new ForemanError('Choose which AI providers you have.');
      settings.providers = { ...settings.providers, ...input.providers };
    }
    if (input.terminal_app !== undefined) {
      if (!terminalApps.includes(input.terminal_app)) throw new ForemanError('Choose a terminal app from the list.');
      settings.terminal_app = input.terminal_app;
    }
    for (const key of ['board_address', 'other_address'] as const) {
      if (input[key] === undefined) continue;
      const origin = httpsOrigin(typeof input[key] === 'string' ? input[key].trim() : input[key]);
      if (origin === undefined) throw new ForemanError('Enter an HTTPS address with just a host and optional port, or leave it blank.');
      settings[key] = origin;
    }
    if (input.tailscale_login !== undefined) {
      if (typeof input.tailscale_login !== 'string') throw new ForemanError('Enter your Tailscale login as text, or leave it blank.');
      settings.tailscale_login = input.tailscale_login.trim();
    }
    if (input.proxy_address !== undefined) {
      const address = typeof input.proxy_address === 'string' ? input.proxy_address.trim() : input.proxy_address;
      if (!proxyAddress(address)) throw new ForemanError('Enter the proxy’s LAN IPv4 address, or leave it blank.');
      settings.proxy_address = address;
    }
    if (input.allowed_sign_in !== undefined) {
      if (typeof input.allowed_sign_in !== 'string') throw new ForemanError('Enter your Google sign-in email as text, or leave it blank.');
      settings.allowed_sign_in = input.allowed_sign_in.trim();
    }
    if (input.self_update_auto !== undefined) {
      if (typeof input.self_update_auto !== 'boolean') throw new ForemanError('Choose whether Foreman updates automatically.');
      settings.self_update_auto = input.self_update_auto;
    }
    if (input.project_order !== undefined) {
      if (!Array.isArray(input.project_order) || input.project_order.some((id: unknown) => typeof id !== 'string') || input.project_order.length > 500) throw new ForemanError('Send the project order as a list of project ids.');
      settings.project_order = [...new Set(input.project_order as string[])];
    }
    if (input.folders !== undefined) {
      const invalid = () => new ForemanError('Each folder needs its own name (up to 60 characters) and a list of projects.');
      if (!Array.isArray(input.folders) || input.folders.length > 100) throw invalid();
      const names = new Set<string>(), projects = new Set<string>();
      settings.folders = input.folders.map((folder: any) => {
        if (!object(folder) || typeof folder.name !== 'string' || !folder.name.trim() || folder.name.trim().length > 60 || !Array.isArray(folder.projects) || folder.projects.some((id: unknown) => typeof id !== 'string')) throw invalid();
        const name = folder.name.trim(), key = name.toLowerCase();
        if (names.has(key)) throw invalid();
        names.add(key);
        return { name, projects: folder.projects.filter((id: string) => { if (projects.has(id)) return false; projects.add(id); return true; }) };
      });
    }
    for (const key of ['map_stale_commits', 'map_stale_days'] as const) {
      if (input[key] === undefined) continue;
      if (!Number.isSafeInteger(input[key]) || input[key] < 1) throw new ForemanError('Choose a positive whole number for the map draft limit.');
      settings[key] = input[key];
    }
    if (input.morning_summary !== undefined) {
      if (typeof input.morning_summary !== 'string' || input.morning_summary !== '' && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(input.morning_summary)) throw new ForemanError('Choose a local time such as 08:00, or leave it empty to turn the morning summary off.');
      settings.morning_summary = input.morning_summary;
    }
    if (input.ceilings !== undefined) {
      if (!object(input.ceilings)) throw new ForemanError('Enter an allowance limit for each agent.');
      for (const agent of ['codex', 'claude'] as const) {
        const value = input.ceilings[agent];
        if (value === undefined) continue;
        if (value !== null && (!Number.isInteger(value) || value < 1 || value > 100)) throw new ForemanError('Enter a whole percentage from 1 to 100, or leave it blank.');
        settings.ceilings = { ...settings.ceilings, [agent]: value };
      }
    }
    if (input.landing_batch_size !== undefined) {
      if (!Number.isInteger(input.landing_batch_size) || input.landing_batch_size < 1 || input.landing_batch_size > 10) throw new ForemanError('Choose between 1 and 10 tasks per landing batch.');
      settings.landing_batch_size = input.landing_batch_size;
    }
    if (input.cores_share_while_active !== undefined) {
      const share = input.cores_share_while_active;
      if (!validCoresShare(share)) throw new ForemanError('Enter a CPU share between 0.3 and 0.9.');
      settings.cores_share_while_active = share;
    }
    if (input.test_files_at_once !== undefined) {
      if (input.test_files_at_once !== null && !testFileConcurrency(input.test_files_at_once)) throw new ForemanError('Choose Automatic or between 1 and 16 test files at once.');
      settings.test_files_at_once = input.test_files_at_once ?? undefined;
    }
    if (input.escalation !== undefined) {
      const value = input.escalation;
      if (!object(value) || typeof value.off !== 'boolean' || !object(value.ceiling)) throw new ForemanError('Choose whether to raise settings and a model limit for each agent.');
      const reported = await modelCatalog(store, false, true);
      for (const agent of ['claude', 'codex'] as const) {
        if (value.ceiling[agent] !== '' && !retryModels(reported, agent).includes(value.ceiling[agent])) throw new ForemanError(`Choose a model reported by ${agent}, or choose the default limit.`);
      }
      settings.escalation = { off: value.off, ceiling: { claude: value.ceiling.claude, codex: value.ceiling.codex } };
    }
    if (input.model_rules_by_category !== undefined) settings.model_rules_by_category = mergeCategoryRules(settings.model_rules_by_category, input.model_rules_by_category, await modelCatalog(store, false, true));
    const catalog = await modelCatalog(store);
    for (const key of ['model_rules', 'model_rules_small'] as const) if (input[key] !== undefined) {
      if (key === 'model_rules' && object(input[key]) && Object.hasOwn(input[key], 'execute')) delete settings.coding_default_pending;
      settings[key] = mergeModelRules(key === 'model_rules' ? (await publicSettings(store)).model_rules : settings[key], input[key], catalog);
    }
    await store.writeSettings(settings); return publicSettings(store);
  });
}
