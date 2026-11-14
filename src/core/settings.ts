import { readFile, mkdir, writeFile, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ForemanStore } from './store.ts';
import { withLock, missing, textFile, atomicWrite } from './files.ts';
import { ForemanError } from './types.ts';
import { modelRule } from '../worker/config.ts';
import { object } from './validation.ts';
export interface Secrets {
  jira?: { site: string; email: string; token: string };
  telegram?: { token: string; owner_id?: number; chat_id?: number; bot_username?: string; chat_title?: string; is_forum?: boolean; topics: Record<string, number>; pairing_code?: string; offset?: number };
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
export async function publicSettings(store: ForemanStore) {
  const settings = await store.readSettings(), secrets = await readSecrets(store);
  const jira = secrets.jira, telegram = secrets.telegram;
  return { concurrency: settings.concurrency ?? settings.limits.max_parallel,
    model_rules: Object.fromEntries(['plan', 'execute', 'review'].map(step => [step, modelRule(settings, {} as any, step === 'execute' ? 'code' : step as any)])),
    connections: { jira: { configured: Boolean(jira), ...(jira ? { site: jira.site, email: jira.email } : {}) },
      telegram: { configured: Boolean(telegram?.owner_id && telegram.chat_id), ...(telegram?.bot_username ? { bot_username: telegram.bot_username } : {}), ...(telegram?.chat_title ? { chat_title: telegram.chat_title } : {}) } } };
}
export async function updatePublicSettings(store: ForemanStore, input: any) {
  if (!object(input)) throw new ForemanError('Send settings as an object.');
  return withLock(store.root + '/public-settings', async () => {
    const settings = await store.readSettings();
    if (input.concurrency !== undefined) {
      if (!Number.isInteger(input.concurrency) || input.concurrency < 1) throw new ForemanError('Concurrency must be a positive whole number.');
      settings.concurrency = settings.limits.max_parallel = input.concurrency;
    }
    if (input.model_rules !== undefined) {
      if (!object(input.model_rules) || Object.entries(input.model_rules).some(([key, value]) => !['plan', 'execute', 'review'].includes(key) || !object(value) || !['codex', 'claude'].includes(value.agent) || typeof value.model !== 'string')) throw new ForemanError('Choose an agent and model for each model rule.');
      settings.model_rules = { ...(await publicSettings(store)).model_rules, ...input.model_rules };
    }
    await store.writeSettings(settings); return publicSettings(store);
  });
}
