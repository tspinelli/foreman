import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { connect, Server as NetServer, Socket } from 'node:net';
import { join } from 'node:path';
import { format } from 'node:util';
import { missing } from '../src/core/files.ts';
import { readProxySecret } from '../src/core/settings.ts';
import { lanAddress } from '../src/server/remote-access.ts';
import { fixture } from './server-fixture.ts';
import { until } from './worker-fixture.ts';

test('remote settings accept only HTTPS origins and can be cleared', async t => {
  const { json } = await fixture(t, () => ({ workerEnabled: false }));
  const defaults = await json('/api/settings');
  assert.deepEqual([defaults.data.board_address, defaults.data.other_address, defaults.data.tailscale_login], ['', '', '']);

  for (const address of ['http://board.example.com', 'https://board.example.com/path', 'https://board.example.com/?', 'https://board.example.com#', 'https://user:pass@board.example.com']) {
    const rejected = await json('/api/settings', 'PUT', { board_address: address });
    assert.equal(rejected.status, 400, address);
    assert.match(rejected.data.error, /HTTPS address with just a host and optional port/);
  }
  assert.equal((await json('/api/settings', 'PUT', { other_address: 'https://board.example.com/path' })).status, 400);
  const saved = await json('/api/settings', 'PUT', { board_address: 'https://Board.Example.com:443', other_address: 'https://mac.example.ts.net:8443' });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.board_address, 'https://board.example.com');
  assert.equal(saved.data.other_address, 'https://mac.example.ts.net:8443');
  const cleared = await json('/api/settings', 'PUT', { board_address: '', other_address: '' });
  assert.deepEqual([cleared.data.board_address, cleared.data.other_address], ['', '']);
});

test('board writes require JSON and a matching host and port when Origin is present', async t => {
  const { base, fetch, json, server } = await fixture(t, () => ({ workerEnabled: false }), { inMemory: true });
  server.prependListener('connection', socket => Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1' }));
  const put = (headers: Record<string, string>) => fetch(base + '/api/settings', { method: 'PUT', headers, body: '{}' });
  const type = { 'Content-Type': 'application/json' };
  assert.equal((await put({ ...type, Origin: 'http://127.0.0.1:14318' })).status, 403);
  assert.equal((await put({ Origin: base })).status, 415);
  assert.equal((await put({ ...type, Origin: base })).status, 200);
  assert.equal((await put(type)).status, 200);

  const phone = 'https://mac.example.ts.net:8443';
  assert.equal((await json('/api/settings', 'PUT', { board_address: 'https://board.example.com', other_address: phone })).status, 200);
  const proxy = { ...type, Host: new URL(phone).host, 'Tailscale-User-Login': 'owner@example.com' };
  assert.equal((await put({ ...proxy, Origin: 'https://board.example.com' })).status, 403);
  assert.equal((await put({ ...proxy, Origin: phone })).status, 200);
});

test('Tailscale access checks the socket, login, Host and Origin while preserving local access', async t => {
  const { base, fetch, json, server, port, store } = await fixture(t, () => ({ workerEnabled: false }));
  let peer = '127.0.0.1';
  server.prependListener('request', req => {
    Object.defineProperty(req.socket, 'remoteAddress', { configurable: true, value: peer });
    // The in-memory socket used when the sandbox forbids listen() has no local port.
    if (req.socket.localPort === undefined) Object.defineProperty(req.socket, 'localPort', { value: port });
  });
  const board = 'https://board.example.com';
  const tailnet = 'https://mac.example.ts.net:8443';
  const verified = { 'Tailscale-User-Login': 'OWNER@example.com' };
  const request = (headers: Record<string, string> = {}, method = 'GET', path = '/') => fetch(base + path, { headers, method });
  const forbidden = async (response: Response) => {
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'Forbidden.' });
  };

  assert.equal((await request()).status, 200);
  assert.equal((await request({ Host: 'board.example.com' })).status, 403);
  await forbidden(await request({ Host: 'board.example.com', ...verified }));
  assert.equal((await json('/api/settings', 'PUT', { board_address: board, other_address: tailnet, tailscale_login: 'owner@example.com' })).status, 200);

  assert.equal((await request({ Origin: base })).status, 200);
  assert.equal((await request({ Host: new URL(tailnet).host })).status, 403);
  assert.equal((await request({ Origin: tailnet })).status, 403);
  await forbidden(await request({ Host: 'board.example.com', 'Tailscale-User-Login': 'someone@example.com' }));
  await forbidden(await request({ Host: 'unrelated.example.com', ...verified }));
  await forbidden(await request({ Host: 'board.example.com', Origin: 'https://unrelated.example.com', ...verified }));
  await forbidden(await request({ Host: 'board.example.com', Origin: 'https://unrelated.example.com', ...verified }, 'POST', '/api/settings'));
  await forbidden(await request({ Host: 'board.example.com', ...verified }, 'PUT', '/api/settings'));
  await forbidden(await request({ Host: 'board.example.com', Origin: base, ...verified }, 'PUT', '/api/settings'));
  assert.equal((await request({ Host: 'board.example.com', ...verified })).status, 200);
  for (const origin of [board, tailnet]) {
    const headers = { Host: new URL(origin).host, Origin: origin, ...verified };
    assert.equal((await request(headers)).status, 200);
    assert.equal((await request(headers, 'PUT', '/api/settings')).status, 200);
  }

  const task = await store.createTask('ibird-react', { title: 'Watch commands', request: 'Check the Terminal command', lane: 'full' });
  await store.transition(task.id, 'start-planning');
  const watch = await request({ Host: 'board.example.com', ...verified }, 'GET', `/api/tasks/${task.id}/watch`);
  assert.equal(watch.status, 200);
  const { command } = await watch.json() as { command: string };
  assert.ok(command.includes(`'http://127.0.0.1:${port}'`));
  assert.ok(!command.includes('board.example.com'));

  peer = '192.0.2.1';
  await forbidden(await request({ Host: 'board.example.com', ...verified, 'X-Forwarded-For': '127.0.0.1' }));
  peer = '::1';
  assert.equal((await request({ Host: 'board.example.com', ...verified })).status, 200);
  assert.equal((await json('/api/settings', 'PUT', { tailscale_login: '' })).status, 200);
  assert.equal((await request({ Host: 'board.example.com', 'Tailscale-User-Login': 'someone@example.com' })).status, 200);
  assert.equal((await json('/api/settings', 'PUT', { board_address: '' })).status, 200);
  await forbidden(await request({ Host: 'board.example.com', ...verified }));
});

const nas = '192.0.2.10';
const board = 'https://board.example.com';
const profile = { board_address: board, proxy_address: nas, allowed_sign_in: 'owner@example.com' };
const forwarded = { Host: 'board.example.com', 'X-Forwarded-User': 'OWNER@example.com' };
const proxySecretHeader = 'X-Foreman-Proxy-Secret';

function injectPeer(server: Server, peer: () => string) {
  server.prependListener('request', req => {
    Object.defineProperty(req.socket, 'remoteAddress', { configurable: true, value: peer() });
  });
}

test('Traefik requires socket, secret, user, Host and write Origin and never echoes the secret', async t => {
  const { base, dir, fetch, json, server, store } = await fixture(t, () => ({ workerEnabled: false, lanInterfaces: () => ({}) }));
  let peer = '127.0.0.1';
  injectPeer(server, () => peer);
  const log = t.mock.method(console, 'log', () => {});
  const errors = t.mock.method(console, 'error', () => {});
  const defaults = await json('/api/settings');
  assert.equal(defaults.status, 200);
  assert.equal(defaults.data.proxy_secret_set, false);
  assert.equal(defaults.data.proxy_status.listening, false);
  assert.equal(defaults.data.proxy_status.lan_address, undefined);
  assert.equal((await fetch(base)).status, 200);
  for (const address of ['localhost', '127.0.0.2', '0.0.0.0', '::1']) {
    assert.equal((await json('/api/settings', 'PUT', { proxy_address: address })).status, 400);
  }
  const saved = await json('/api/settings', 'PUT', { ...profile, other_address: 'https://other.example.com', allowed_sign_in: ' owner@example.com ' });
  assert.equal(saved.data.allowed_sign_in, profile.allowed_sign_in);
  assert.equal(saved.data.proxy_status.listening, false);
  const secretPath = join(dir, 'secrets.json');
  const created = await json('/api/settings/proxy-secret', 'POST');
  assert.equal(created.status, 200);
  assert.equal(created.data.proxy_status.listening, false);
  assert.match(created.data.proxy_status.reason, /No network on this Mac reaches/);
  const secret: string = created.data.proxy_secret;
  assert.equal(Buffer.from(secret, 'base64url').length, 32);
  assert.equal((await stat(secretPath)).mode & 0o777, 0o600);

  const verified = { ...forwarded, [proxySecretHeader]: secret };
  const request = (headers: Record<string, string>, method = 'GET', path = '/') => fetch(base + path, { headers, method });
  const refused = async (headers: Record<string, string>, method?: string, path?: string) => {
    const response = await request(headers, method, path);
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: 'Forbidden.' });
  };
  peer = '192.0.2.99';
  await refused({ ...verified, 'X-Forwarded-For': nas });
  peer = '::ffff:' + nas;
  await refused(forwarded);
  await refused({ ...verified, [proxySecretHeader]: 'incorrect' });
  await refused({ ...verified, 'X-Forwarded-User': 'someone@example.com' });
  await refused({ ...verified, Host: 'foreign.example.com' });
  await refused(verified, 'POST', '/api/settings/proxy-secret');
  await refused({ ...verified, Origin: 'https://foreign.example.com' }, 'POST', '/api/settings/proxy-secret');
  assert.equal((await request(verified)).status, 200);
  assert.equal((await request({ ...verified, Host: 'other.example.com' })).status, 200);
  const rotated = await request({ ...verified, Origin: board }, 'POST', '/api/settings/proxy-secret');
  assert.equal(rotated.status, 200);
  const { proxy_secret: replacement } = await rotated.json() as { proxy_secret: string };
  assert.equal(typeof replacement === 'string' && replacement !== secret, true);
  assert.equal(await readProxySecret(store) === replacement, true);
  await refused(verified);
  const newest = { ...verified, [proxySecretHeader]: replacement };
  assert.equal((await request(newest)).status, 200);
  peer = '127.0.0.1';
  const publicResponses = [await json('/api/settings'), await json('/api/settings', 'PUT', { board_address: '' })];
  for (const response of publicResponses) {
    assert.equal(response.status, 200);
    assert.equal(response.data.proxy_secret_set, true);
    assert.equal(response.data.proxy_secret, undefined);
  }
  peer = nas;
  await refused({ ...newest, Host: 'other.example.com' });

  const containsSecret = (value: string | Buffer) => value.includes(secret) || value.includes(replacement);
  assert.equal(containsSecret(JSON.stringify(publicResponses)), false);
  await until(() => stat(join(dir, 'remote-sign-ins.json')).catch(() => undefined), 3000);
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile() || path === secretPath) continue;
    const content = await readFile(path).catch(error => { if (!missing(error)) throw error; return ''; });
    assert.equal(containsSecret(content), false, entry.name);
  }
  for (const call of [...log.mock.calls, ...errors.mock.calls]) assert.equal(containsSecret(format(...call.arguments)), false);
});

function inMemoryProxyProbe(t: test.TestContext, server: Server, port: number) {
  // The fixture already serves HTTP in memory. Replace only the proxy's TCP bind and close.
  t.mock.getter(server, 'listening', () => true);
  t.mock.method(server, 'address', () => ({ address: '127.0.0.1', family: 'IPv4', port }));
  const listeners = new Map<number, NetServer>();
  let nextPort = port + 1;
  t.mock.method(NetServer.prototype, 'listen', function (this: NetServer, requested: number, address: string) {
    assert.equal(requested, 0);
    assert.equal(address, '127.0.0.1');
    const port = nextPort++;
    listeners.set(port, this);
    t.mock.method(this, 'address', () => ({ address, family: 'IPv4', port }));
    t.mock.method(this, 'close', () => {
      listeners.delete(port);
      this.emit('close');
      return this;
    });
    this.emit('listening');
    return this;
  });
  return (port: number) => {
    const listener = listeners.get(port);
    if (!listener) return 'refused';
    const socket = new Socket();
    Object.defineProperty(socket, 'remoteAddress', { value: '127.0.0.1' });
    listener.emit('connection', socket);
    const closed = socket.destroyed;
    socket.destroy();
    return closed ? 'closed' : 'open';
  };
}

test('Traefik binds the matching IPv4 interface and tears it down when cleared or closed', async t => {
  const interfaces = { ipv6: [{ address: '::1', netmask: 'ffff:ffff::', family: 'IPv6' as const }],
    ethernet: [{ address: '192.0.2.4', netmask: '255.255.255.0', family: 'IPv4' as const }] };
  assert.equal(lanAddress(nas, interfaces), '192.0.2.4');
  assert.equal(lanAddress('198.51.100.10', interfaces), undefined);

  const { json, server, port } = await fixture(t, () => ({
    workerEnabled: false, lanPort: 0,
    lanInterfaces: () => ({ demo: [{ address: '127.0.0.1', netmask: '0.0.0.0', family: 'IPv4' }] }),
  }));
  const tcpProbe = (port: number) => new Promise<string>((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    socket.setTimeout(3000, () => socket.destroy(new Error('The connection stayed open.')));
    socket.once('error', (error: NodeJS.ErrnoException) => error.code === 'ECONNREFUSED' ? resolve('refused') : reject(error));
    socket.once('end', () => resolve('closed'));
    socket.resume();
  });
  const probe = server.listening ? tcpProbe : inMemoryProxyProbe(t, server, port);
  assert.equal((await json('/api/settings', 'PUT', profile)).data.proxy_status.listening, false);
  const { data } = await json('/api/settings/proxy-secret', 'POST');
  assert.equal(data.proxy_status.listening, true);
  assert.equal(data.proxy_status.lan_address, '127.0.0.1');
  assert.equal(await probe(data.proxy_status.port), 'closed');
  assert.equal((await json('/api/settings', 'PUT', { proxy_address: '' })).data.proxy_status.listening, false);
  assert.equal(await probe(data.proxy_status.port), 'refused');

  const enabled = (await json('/api/settings', 'PUT', profile)).data.proxy_status;
  assert.equal(enabled.listening, true);
  await new Promise<void>(resolve => {
    server.once('close', resolve);
    server.close();
  });
  assert.equal(await probe(enabled.port), 'refused');
});

test('Traefik retries when the LAN address appears late and the first bind fails', async t => {
  let online = false;
  const { json, server, port } = await fixture(t, () => ({
    workerEnabled: false, lanPort: 0,
    lanInterfaces: () => ({ demo: online ? [{ address: '127.0.0.1', netmask: '0.0.0.0', family: 'IPv4' }] : [] }),
  }));
  const address = { address: '127.0.0.1', family: 'IPv4', port };
  t.mock.method(server, 'address', () => address);
  let attempts = 0;
  t.mock.method(NetServer.prototype, 'listen', function (this: NetServer) {
    if (++attempts === 1) this.emit('error', new Error('Address in use'));
    else {
      t.mock.method(this, 'address', () => address);
      this.emit('listening');
    }
    return this;
  });
  await json('/api/settings', 'PUT', profile);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { data } = await json('/api/settings/proxy-secret', 'POST');
  assert.match(data.proxy_status.reason, /No network/);
  online = true;
  t.mock.timers.tick(30_000);
  assert.match((await json('/api/settings')).data.proxy_status.reason, /Could not listen/);
  t.mock.timers.tick(30_000);
  assert.equal((await json('/api/settings')).data.proxy_status.listening, true);
  assert.equal(attempts, 2);
});

test('Remote sign-ins retry after failure, deduplicate across routes and cap history', async t => {
  const { base, dir, fetch, json, server } = await fixture(t, () => ({ workerEnabled: false, lanInterfaces: () => ({}) }));
  let peer = '127.0.0.1';
  injectPeer(server, () => peer);
  const errors = t.mock.method(console, 'error', () => {});
  await json('/api/settings', 'PUT', profile);
  const { data } = await json('/api/settings/proxy-secret', 'POST');
  const headers = { ...forwarded, [proxySecretHeader]: data.proxy_secret };
  const path = join(dir, 'remote-sign-ins.json');
  await mkdir(path);
  peer = nas;
  assert.equal((await fetch(base, { headers })).status, 200);
  await until(async () => errors.mock.calls.some(call => call.arguments[0] === 'Could not record a remote sign-in.'), 3000);
  assert.equal((await stat(path)).isDirectory(), true);
  await rm(path, { recursive: true });
  const old = Array.from({ length: 366 }, (_, i) => ({ day: '2020-01-01', at: '2020-01-01T00:00:00.000Z', who: `old${i}@example.com`, route: 'traefik' }));
  await writeFile(path, JSON.stringify({ entries: old }));
  const entries = async (): Promise<typeof old> => JSON.parse(await readFile(path, 'utf8')).entries;
  for (const response of await Promise.all([fetch(base, { headers }), fetch(base, { headers })])) assert.equal(response.status, 200);
  const recorded = await until(async () => (await entries()).find(entry => entry.who === profile.allowed_sign_in), 3000);
  assert.equal(recorded.route, 'traefik');
  assert.equal((await entries()).length, 366);
  assert.equal((await entries())[0].who, 'old1@example.com');
  peer = '127.0.0.1';
  assert.equal((await fetch(base, { headers: { 'Tailscale-User-Login': forwarded['X-Forwarded-User'] } })).status, 200);
  assert.equal((await fetch(base, { headers: { 'Tailscale-User-Login': 'second@example.com' } })).status, 200);
  const tailscale = await until(async () => (await entries()).find(entry => entry.who === 'second@example.com'), 3000);
  assert.equal(tailscale.route, 'tailscale');
  assert.equal((await entries()).filter(entry => entry.who === profile.allowed_sign_in).length, 1);
});
