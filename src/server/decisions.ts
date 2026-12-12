import type { IncomingMessage, ServerResponse } from 'node:http';
import { appendDecisions, listDecisions } from '../core/decision-log.ts';
import type { ForemanStore } from '../core/store.ts';
import { ForemanError } from '../core/types.ts';
import { body, send } from './http.ts';

export async function decisionRoutes(store: ForemanStore, req: IncomingMessage, res: ServerResponse, path: string, query: URLSearchParams) {
  const match = /^\/api\/projects\/([a-z0-9-]+)\/decisions$/.exec(path);
  if (!match) return false;
  const project = match[1];
  await store.getProject(project);
  if (req.method === 'GET') {
    const task = query.get('task');
    const entries = await listDecisions(store, project);
    send(res, { entries: task ? entries.filter(entry => entry.task === task) : entries });
  } else if (req.method === 'POST') {
    const { decided, why, rejected, replaces } = await body(req);
    if (typeof decided !== 'string' || !decided.trim()) throw new ForemanError('Enter what was decided.');
    if ([why, rejected, replaces].some(value => value !== undefined && typeof value !== 'string')) {
      throw new ForemanError('Enter a reason and rejected options as text, and choose an earlier decision to replace if needed.');
    }
    const entries = await appendDecisions(store, project, [{ date: new Date().toISOString(), decided, why, rejected, replaces }]);
    send(res, { entries }, 201);
  } else throw new ForemanError('Use GET to read decisions or POST to add one.', 405);
  return true;
}
