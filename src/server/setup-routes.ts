import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Models } from '../core/models.ts';
import type { ForemanStore } from '../core/store.ts';
import { ForemanError } from '../core/types.ts';
import { setupStatus } from './first-run.ts';
import { body, send } from './http.ts';
import type { LoginItem } from './login-item.ts';
import type { SelfUpdate } from './self-update.ts';
import { fromThisMac, loginNode, SetupFix, signIn } from './setup-fix.ts';

type Host = { idle(setup: boolean): Promise<boolean>; reserve(): void; release(paused: boolean): void; update: SelfUpdate['options'] };
function requireMac(req: IncomingMessage) {
  if (!fromThisMac(req)) throw new ForemanError('Open setup on this Mac to do that.', 403);
}

export function setupRoutes(store: ForemanStore, loginItem: LoginItem, models: Models, host: Host) {
  const setupFix = new SetupFix();
  return {
    async status(req: IncomingMessage, res: ServerResponse, url: URL) {
      const brief = url.searchParams.has('finished'), local = fromThisMac(req);
      const refresh = local && url.searchParams.get('agents') === '1';
      if (!brief && (await store.readSettings()).coding_default_pending) await models.get(refresh);
      const status = await setupStatus(store, loginItem, brief, refresh, local);
      if (brief || !status.mac) return send(res, status);
      if (!local) return send(res, { ...status, local });
      const target = setupFix.restartTarget(), node = loginNode(loginItem.home);
      const hasLogin = status.login?.installed || status.login?.active;
      const login = !hasLogin ? 'none' : setupFix.loginCurrent(node) && !loginItem.needsReload ? 'current' : 'old';
      const loginTarget = target && (!status.mac.nodeReady || login === 'old') ? setupFix.loginTarget() : '';
      const restart = loginTarget ? { target, node: loginTarget, login } : undefined;
      return send(res, { ...status, local, mac: { ...status.mac, path: process.execPath },
        login: status.login && { ...status.login, node }, restart });
    },
    fix(req: IncomingMessage, res: ServerResponse) {
      if (req.method === 'POST') return setupFix.request(req).then(job => send(res, job));
      return send(res, fromThisMac(req) ? setupFix.job : null);
    },
    async signIn(req: IncomingMessage, res: ServerResponse) {
      requireMac(req);
      const { agent } = await body(req);
      await signIn(agent, await store.path('cache', 'setup'));
      send(res, { ok: true });
    },
    async restart(req: IncomingMessage, res: ServerResponse) {
      requireMac(req);
      const target = setupFix.restartTarget();
      if (!target) throw new ForemanError('Update Node first.', 409);
      if (target === process.execPath) throw new ForemanError('Foreman is already using this Node.', 409);
      host.reserve();
      let paused = false;
      try {
        paused = await host.idle(true);
        if (!paused || setupFix.job?.state === 'running') throw new ForemanError('Wait until nothing is running, then restart.', 409);
        const managed = await host.update.launchd?.();
        if (managed && (loginItem.needsReload || !setupFix.loginCurrent(loginNode(loginItem.home)))) throw new ForemanError('Choose Start at login with the new Node first.', 409);
        if (!managed && !host.update.reexec) throw new ForemanError('Restart Foreman from Terminal to use the new Node.', 409);
        send(res, { ok: true });
        if (managed) host.update.exit?.(false);
        else host.update.exit?.(true, target);
      } catch (error) { host.release(paused); throw error; }
    },
    async login(req: IncomingMessage, res: ServerResponse) {
      const { enabled, node, setup } = await body(req);
      if (setup || node !== undefined) requireMac(req);
      if (typeof enabled !== 'boolean') throw new ForemanError('Choose whether to start Foreman when you log in.');
      if (node !== undefined && (!enabled || !node || node !== setupFix.restartTarget())) throw new ForemanError('Update Node first.');
      host.reserve();
      let paused = false;
      try {
        if (enabled) {
          const fromSetup = Boolean(setup || node);
          paused = await host.idle(fromSetup);
          if (!paused || fromSetup && setupFix.job?.state === 'running') throw new ForemanError('Wait until nothing is running, then turn this on.', 409);
        }
        const loginTarget = node === undefined ? undefined : setupFix.loginTarget();
        if (loginTarget === '') throw new ForemanError('Update Node first.');
        const { stop, reload, ...result } = await loginItem.change(enabled, loginTarget);
        if (stop) res.once('finish', () => loginItem.afterResponse(enabled, reload, () => host.release(paused)));
        else host.release(paused);
        send(res, result);
      } catch (error) { host.release(paused); throw error; }
    },
  };
}
