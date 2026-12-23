import { rm } from 'node:fs/promises';
import { atomicWrite, textFile } from '../core/files.ts';
import type { ForemanStore } from '../core/store.ts';
import { providerNoticeDestinations } from '../core/settings.ts';
import { ForemanError } from '../core/types.ts';
import type { Telegram } from '../integrations/telegram.ts';
import { timeMachineAdvice } from './disk-health.ts';

const day = 86_400_000;
const reviewDays = 3;
export const cacheByteLimit = 25_000_000_000;
export const schedulerAlerts = ['scheduler-idle', 'scheduler-error'] as const;
type Definition = { title: string; measure: string; action: string; version: number; trial?: boolean; rule?: boolean; lastSeenOnly?: boolean };
type Sample = { firing: boolean; value?: string; text?: string };
type Trial = { startedAt: number; endedAt?: number; reason?: 'seen' | 'quiet'; days: string[]; count: number; text?: string };
type State = Sample & { version: number; trial?: Trial; firingSince?: number; lastFiredAt?: number; lastSentAt?: number; silenced?: boolean };
type Dependencies = { now?: () => number; destinations?: () => Promise<Map<string, string>>; changed?: () => void };

export class Alerts {
  #store: ForemanStore;
  #telegram: Pick<Telegram, 'sendForemanNotice'>;
  #deps: Dependencies;
  #definitions: Map<string, Definition>;
  #states = new Map<string, State>();
  #ready?: Promise<void>;
  #writes = Promise.resolve();
  #sending = new Map<State, symbol>();

  constructor(store: ForemanStore, telegram: Pick<Telegram, 'sendForemanNotice'>, deps: Dependencies = {}) {
    this.#store = store;
    this.#telegram = telegram;
    this.#deps = deps;
    this.#definitions = new Map<string, Definition>([
      ['cache-backup', { title: 'Time Machine backs up the cache', measure: 'Time Machine backup', action: timeMachineAdvice(store.cacheRoot), version: 1, trial: true }],
      ['cache-indexing', { title: 'Spotlight can index the cache', measure: 'Spotlight indexing', action: 'Restart Foreman to restore its .metadata_never_index file, or use FOREMAN_CACHE to select a writable cache folder.', version: 1, trial: true }],
      ['cache-size', { title: 'Cache size', measure: `Limit ${cacheByteLimit / 1e9} GB`, action: 'Open Machine to see what cleanup kept and use Clean up now in the project’s storage settings if needed.', version: 1, trial: true }],
      ['learned-run-alone', { title: 'Learned rule: tests that run alone', measure: 'Last learned file', action: "Undo a file in the project's settings if it should not run alone.", version: 1, trial: true, rule: true }],
      ['cleanup-failed', { title: 'Cache cleanup failed', measure: 'Cleanup result', action: 'Open Settings, then Health check and Disk space, for the error and the project storage controls.', version: 1 }],
      ['scheduler-idle', { title: 'Jobs waiting while the scheduler is idle', measure: 'Limit 2 minutes with work waiting', action: 'Open Machine to see what the waiting jobs need.', version: 1 }],
      ['machine-reading', { title: 'Machine readings unavailable', measure: 'Limit 2 minutes without readings', action: 'Open Machine to see the latest reading and waiting jobs.', version: 1 }],
      ['machine-hold', { title: 'Memory pressure is holding all waiting work', measure: 'Limit 10 minutes with all work held', action: 'Close apps you are not using, such as simulators, or open Machine to see what is waiting.', version: 1 }],
      ['scheduler-error', { title: 'Scheduler error', measure: 'Scheduler operation', action: 'Open Machine to see the scheduler message and waiting jobs.', version: 1 }],
      ['provider-turns', { title: 'Provider agent turns', measure: 'Provider wait', action: 'Nothing to do.', version: 1, lastSeenOnly: true }],
      ['provider-codex', { title: 'Codex unavailable', measure: 'Provider status', action: 'Open Settings, then Providers, to see what it needs.', version: 1 }],
      ['provider-claude', { title: 'Claude unavailable', measure: 'Provider status', action: 'Open Settings, then Providers, to see what it needs.', version: 1 }],
    ]);
  }

  #now() { return (this.#deps.now ?? Date.now)(); }
  #warn = (error: unknown) => { this.#store.changes.emit('warning', String(error)); };

  async #load() {
    let saved: Record<string, State> = {};
    try { saved = JSON.parse(await textFile(await this.#store.path('alerts.json'), '{}')) ?? {}; }
    catch (error) { this.#warn(error); }
    for (const file of ['cache-warnings.json', 'provider-notices.json']) {
      await this.#store.path(file).then(path => rm(path, { force: true })).catch(this.#warn);
    }
    this.#states = new Map(Object.entries(saved).filter(([id, state]) => state && (this.#definitions.has(id) || id.startsWith('other:'))));
    const now = this.#now();
    let changed = false;
    for (const [id, def] of this.#definitions) {
      const state = this.#states.get(id);
      if (state?.version === def.version && Boolean(state.trial) === Boolean(def.trial)) continue;
      this.#states.set(id, { version: def.version, firing: false, value: 'No reading yet',
        lastFiredAt: state?.lastFiredAt, lastSentAt: state?.lastSentAt,
        ...(def.trial && { silenced: state?.silenced ?? false, trial: { startedAt: now, days: [], count: 0 } }) });
      changed = true;
    }
    if (changed) await this.#save();
  }

  #save() {
    const snapshot = JSON.stringify(Object.fromEntries(this.#states));
    this.#writes = this.#writes.then(async () => atomicWrite(await this.#store.path('alerts.json'), snapshot)).catch(this.#warn);
    return this.#writes;
  }

  message(id: string, text: string) {
    return text + ' ' + (this.#definitions.get(id)?.action ?? 'Nothing to do.');
  }

  #endQuietTrial(state: State, now: number) {
    const trial = state.trial;
    if (trial && trial.endedAt === undefined && trial.days.length < reviewDays &&
      now - Math.max(trial.startedAt, state.lastFiredAt ?? trial.startedAt) >= 7 * day) {
      trial.endedAt = now;
      trial.reason = 'quiet';
      return true;
    }
    return false;
  }

  async inEffect(id: string) {
    await (this.#ready ??= this.#load());
    const state = this.#states.get(id);
    if (!state?.trial) return false;
    if (this.#endQuietTrial(state, this.#now())) {
      this.#deps.changed?.();
      await this.#save();
    }
    return state.trial.endedAt !== undefined;
  }

  async report(kind: string | undefined, { firing, value, text, recovered }: Sample & { recovered?: boolean }) {
    await (this.#ready ??= this.#load());
    const id = kind && this.#definitions.has(kind) ? kind : 'other:' + (kind || text || 'unspecified');
    const state: State = this.#states.get(id) ?? { version: 1, firing: false, value };
    this.#states.set(id, state);
    const onBoard = state.trial || id === 'cleanup-failed';
    const before = onBoard ? JSON.stringify(this.#boardLines()) : undefined;
    const now = this.#now(), trial = state.trial;
    this.#endQuietTrial(state, now);
    const trying = trial && trial.endedAt === undefined;
    // The worker emits one notice per incident. Cache health reports repeated samples.
    const machineIncident = id === 'machine-reading' || id === 'machine-hold';
    const workerNotice = machineIncident || id === 'provider-turns' || schedulerAlerts.some(scheduler => scheduler === id) || id.startsWith('other:');
    if (firing && !state.firing) state.firingSince = now;
    const lastSentAt = state.lastSentAt ?? -Infinity;
    const sendRecovery = recovered && machineIncident && state.firing;
    const send = (firing || sendRecovery) && text && !trying && !state.silenced && !this.#definitions.get(id)?.rule &&
      (workerNotice || !state.firing || !this.#sending.has(state) &&
        (now - lastSentAt >= day || lastSentAt < (state.firingSince ?? -Infinity)));
    // A missing measurement cannot tell us whether an incident cleared.
    if (value !== undefined || firing) state.firing = firing;
    state.value = value ?? state.value;
    if (text !== undefined) state.text = text;
    if (firing) {
      state.lastFiredAt = now;
      if (trying) {
        const date = new Date(now).toDateString();
        if (!trial.days.includes(date)) trial.days.push(date);
        if (text) trial.text = this.message(id, text);
        trial.count++;
      }
    }
    if (onBoard && before !== JSON.stringify(this.#boardLines())) this.#deps.changed?.();
    const saved = this.#save();
    if (send && text) {
      const action = this.#definitions.get(id)?.action ?? 'Nothing to do.';
      const heading = sendRecovery ? 'Recovered. No action needed' : action === 'Nothing to do.' ? 'Alert. No action needed' : 'Alert. Check Foreman';
      await this.#send(state, sendRecovery ? text : this.message(id, text), heading);
    }
    await saved;
  }

  async #send(state: State, message: string, title: string) {
    const attempt = Symbol();
    this.#sending.set(state, attempt);
    try {
      const destinations = await (this.#deps.destinations?.() ?? providerNoticeDestinations(this.#store));
      if (state.silenced) return;
      const results = await Promise.allSettled([...destinations.values()].map(project => this.#telegram.sendForemanNotice(project, message, title)));
      if (results.some(result => result.status === 'fulfilled' && result.value)) {
        state.lastSentAt = this.#now();
        await this.#save();
      }
    } catch (error) { this.#warn(error); }
    finally { if (this.#sending.get(state) === attempt) this.#sending.delete(state); }
  }

  async act(id: unknown, action: unknown) {
    await (this.#ready ??= this.#load());
    const state = typeof id === 'string' ? this.#states.get(id) : undefined;
    if (!state) throw new ForemanError('Choose a warning listed on the Machine page.');
    if (action === 'silence' || action === 'unsilence') {
      if (typeof id === 'string' && this.#definitions.get(id)?.rule) throw new ForemanError('Learned rules cannot be silenced.');
      if (!state.trial) throw new ForemanError('Safety alarms cannot be silenced.');
      state.silenced = action === 'silence';
    } else if (action === 'seen') {
      if (!state.trial) throw new ForemanError('Only warnings being tried out can be marked as seen.');
      if (state.trial.endedAt === undefined) {
        state.trial.endedAt = this.#now();
        state.trial.reason = 'seen';
      }
    } else throw new ForemanError('Choose an action shown on the Machine page.');
    await this.#save();
  }

  async #refreshRules() {
    await (this.#ready ??= this.#load());
    for (const [id, definition] of this.#definitions) if (definition.rule) await this.inEffect(id);
  }

  async view() {
    await this.#refreshRules();
    return [...this.#states].map(([id, state]) => {
      const definition = this.#definitions.get(id);
      const rule = definition?.rule ?? false;
      return { id, title: definition?.title ?? state.text ?? 'Other scheduler alarm', measure: definition?.measure, action: definition?.action,
        lastSeenOnly: definition?.lastSeenOnly ?? !definition, rule, canSilence: !!state.trial && !rule, ...structuredClone(state) };
    });
  }

  async notices() {
    await this.#refreshRules();
    return this.#boardLines();
  }

  #boardLines() {
    const lines: string[] = [], trying: string[] = [];
    for (const [id, { firing, text, trial }] of this.#states) {
      if (trial && trial.endedAt === undefined) {
        const { title } = this.#definitions.get(id)!;
        if (trial.days.length >= reviewDays) lines.push(`${title} fired on 3 days while being tried out and needs your look`);
        else if (trial.count) trying.push(title);
      } else if ((trial || id === 'cleanup-failed') && firing && text && !this.#definitions.get(id)?.rule) lines.push(this.message(id, text));
    }
    if (trying.length) lines.unshift(trying.length === 1 ? `1 warning being tried out has fired: ${trying[0]}`
      : `${trying.length} warnings being tried out have fired: ${trying.join(', ')}`);
    return lines.map(text => ({ kind: 'machine', text, href: '/machine' }));
  }
}
