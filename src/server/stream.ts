import { machineMeter } from './machine-page.ts';
import { onPowerChange } from '../worker/power-watch.ts';
import type { ServerResponse } from 'node:http';
import { relative } from 'node:path';
import type { ForemanStore, Change, TaskEvent, ActivityLine } from '../core/index.ts';

/** One store listener and one heartbeat for all clients; slow clients reconnect instead of buffering forever. */
export class LiveStream {
  #store: ForemanStore;
  #clients = new Set<ServerResponse>();
  #activity = new Map<string, ActivityLine>();
  #persisted = new Map<string, string>();
  #providerNotices = '';
  #meter = JSON.stringify({ cores: null, capacity: null, memory: null, running: 0, waiting: 0 });
  #meterTimer: ReturnType<typeof setInterval>;
  #heartbeat: ReturnType<typeof setInterval>;
  #stopPowerNotices: () => void;
  #closed = false;
  ready: Promise<void>;
  constructor(store: ForemanStore) {
    this.#store = store;
    this.ready = this.#restoreActivity();
    store.changes.on('change', this.#change);
    this.#stopPowerNotices = onPowerChange(store, () => this.refreshOverview());
    this.#heartbeat = setInterval(() => { for (const client of this.#clients) this.#write(client, ': heartbeat\n\n'); }, 20000);
    this.#heartbeat.unref();
    this.#meterTimer = setInterval(() => {
      if (!this.connected) return;
      const machine = machineMeter(store);
      const fingerprint = JSON.stringify(machine);
      if (fingerprint === this.#meter) return;
      this.#meter = fingerprint;
      this.#broadcast('overview', { machine });
    }, 2000).unref();
  }
  #write(client: ServerResponse, data: string) {
    if (client.destroyed || client.writableLength + Buffer.byteLength(data) > 1024 * 1024) { client.destroy(); this.#clients.delete(client); return; }
    client.write(data);
  }
  #broadcast(event: string, data: unknown) {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of this.#clients) this.#write(client, frame);
  }
  #showActivity(id: string, text: string, wait_kind?: ActivityLine['wait_kind']) {
    const previous = this.#activity.get(id);
    if (previous?.text === text && previous.wait_kind === wait_kind) return;
    this.#activity.set(id, { text, wait_kind });
    this.#broadcast('activity', { id, text, wait_kind });
  }
  #showPersisted(id: string, event: TaskEvent) {
    const stamp = event.t + '\n' + event.text + '\n' + (event.data.wait_kind ?? '');
    if (this.#persisted.get(id) === stamp) return;
    this.#persisted.set(id, stamp);
    this.#showActivity(id, event.text, event.data.wait_kind);
  }
  #change = (change?: Change) => {
    if (this.#closed || !change || change.countersOnly) return;
    if (change.chat) { this.#broadcast('chat', change.chat); return; }
    if (change.activity) { this.#showActivity(change.activity.id, change.activity.text, change.activity.wait_kind); return; }
    const { taskId: id, project, event, path } = change;
    if (path === this.#store.root) return this.refreshOverview();
    if (id) {
      const file = relative(this.#store.root, path);
      const detailOnly = event?.type === 'activity' || /^projects\/[^/]+\/tasks\/[^/]+\/(?:attachments(?:\/|$)|runs\/\d+\/(?:prompt\.md|transcript\.jsonl)$)/.test(file);
      this.#broadcast('task', { id, project, ...(detailOnly && { detail_only: true }) });
      if (event?.type === 'activity') this.#showPersisted(id, event);
      else if (event && this.#activity.get(id)?.wait_kind && (event.type === 'stage-command-start' || typeof event.data.to === 'string')) this.#showActivity(id, '');
      else if (change.external && path.endsWith('/events.jsonl')) void this.#readActivity(id);
      else if (this.#activity.get(id)?.wait_kind && /^projects\/[^/]+\/tasks\/[^/]+\/runs\/\d+\/receipt\.json$/.test(file)) void this.#readActivity(id);
    } else if (/^(?:projects\/[^/]+\/notes\/.*\.md|skills\/[^/]+(?:\/SKILL\.md)?|context\/rules-reviews\/[a-f0-9]+(?:-attempt)?\.json)$/.test(relative(this.#store.root, path))) {
      this.#broadcast('overview', { project, context: true });
    } else if (/\/(?:(?:foreman|health|self-update|models|map|cli-updates|build-speed)\.json|project\.md)$|\/proposals(?:\/|$)|\/projects(?:\/[a-z0-9-]+)?$/.test(path)) {
      this.#broadcast('overview', /\/(?:project\.md|build-speed\.json)$/.test(path) ? { project } : {});
    } else if (project && path.includes('/tasks')) {
      // A directory can be replaced in a single external edit.
      this.#broadcast('task', { project });
    }
  };
  async #readActivity(id: string) {
    try {
      const before = this.#activity.get(id), persisted = this.#persisted.get(id);
      const events = await this.#store.readEvents(id);
      const index = events.findLastIndex(event => event.type === 'activity');
      const latest = events[index];
      const resumed = latest?.data.wait_kind && (events.slice(index + 1).some(event => event.type === 'stage-command-start' || typeof event.data.to === 'string') ||
        (await this.#store.readRuns(id)).some(run => run.process_started && run.process_started >= latest.t));
      if (!this.#closed && latest && this.#activity.get(id) === before && this.#persisted.get(id) === persisted) {
        if (resumed) {
          if (before?.wait_kind) this.#showActivity(id, '');
        } else this.#showPersisted(id, latest);
      }
    } catch { /* The task directory may have been removed. */ }
  }
  async #restoreActivity() {
    try {
      const tasks = await this.#store.listTaskSummaries(undefined, ({ id, state, backlog }) => ({ id, state, backlog }));
      await Promise.all(tasks.filter(t => !t.backlog && ['inbox', 'queued', 'planning', 'running', 'checking', 'landing'].includes(t.state)).map(t => this.#readActivity(t.id)));
    } catch { /* A task can be edited while Foreman starts. */ }
  }
  get connected() { return this.#clients.size > 0; }
  providerNotices(notices: { kind: string; text: string; href: string }[]) {
    const fingerprint = JSON.stringify(notices);
    if (fingerprint === this.#providerNotices) return;
    this.#providerNotices = fingerprint;
    this.#broadcast('provider-notices', notices);
  }
  refreshOverview() { this.#broadcast('overview', {}); }
  uiUpdated(ui_version: string): void {
    this.#broadcast('overview', { ui_version });
  }
  async connect(res: ServerResponse): Promise<void> {
    await this.ready;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders(); res.write(': connected\n\n');
    this.#clients.add(res);
    const machine = machineMeter(this.#store);
    if (machine.capacity || machine.running || machine.waiting) this.#write(res, `event: overview\ndata: ${JSON.stringify({ machine })}\n\n`);
    for (const [id, activity] of this.#activity) if (activity.wait_kind) this.#write(res, 'event: activity\ndata: ' + JSON.stringify({ id, ...activity }) + '\n\n');
    res.on('close', () => this.#clients.delete(res));
  }
  close(): void {
    this.#closed = true; this.#store.changes.off('change', this.#change); clearInterval(this.#heartbeat); clearInterval(this.#meterTimer);
    this.#stopPowerNotices();
    for (const client of this.#clients) client.end(); this.#clients.clear();
  }
}
