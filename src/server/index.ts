import { ForemanStore } from '../core/index.ts';
import { createServer } from './app.ts';

const port = Number(process.env.FOREMAN_PORT ?? 4317);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('FOREMAN_PORT must be a port number between 1 and 65535.'); process.exitCode = 1;
} else {
  let store: ForemanStore | undefined;
  try {
    store = await ForemanStore.open();
    const server = createServer(store);
    server.on('error', () => { console.error('Foreman could not listen on its local port.'); store?.close(); process.exitCode = 1; });
    server.listen(port, '127.0.0.1', () => console.log(`Foreman is ready at http://127.0.0.1:${port}`));
    const stop = () => { store?.close(); server.close(); server.closeAllConnections(); };
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
  } catch { store?.close(); console.error('Foreman could not open its data folder.'); process.exitCode = 1; }
}
