import { Telegram } from '../integrations/telegram.ts';
import { Jira } from '../integrations/jira.ts';
import { ForemanStore } from '../core/index.ts';
import { createServer } from './app.ts';
import { TryManager } from '../worker/try.ts';
import { Worker } from '../worker/index.ts';

const port = Number(process.env.FOREMAN_PORT ?? 4317);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('FOREMAN_PORT must be a port number between 1 and 65535.'); process.exitCode = 1;
} else {
  let store: ForemanStore | undefined;
  let worker: Worker | undefined;
  let trying: TryManager | undefined;
  let jira: Jira | undefined;
  let telegram: Telegram | undefined;
  let shutdown: (() => Promise<void>) | undefined;
  try {
    store = await ForemanStore.open();
    jira = new Jira(store);
    telegram = new Telegram(store, jira);
    trying = new TryManager(store);
    await trying.recover();
    worker = new Worker(store);
    const server = createServer(store, { jira, telegram, trying, worker, loginItem: { exit: () => { void stop().finally(() => process.exit(0)); } } });
    let stopping: Promise<void> | undefined;
    const stop = () => stopping ??= (async () => { server.close(); server.closeAllConnections(); await trying?.close(); await telegram?.stop(); await worker?.stop(); jira?.stop(); await jira?.idle(); store?.close(); })();
    shutdown = stop;
    server.on('error', () => { console.error('Foreman could not listen on its local port.'); void stop(); process.exitCode = 1; });
    process.once('SIGINT', () => { void stop(); }); process.once('SIGTERM', () => { void stop(); });
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
    if (!stopping) { jira.start(); telegram.start(); }
    if (process.env.FOREMAN_WORKER !== 'off' && !stopping) await worker.start();
    if (!stopping) console.log(`Foreman is ready at http://127.0.0.1:${port}`);
  } catch { if (shutdown) await shutdown(); else { await trying?.close(); await telegram?.stop(); await worker?.stop(); jira?.stop(); await jira?.idle(); store?.close(); } console.error('Foreman could not start with this data folder and local port.'); process.exitCode = 1; }
}
