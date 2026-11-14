import { createServer } from 'node:http';
import type test from 'node:test';
import type { IncomingMessage, ServerResponse, Agent } from 'node:http';
import { once } from 'node:events';
import { httpFetch, memoryAgent } from './http-fixture.ts';

export async function fakeHTTP(t: test.TestContext, handle: (path: string, body: any, req: IncomingMessage, res: ServerResponse) => any) {
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    try {
      const result = await handle(req.url!, raw ? JSON.parse(raw) : undefined, req, res);
      if (!res.writableEnded) { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(result ?? {})); }
    } catch { res.statusCode = 500; res.end('{}'); }
  });
  let agent: Agent | undefined;
  try { server.listen(0, '127.0.0.1'); await once(server, 'listening'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error; agent = memoryAgent(server); }
  const base = `http://127.0.0.1:${(server.address() as any)?.port ?? 14318}`;
  const send = httpFetch(agent);
  t.after(async () => { agent?.destroy(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const fetch = (url: string, init?: RequestInit) => send(base + new URL(url).pathname + new URL(url).search, init as any);
  return { fetch };
}
