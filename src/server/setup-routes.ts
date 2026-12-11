import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ForemanStore } from '../core/store.ts';
import { setupStatus } from './first-run.ts';
import { send } from './http.ts';
import type { LoginItem } from './login-item.ts';
import { fromThisMac, SetupFix } from './setup-fix.ts';

export function setupRoutes(store: ForemanStore, loginItem: LoginItem) {
  const setupFix = new SetupFix();
  return {
    status(req: IncomingMessage, res: ServerResponse, url: URL) {
      const brief = url.searchParams.has('finished');
      return setupStatus(store, loginItem, brief).then(status => send(res, brief ? status : { ...status, local: fromThisMac(req) }));
    },
    fix(req: IncomingMessage, res: ServerResponse) {
      if (req.method === 'POST') return setupFix.request(req).then(job => send(res, job));
      return send(res, fromThisMac(req) ? setupFix.job : null);
    },
  };
}
