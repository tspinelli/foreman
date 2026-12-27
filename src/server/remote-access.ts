import { createHash, timingSafeEqual } from 'node:crypto';
import { stat } from 'node:fs/promises';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer as netServer } from 'node:net';
import type { AddressInfo, Server as NetServer, Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { NetworkInterfaceInfo } from 'node:os';
import { atomicWrite, json, missing, textFile, withLock } from '../core/files.ts';
import { readProxySecret } from '../core/settings.ts';
import type { ForemanStore } from '../core/store.ts';
import { ForemanError } from '../core/types.ts';
import { guardHost, matchesOrigin } from './http.ts';

const localHost = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/i;
const localOrigin = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/i;
const writes = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const lanSockets = new WeakSet<Socket>();
const socketIP = (socket: Socket) => socket.remoteAddress?.replace(/^::ffff:/, '');
const digest = (value: string) => createHash('sha256').update(value).digest();
function forbidden(): never { throw new ForemanError('Forbidden.', 403, 'FORBIDDEN'); }

type LanInterfaces = Record<string, readonly Pick<NetworkInterfaceInfo, 'address' | 'family' | 'netmask'>[] | undefined>;
export interface ProxyOptions { lanInterfaces?: () => LanInterfaces; lanPort?: number }

export function lanAddress(peer: string, interfaces: LanInterfaces): string | undefined {
  const ipv4 = (address: string) => address.split('.').reduce((number, octet) => number * 256 + Number(octet), 0);
  const target = ipv4(peer);
  for (const entries of Object.values(interfaces)) {
    for (const { address, family, netmask } of entries ?? []) {
      if (family !== 'IPv4') continue;
      const mask = ipv4(netmask);
      if ((ipv4(address) & mask) === (target & mask)) return address;
    }
  }
}

interface ProxyStatus {
  listening: boolean;
  reason?: string;
  proxy_address?: string;
  lan_address?: string;
  port?: number;
}

export class ProxyListener {
  #status: ProxyStatus = { listening: false, reason: 'Enter the proxy’s LAN address.' };
  #listener?: { server: NetServer; peer: string };
  #sockets = new Set<Socket>();
  #updates = Promise.resolve();
  #retryTimer?: NodeJS.Timeout;
  #closed = false;

  private readonly store: ForemanStore;
  private readonly http: Server;
  private readonly options: ProxyOptions;

  constructor(store: ForemanStore, http: Server, options: ProxyOptions) {
    this.store = store;
    this.http = http;
    this.options = options;
  }

  async status() { await this.#updates; return this.#status; }

  refresh(response?: ServerResponse) {
    this.#updates = this.#updates.then(() => this.#configure(response)).catch(() => {
      this.#stop(response);
      this.#status = { listening: false, reason: 'Could not read the remote access settings. Check the settings and try again.' };
    });
    return this.status();
  }

  close() { this.#closed = true; this.#stop(); }

  #retry() {
    this.#retryTimer = setTimeout(() => { void this.refresh(); }, 30_000);
    this.#retryTimer.unref();
  }

  #stop(response?: ServerResponse) {
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#listener?.server.close();
    this.#listener = undefined;
    for (const socket of this.#sockets) {
      // Let a settings save acknowledge its own changes before closing its connection.
      if (response && response.socket === socket && !response.headersSent) response.setHeader('Connection', 'close');
      else socket.destroy();
    }
    this.#sockets.clear();
  }

  async #configure(response?: ServerResponse) {
    if (this.#closed) return;
    const { proxy_address: peer } = await this.store.readSettings();
    const secret = peer && await readProxySecret(this.store);
    if (this.#closed) return;
    const port = (this.http.address() as AddressInfo | null)?.port;
    const address = peer ? lanAddress(peer, (this.options.lanInterfaces ?? networkInterfaces)()) : undefined;
    const status = { proxy_address: peer, lan_address: address, port };
    if (!peer || !secret || !address || port === undefined) {
      this.#stop(response);
      if (peer && secret) this.#retry();
      const reason = !peer ? 'Enter the proxy’s LAN address.' : !secret ? 'Create a proxy secret.' :
        !address ? `No network on this Mac reaches ${peer}. Check the proxy address. Foreman will try again in 30 seconds.` : 'The local board is not listening.';
      this.#status = { ...status, listening: false, reason };
      return;
    }
    const bound = this.#listener?.server.address() as AddressInfo | null | undefined;
    if (bound?.address === address && this.#listener?.peer === peer) return;
    this.#stop(response);
    const server = netServer(socket => {
      if (!this.http.listening || socketIP(socket) !== peer) { socket.destroy(); return; }
      this.#sockets.add(socket);
      socket.once('close', () => this.#sockets.delete(socket));
      lanSockets.add(socket);
      this.http.emit('connection', socket);
    });
    this.#listener = { server, peer };
    const listening = await new Promise<boolean>(done => {
      server.once('listening', () => done(true));
      server.once('close', () => done(false));
      server.on('error', () => done(false));
      server.listen(this.options.lanPort ?? port, address);
    });
    if (this.#closed) return;
    if (listening) this.#status = { ...status, listening: true, port: (server.address() as AddressInfo).port };
    else {
      this.#stop();
      this.#retry();
      this.#status = { ...status, listening: false, reason: `Could not listen on ${address}:${port}. Foreman will try again in 30 seconds.` };
    }
  }
}

function signInRecord(store: ForemanStore) {
  type Entry = { day: string; at: string; who: string; route: 'traefik' | 'tailscale' };
  let entries: Entry[] | undefined;
  let recordedDay = '', recorded = new Set<string>();
  const pending = new Set<string>();
  return (login: string, route: Entry['route']) => {
    const now = new Date(), who = login.toLowerCase();
    const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const key = `${day}|${who}`;
    if (pending.has(key) || (recordedDay === day && recorded.has(who))) return;
    pending.add(key);
    void withLock(store.root + '/remote-sign-ins.json', async () => {
      const path = await store.path('remote-sign-ins.json');
      entries ??= json<{ entries: Entry[] }>(await textFile(path, '{"entries":[]}'), 'remote sign-ins').entries.slice(-366);
      if (recordedDay !== day) {
        recordedDay = day;
        recorded = new Set(entries.filter(entry => entry.day === day).map(entry => entry.who));
      }
      if (recorded.has(who)) return;
      const next = [...entries.slice(-365), { day, at: now.toISOString(), who, route }];
      await atomicWrite(path, JSON.stringify({ entries: next }) + '\n');
      entries = next;
      recorded.add(who);
    }).catch(() => console.error('Could not record a remote sign-in.')).finally(() => pending.delete(key));
  };
}

export function remoteGuard(store: ForemanStore) {
  const record = signInRecord(store);
  const read = async (proxied: boolean) => {
    const { board_address, other_address, tailscale_login, proxy_address, allowed_sign_in } = await store.readSettings();
    const addresses = [board_address, other_address].flatMap(address => address ? [new URL(address)] : []);
    return { addresses, login: tailscale_login?.trim().toLowerCase(), board_address, proxy_address,
      proxyLogin: allowed_sign_in?.trim().toLowerCase(), secret: proxied ? await readProxySecret(store) : undefined };
  };
  const cached = new Map<boolean, { stamp: string; settings: ReturnType<typeof read> }>();
  async function fileStamp(file: string) {
    const { ino, mtimeNs } = await stat(await store.path(file), { bigint: true });
    return `${ino}:${mtimeNs}`;
  }
  async function config(proxied = false) {
    let stamp = await fileStamp('foreman.json');
    if (proxied) stamp += ':' + await fileStamp('secrets.json').catch(error => { if (!missing(error)) throw error; return ''; });
    const previous = cached.get(proxied);
    if (previous?.stamp === stamp) return previous.settings;
    const settings = read(proxied);
    cached.set(proxied, { stamp, settings });
    try { return await settings; }
    catch (error) { if (cached.get(proxied)?.settings === settings) cached.delete(proxied); throw error; }
  }

  return async function guard(req: IncomingMessage) {
    const peerIP = socketIP(req.socket);
    const secret = req.headers['x-foreman-proxy-secret'];
    delete req.headers['x-foreman-proxy-secret'];
    if (lanSockets.has(req.socket) || (peerIP && peerIP !== '::1' && !peerIP.startsWith('127.'))) {
      const allowed = await config(true).catch(forbidden);
      if (!allowed.proxy_address || peerIP !== allowed.proxy_address || !allowed.secret ||
          typeof secret !== 'string' || !timingSafeEqual(digest(secret), digest(allowed.secret))) forbidden();
      const user = req.headers['x-forwarded-user'];
      if (!allowed.proxyLogin || typeof user !== 'string' || user.toLowerCase() !== allowed.proxyLogin) forbidden();
      const host = req.headers.host?.toLowerCase() ?? '';
      if (!matchesOrigin(req) || !allowed.board_address || !allowed.addresses.some(address => address.host === host)) forbidden();
      if (writes.has(req.method ?? '') && !allowed.addresses.some(address => address.origin === req.headers.origin)) forbidden();
      record(user, 'traefik');
      return;
    }

    const login = req.headers['tailscale-user-login'];
    if (login === undefined) return guardHost(req);
    const peer = req.socket.remoteAddress;
    if ((peer !== '127.0.0.1' && peer !== '::1') || typeof login !== 'string' || !login) forbidden();

    const allowed = await config().catch(forbidden);
    if (allowed.login && allowed.login !== login.toLowerCase()) forbidden();
    const host = req.headers.host?.toLowerCase() ?? '';
    if (!matchesOrigin(req) || (!localHost.test(host) && !allowed.addresses.some(address => address.host === host))) forbidden();

    const origin = req.headers.origin;
    if (!allowed.addresses.some(address => address.origin === origin) &&
        (writes.has(req.method ?? '') || (origin !== undefined && !localOrigin.test(origin)))) forbidden();
    record(login, 'tailscale');
  };
}
