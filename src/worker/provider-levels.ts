import type { Agent, ForemanStore } from '../core/index.ts';
import { atomicWrite, textFile } from '../core/files.ts';

const probeDelay = 15 * 60_000;
type Hour = { level: number; probeAt: number };
type Learned = Partial<Record<Agent, Record<number, Hour>>>;
type Turn = { limit?: { until?: number }; succeeded?: boolean };

export class ProviderLevels {
  #active = { claude: new Set<number>(), codex: new Set<number>() };
  #next = 0;
  #lastRejected = { claude: 0, codex: 0 };
  #until = { claude: 0, codex: 0 };
  #peak = { claude: 0, codex: 0 };
  #probing: Partial<Record<Agent, number>> = {};
  private learned: Learned;
  private now: () => number;
  private save: (data: Learned) => Promise<void>;

  constructor(learned: Learned = {}, now = Date.now, save = (_data: Learned): Promise<void> => Promise.resolve()) {
    this.learned = learned;
    this.now = now;
    this.save = save;
  }

  #hour() { return new Date(this.now()).getHours(); }

  view(agent: Agent) {
    const record = this.learned[agent]?.[this.#hour()];
    const running = this.#active[agent].size, until = this.#until[agent];
    const probe = Boolean(record && this.now() >= record.probeAt && this.now() >= until && this.#probing[agent] === undefined);
    const level = record ? record.level + Number(probe || this.#probing[agent] !== undefined) : null;
    return { level, running, until, blocked: this.now() < until || level !== null && running >= level };
  }

  start(agent: Agent) {
    if (this.view(agent).blocked) return;
    const hour = this.#hour(), active = this.#active[agent];
    const id = ++this.#next;
    if (!active.size) this.#peak[agent] = 0;
    active.add(id);
    const concurrency = active.size, record = this.learned[agent]?.[hour];
    this.#peak[agent] = Math.max(this.#peak[agent], concurrency);
    const probing = Boolean(record && concurrency > record.level);
    if (probing) this.#probing[agent] = id;
    return async ({ limit, succeeded }: Turn = {}) => {
      if (!active.delete(id)) return;
      if (this.#probing[agent] === id) delete this.#probing[agent];
      const now = this.now();
      const hours = this.learned[agent] ??= {};
      if (limit) {
        this.#until[agent] = Math.max(this.#until[agent], limit.until ?? (this.#peak[agent] === 1 ? now + probeDelay : now));
        // Other in-flight turns can report the same limit. Cut the level once for that group.
        if (id <= this.#lastRejected[agent]) return;
        this.#lastRejected[agent] = this.#next;
        const level = Math.max(1, Math.floor((probing ? concurrency : hours[hour]?.level ?? this.#peak[agent]) / 2));
        hours[hour] = { level, probeAt: Math.max(now, this.#until[agent]) + probeDelay };
      } else if (probing && id > this.#lastRejected[agent]) {
        hours[hour] = { level: succeeded ? concurrency : record!.level, probeAt: now + probeDelay };
      } else return;
      await this.save(this.learned);
    };
  }
}

const levels = new WeakMap<ForemanStore, Promise<ProviderLevels>>();
export function providerLevels(store: ForemanStore) {
  let value = levels.get(store);
  if (!value) {
    value = (async () => {
      const path = await store.path('provider-levels.json');
      let writes = Promise.resolve();
      return new ProviderLevels(JSON.parse(await textFile(path, '{}')), Date.now, data => {
        const snapshot = JSON.stringify(data);
        writes = writes.then(() => atomicWrite(path, snapshot)).catch(error => { store.changes.emit('warning', String(error)); });
        return writes;
      });
    })();
    levels.set(store, value);
    void value.catch(() => levels.delete(store));
  }
  return value;
}

const names = { claude: 'Claude', codex: 'Codex' };
export const providerWaitReason = (agent: Agent) => names[agent] + ' has limited agent turns. Work is waiting for a turn to open.';

const queueWindow = 120_000;
const notices = new WeakMap<ForemanStore, Partial<Record<Agent, { seen: number; until: number }>>>();
export function providerQueued(store: ForemanStore, agent: Agent, until = 0) {
  const now = Date.now(), queued = notices.get(store) ?? {};
  const previous = queued[agent];
  const sameIncident = previous && now < (previous.until > previous.seen ? previous.until : previous.seen + queueWindow);
  queued[agent] = { seen: now, until: Math.max(until, sameIncident ? previous.until : 0) };
  notices.set(store, queued);
  if (!sameIncident) store.changes.emit('scheduler-notice', providerWaitReason(agent), 'provider-turns');
}

export function providerQueueNotices(store: ForemanStore) {
  const queued = notices.get(store) ?? {};
  return (['claude', 'codex'] as const).filter(agent => Date.now() - (queued[agent]?.seen ?? -Infinity) < queueWindow).map(providerWaitReason);
}
