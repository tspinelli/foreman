import type { ServerResponse } from 'node:http';
import type { ForemanStore, Task, Change } from '../core/index.ts';

interface Snapshot { fingerprint: string; events: number; wait?: string }

/** One store listener and one heartbeat for all clients; slow clients reconnect instead of buffering forever. */
export class LiveStream {
  #store: ForemanStore;
  #clients = new Set<ServerResponse>();
  #snapshots = new Map<string, Snapshot>();
  #counts = '';
  #providerNotices = '';
  #timer?: ReturnType<typeof setTimeout>;
  #heartbeat: ReturnType<typeof setInterval>;
  #refreshing = false;
  #pending = false;
  #closed = false;
  ready: Promise<void>;
  constructor(store: ForemanStore) {
    this.#store = store;
    this.ready = this.#refresh();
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
  #change = (change?: Change) => {
    if (this.#closed) return;
    if (change?.chat) { this.#broadcast('chat', change.chat); return; }
    if (change?.activity) { this.#broadcast('activity', change.activity); return; }
    if (change?.path && /\/(?:(?:map|self-update|foreman|health)\.json|project\.md)$/.test(change.path)) this.#counts = '';
    this.#pending = true;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => { void this.#refresh(); }, 20);
  };
  async #snapshot(task: Task) {
    const [events, runs] = await Promise.all([this.#store.readEvents(task.id), this.#store.readRuns(task.id)]);
    return { events, fingerprint: JSON.stringify({ task, events, runs }) };
  }
  async #refresh(): Promise<void> {
    if (this.#refreshing || this.#closed) return;
    this.#refreshing = true; this.#pending = false;
    try {
      const tasks = await this.#store.listTasks();
      for (const task of tasks) {
        const snapshot = await this.#snapshot(task); const previous = this.#snapshots.get(task.id);
        if (snapshot.fingerprint !== previous?.fingerprint) {
          this.#broadcast('task', task);
          for (const event of snapshot.events.slice(previous?.events ?? 0)) if (event.type === 'activity') this.#broadcast('activity', { id: task.id, text: event.text });
        }
        const activity = snapshot.events.findLast(e => e.type === 'activity')?.text;
          this.#snapshots.set(task.id, { fingerprint: snapshot.fingerprint, events: snapshot.events.length,
            wait: ['inbox', 'queued', 'planning', 'running', 'checking', 'landing'].includes(task.state) && activity?.startsWith('Waiting for the Mac:') ? activity : undefined });
      }
      for (const id of this.#snapshots.keys()) if (!tasks.some(task => task.id === id)) this.#snapshots.delete(id);
      const overview = await this.#store.overview(); const counts = JSON.stringify({ projects: overview.projects, proposals: overview.proposals });
      if (counts !== this.#counts) { this.#counts = counts; this.#broadcast('overview', overview); }
    } catch {
      // Hand edits and multi-file writes can be observed midway through a save. Retry after the writer settles.
      if (this.#clients.size) { clearTimeout(this.#timer); this.#timer = setTimeout(() => { void this.#refresh(); }, 250); }
    } finally { this.#refreshing = false; if (this.#pending) this.#change(); }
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
    for (const [id, snapshot] of this.#snapshots) if (snapshot.wait) this.#write(res, 'event: activity\ndata: ' + JSON.stringify({ id, text: snapshot.wait }) + '\n\n');
    res.on('close', () => this.#clients.delete(res));
  }
  close(): void {
    this.#closed = true; this.#store.changes.off('change', this.#change); clearTimeout(this.#timer); clearInterval(this.#heartbeat);
    for (const client of this.#clients) client.end(); this.#clients.clear();
  }
}
