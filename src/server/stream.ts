import type { ServerResponse } from 'node:http';
import { relative } from 'node:path';
import type { ForemanStore, Change, TaskEvent } from '../core/index.ts';

/** One store listener and one heartbeat for all clients; slow clients reconnect instead of buffering forever. */
export class LiveStream {
  #store: ForemanStore;
  #clients = new Set<ServerResponse>();
  #activity = new Map<string, string>();
  #persisted = new Map<string, string>();
  #providerNotices = '';
  #heartbeat: ReturnType<typeof setInterval>;
  #closed = false;
  ready: Promise<void>;
  constructor(store: ForemanStore) {
    this.#store = store;
    this.ready = this.#restoreActivity();
    store.changes.on('change', this.#change);
    this.#heartbeat = setInterval(() => { for (const client of this.#clients) this.#write(client, ': heartbeat\n\n'); }, 20000);
    this.#heartbeat.unref();
  }
  #write(client: ServerResponse, data: string) {
    if (client.destroyed || client.writableLength + Buffer.byteLength(data) > 1024 * 1024) { client.destroy(); this.#clients.delete(client); return; }
    client.write(data);
  }
  #broadcast(event: string, data: unknown) {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of this.#clients) this.#write(client, frame);
  }
  #showActivity(id: string, text: string) {
    if (this.#activity.get(id) === text) return;
    this.#activity.set(id, text);
    this.#broadcast('activity', { id, text });
  }
  #showPersisted(id: string, event: TaskEvent) {
    const stamp = event.t + '\n' + event.text;
    if (this.#persisted.get(id) === stamp) return;
    this.#persisted.set(id, stamp);
    this.#showActivity(id, event.text);
  }
  #change = (change?: Change) => {
    if (this.#closed || !change) return;
    if (change.chat) { this.#broadcast('chat', change.chat); return; }
    if (change.activity) { this.#showActivity(change.activity.id, change.activity.text); return; }
    const { taskId: id, project, event, path } = change;
    if (id) {
      const detailOnly = event?.type === 'activity' || /^projects\/[^/]+\/tasks\/[^/]+\/(?:attachments(?:\/|$)|runs\/\d+\/(?:prompt\.md|transcript\.jsonl)$)/.test(relative(this.#store.root, path));
      this.#broadcast('task', { id, project, ...(detailOnly && { detail_only: true }) });
      if (event?.type === 'activity') this.#showPersisted(id, event);
      else if (change.external && path.endsWith('/events.jsonl')) void this.#readActivity(id);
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
      const latest = (await this.#store.readEvents(id)).findLast(event => event.type === 'activity');
      if (!this.#closed && latest && this.#activity.get(id) === before && this.#persisted.get(id) === persisted) this.#showPersisted(id, latest);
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
  uiUpdated(ui_version: string): void {
    this.#broadcast('overview', { ui_version });
  }
  async connect(res: ServerResponse): Promise<void> {
    await this.ready;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders(); res.write(': connected\n\n');
    this.#clients.add(res);
    for (const [id, text] of this.#activity) if (text.startsWith('Waiting for the Mac:')) this.#write(res, 'event: activity\ndata: ' + JSON.stringify({ id, text }) + '\n\n');
    res.on('close', () => this.#clients.delete(res));
  }
  close(): void {
    this.#closed = true; this.#store.changes.off('change', this.#change); clearInterval(this.#heartbeat);
    for (const client of this.#clients) client.end(); this.#clients.clear();
  }
}
