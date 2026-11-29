import { stat } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import type { ForemanStore } from '../core/store.ts';
import { ForemanError } from '../core/types.ts';
import { guardHost } from './http.ts';

const localHost = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/i;
const localOrigin = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/i;
const writes = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
function forbidden(): never { throw new ForemanError('Forbidden.', 403, 'FORBIDDEN'); }

export function remoteGuard(store: ForemanStore) {
  const read = async () => {
    const { board_address, other_address, tailscale_login } = await store.readSettings();
    const addresses = [board_address, other_address].flatMap(address => address ? [new URL(address)] : []);
    return { addresses, login: tailscale_login?.trim().toLowerCase() };
  };
  let cached: { stamp: string; settings: ReturnType<typeof read> } | undefined;
  async function config() {
    const { ino, mtimeNs } = await stat(await store.path('foreman.json'), { bigint: true });
    const stamp = `${ino}:${mtimeNs}`;
    if (cached?.stamp === stamp) return cached.settings;
    const settings = read();
    cached = { stamp, settings };
    try { return await settings; }
    catch (error) { if (cached?.settings === settings) cached = undefined; throw error; }
  }

  return async function guard(req: IncomingMessage) {
    const login = req.headers['tailscale-user-login'];
    if (login === undefined) return guardHost(req);
    const peer = req.socket.remoteAddress;
    if ((peer !== '127.0.0.1' && peer !== '::1') || typeof login !== 'string' || !login) forbidden();

    const allowed = await config().catch(forbidden);
    if (allowed.login && allowed.login !== login.toLowerCase()) forbidden();
    const host = req.headers.host?.toLowerCase() ?? '';
    if (!localHost.test(host) && !allowed.addresses.some(address => address.host === host)) forbidden();

    const origin = req.headers.origin;
    if (allowed.addresses.some(address => address.origin === origin)) return;
    if (writes.has(req.method ?? '') || (origin !== undefined && !localOrigin.test(origin))) forbidden();
  };
}
