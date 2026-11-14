import { Agent, request } from 'node:http';
import type { Server } from 'node:http';
import { Duplex, PassThrough, Readable, Writable } from 'node:stream';

/** Still exercises Node's HTTP parser and sockets API when the test sandbox forbids listen(). */
export function memoryAgent(server: Server): Agent {
  const agent = new Agent({ keepAlive: false });
  agent.createConnection = () => {
    const upstream = new PassThrough(), downstream = new PassThrough();
    const client = Duplex.fromWeb({ readable: Readable.toWeb(downstream), writable: Writable.toWeb(upstream) });
    const accepted = Duplex.fromWeb({ readable: Readable.toWeb(upstream), writable: Writable.toWeb(downstream) });
    for (const socket of [client, accepted]) {
      Object.assign(socket, { setTimeout: () => socket, setNoDelay: () => socket, setKeepAlive: () => socket });
    }
    server.emit('connection', accepted);
    return client as ReturnType<Agent['createConnection']>;
  };
  return agent;
}

export function httpFetch(agent?: Agent) {
  return (url: string, options: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {}): Promise<Response> => new Promise((resolve, reject) => {
    const req = request(url, { method: options.method || 'GET', headers: options.headers, signal: options.signal, agent }, res => {
      const headers = new Headers();
      for (const [key, value] of Object.entries(res.headers)) if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value);
      resolve(new Response(Readable.toWeb(res) as ReadableStream, { status: res.statusCode, headers }));
    });
    req.on('error', reject);
    req.end(options.body);
  });
}
