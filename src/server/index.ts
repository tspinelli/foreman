import { classifySpec } from '../worker/spec-seed.ts';
import { seedSpecs } from '../core/standing-spec.ts';
import { suggestStopAdvice } from '../worker/stop-advice.ts';
import { reexecNode, SelfUpdate } from './self-update.ts';
import { LoginItem } from './login-item.ts';
import { access, readFile } from 'node:fs/promises';
import { Telegram } from '../integrations/telegram.ts';
import { Jira } from '../integrations/jira.ts';
import { ForemanStore } from '../core/index.ts';
import { captureDecisions } from '../core/decision-log.ts';
import { createServer as netServer } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { macCacheRoot } from '../core/cache-storage.ts';
import { providerNoticeDestinations } from '../core/settings.ts';
import { createServer } from './app.ts';
import { otherDataOwner, recordDataOwner } from './data-owner.ts';
import { readMachineReading } from '../worker/machine-readings.ts';
import { enableKeepAwake, setKeepAwakeSpawner, wantAwake } from '../worker/keep-awake.ts';
import { powerSampleMs, powerTick } from '../worker/power-watch.ts';
import { schedulerReadingRecovered } from '../worker/scheduler-admission.ts';
import { ReleaseManager } from '../worker/release.ts';
import { TryManager } from '../worker/try.ts';
import { Worker } from '../worker/index.ts';

const port = Number(process.env.FOREMAN_PORT ?? 4317);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('FOREMAN_PORT must be a port number between 1 and 65535.'); process.exitCode = 1;
} else {
  // Stand down before opening the store when the port is taken.
  const taken = await new Promise<boolean>(done => { const probe = netServer(); probe.once('error', () => done(true)); probe.listen(port, '127.0.0.1', () => probe.close(() => done(false))); });
  if (taken) { console.error(`Foreman is already running on port ${port}. This copy is standing down.`); await new Promise(wait => setTimeout(wait, 60000)); process.exit(0); }
  let store: ForemanStore | undefined;
  let worker: Worker | undefined;
  let trying: TryManager | undefined;
  let jira: Jira | undefined;
  let telegram: Telegram | undefined;
  let selfUpdate: SelfUpdate | undefined;
  let shutdown: (() => Promise<void>) | undefined;
  try {
    const data = resolve(process.env.FOREMAN_DATA || './data');
    const owner = await otherDataOwner(data, port);
    if (owner) { console.error(`Another Foreman (process ${owner.pid}, port ${owner.port}) is already using the data folder ${data}. This copy did not open it.`); process.exit(1); }
    const primary = port === 4317 && data === fileURLToPath(new URL('../../data', import.meta.url));
    store = await ForemanStore.open(data, { watch: false, discoverCodingDefault: true, cache: process.env.FOREMAN_CACHE || (primary && process.platform === 'darwin' ? macCacheRoot() : undefined) });
    store.changes.on('warning', message => console.warn(message));
    store.startWatching();
    captureDecisions(store);
    jira = new Jira(store);
    telegram = new Telegram(store, jira, { live: () => worker?.live() });
    trying = new TryManager(store);
    await trying.recover();
    const releases = new ReleaseManager(store, jira);
    await releases.recover();
    worker = new Worker(store);
    const exit = (reexec?: boolean, node?: string) => { setTimeout(() => { void stop().finally(() => {
      if (reexec) reexecNode(node);
      process.exit(0);
    }); }, 100); };
    selfUpdate = new SelfUpdate(store, { exit, reexec: typeof process.execve === 'function', launchd: async () => { try { return (await new LoginItem().inspect()).own; } catch { return false; } } });
    const server = createServer(store, { jira, telegram, trying, releases, worker, workerEnabled: process.env.FOREMAN_WORKER !== 'off', selfUpdate, loginItem: { exit: () => { void stop().finally(() => process.exit(0)); } } });
    let readingsTimer: ReturnType<typeof setInterval> | undefined;
    let stopping: Promise<void> | undefined;
    let dataOwner: ReturnType<typeof recordDataOwner> | undefined;
    const stop = () => stopping ??= (async () => {
      try {
        // Hold the port until the owner record is cleared so a same-port successor cannot publish early.
        server.prependListener('connection', socket => socket.destroy());
        clearInterval(readingsTimer); selfUpdate?.stop(); server.closeAllConnections(); await trying?.close(); await telegram?.stop(); await worker?.stop(); jira?.stop(); await jira?.idle(); store?.close();
        await (await dataOwner)?.();
      } finally {
        server.close();
        setKeepAwakeSpawner();
        wantAwake('jobs', false);
        wantAwake('live', false);
      }
    })();
    shutdown = stop;
    server.on('error', () => { console.error('Foreman could not listen on its local port.'); void stop(); process.exitCode = 1; });
    process.once('SIGINT', () => { void stop(); }); process.once('SIGTERM', () => { void stop(); });
    enableKeepAwake();
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
    if (!stopping) {
      dataOwner = recordDataOwner(data, port);
      await dataOwner;
    }
    if (!stopping && process.env.FOREMAN_WORKER !== 'off') void seedSpecs(store, classifySpec).catch(() => console.warn('Could not start standing spec builds.'));
    if (!stopping) { jira.start(); telegram.start(); }
    if (!stopping) await selfUpdate.start();
    if (process.env.FOREMAN_WORKER !== 'off' && !stopping && selfUpdate.view().state !== 'restarting') {
      const activeStore = store;
      const demo = await access(await store.path('demo-board')).then(() => true, error => error.code !== 'ENOENT');
      if (!demo) activeStore.suggestStopAdvice = task => suggestStopAdvice(activeStore, task);
      await worker.start();
    }
    if (!stopping && process.platform === 'darwin') {
      const sample = () => {
        const live = worker!.live();
        const running = Boolean(live.active.length || live.chats.length || live.improvements || trying?.alive || worker!.releasing?.());
        wantAwake('live', running);
        const activeTasks = [...live.active, ...live.chats.filter(id => id.startsWith('task:')).map(id => id.slice(5))];
        void powerTick(store!, { running, activeTasks }, { send: async text => {
          if (process.env.NODE_TEST_CONTEXT) return;
          const destinations = await providerNoticeDestinations(store!);
          await Promise.all([...destinations.values()].map(project => telegram!.sendForemanNotice(project, text)));
        } }).catch(error => store!.changes.emit('warning', String(error)));
        void readMachineReading(store!, running).then(() => schedulerReadingRecovered(store!)).catch(() => {});
      };
      readingsTimer = setInterval(sample, powerSampleMs).unref();
      sample();
    }
    if (!stopping) console.log(`Foreman is ready at http://127.0.0.1:${port}`);
  } catch { if (shutdown) await shutdown(); else { await trying?.close(); await telegram?.stop(); await worker?.stop(); jira?.stop(); await jira?.idle(); store?.close(); } console.error('Foreman could not start with this data folder and local port.'); try { const saved = JSON.parse(await readFile(resolve(process.env.FOREMAN_DATA || './data', 'self-update.json'), 'utf8')); if (/^[a-f0-9]{40}$/.test(saved.previous)) console.error(`To go back, create a recovery branch in the Foreman folder: git switch -c foreman-previous ${saved.previous}`); } catch {} process.exitCode = 1; }
}
