import { projectContext, readSkill } from '../core/context.ts';
import { listProposals, decideProposal, editSkill, enableSkill, propose, requestImprovement } from '../core/proposals.ts';
import { Telegram } from '../integrations/telegram.ts';
import { Jira } from '../integrations/jira.ts';
import { repoCheck } from '../core/repositories.ts';
import { publicSettings, updatePublicSettings } from '../core/settings.ts';
import { createServer as httpServer } from 'node:http';
import type { IncomingMessage, ServerResponse, Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { ForemanError, ownerActions } from '../core/index.ts';
import type { ForemanStore, Action } from '../core/index.ts';
import { send, body, guardHost, staticFile, contentType } from './http.ts';
import { LiveStream } from './stream.ts';
import { taskDiff } from './diff.ts';

export function createServer(store: ForemanStore, options: { uiDir?: string; jira?: Jira; telegram?: Telegram } = {}): Server {
  const jira = options.jira ?? new Jira(store);
  const telegram = options.telegram ?? new Telegram(store, jira);
  const uiDir = options.uiDir || fileURLToPath(new URL('../ui/', import.meta.url));
  const stream = new LiveStream(store);
  async function route(req: IncomingMessage, res: ServerResponse) {
    guardHost(req);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    let url: URL; let path: string;
    try { url = new URL(req.url || '/', 'http://127.0.0.1'); path = decodeURIComponent(url.pathname); }
    catch { throw new ForemanError('Use a valid URL.'); }
    const method = req.method || 'GET';
    if (!path.startsWith('/api/') && path !== '/api') {
      if (method !== 'GET' && method !== 'HEAD') throw new ForemanError('Use GET to read this page.', 405);
      return staticFile(res, uiDir, path, method === 'HEAD');
    }
    if (method === 'GET' && path === '/api/stream') return stream.connect(res);
    if (method === 'GET' && path === '/api/overview') return send(res, await store.overview());
    if (method === 'GET' && path === '/api/projects') return send(res, { projects: await store.listProjects() });
    if (path === '/api/repo-check' && method === 'POST') return send(res, await repoCheck((await body(req)).path));
    if (path === '/api/projects' && method === 'POST') return send(res, { project: await store.saveProject(await body(req)) }, 201);
    if (path === '/api/settings' && method === 'GET') return send(res, await publicSettings(store));
    if (path === '/api/settings' && method === 'PUT') return send(res, await updatePublicSettings(store, await body(req)));
    if (path === '/api/settings/telegram' && method === 'PUT') return send(res, await telegram.connect(await body(req)));
    if (path === '/api/settings/telegram' && method === 'DELETE') return send(res, await telegram.disconnect());
    if (path === '/api/settings/jira' && method === 'PUT') return send(res, await jira.connect(await body(req)));
    if (path === '/api/settings/jira' && method === 'DELETE') return send(res, await jira.disconnect());
    let match: RegExpMatchArray | null;
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/context$/)) && method === 'GET') return send(res, await projectContext(store, match[1]));
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/skills\/([^/]+)$/))) {
      if (method === 'GET') return send(res, await readSkill(store, await store.getProject(match[1]), match[2]));
      if (method === 'PUT') return send(res, await editSkill(store, match[1], match[2], (await body(req)).content));
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/skills\/([^/]+)\/enabled$/)) && method === 'POST') return send(res, await enableSkill(store, match[1], match[2], (await body(req)).enabled));
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/rules$/)) && method === 'PUT') return send(res, { proposal: await propose(store, match[1], { kind: 'rule-add', title: 'Update project rules', why: 'Owner edit.', after: (await body(req)).managed }) });
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/proposals$/)) && method === 'GET') return send(res, { proposals: await listProposals(store, match[1]) });
    if ((match = path.match(/^\/api\/proposals\/([^/]+)\/(approve|reject)$/)) && method === 'POST') { await body(req); return send(res, { proposal: await decideProposal(store, match[1], match[2] === 'approve') }); }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/improve$/)) && method === 'POST') { await body(req); return send(res, await requestImprovement(store, match[1])); }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/jira\/options$/)) && method === 'GET') return send(res, await jira.options(match[1]));
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/jira\/tickets$/)) && method === 'GET') return send(res, { tickets: await jira.tickets(match[1], url.searchParams.get('q') ?? '', url.searchParams.get('refresh') === '1') });
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/jira\/tickets\/([^/]+)\/import$/)) && method === 'POST') return send(res, { task: await jira.importTicket(match[1], match[2]) }, 201);
    if ((match = path.match(/^\/api\/projects\/([^/]+)$/)) && method === 'PUT') {
      const input = await body(req), previous = await store.getProject(match[1]);
      const proposal = input.rules !== undefined && input.rules !== previous.rules ? await propose(store, match[1], { kind: 'rule-add', title: 'Update project rules', why: 'Owner edit.', after: input.rules }) : undefined;
      delete input.rules;
      return send(res, { project: await store.saveProject(input, match[1]), ...(proposal ? { proposal } : {}) });
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)$/)) && method === 'GET') {
      const project = await store.getProject(match[1]); return send(res, { project, tasks: await store.listTasks(project.id) });
    }
    if ((match = path.match(/^\/api\/projects\/([^/]+)\/tasks$/)) && method === 'POST') {
      const input = await body(req);
      return send(res, { task: await store.createTask(match[1], { title: input.title, request: input.request ?? '', attachments: input.attachments, jira_key: input.jira_key }) }, 201);
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)$/)) && method === 'GET') {
      const task = await store.getTask(match[1]); const [events, runs] = await Promise.all([store.readEvents(task.id), store.readRuns(task.id)]);
      return send(res, { task, events, runs });
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/actions\/([^/]+)$/)) && method === 'POST') {
      if (!(ownerActions as readonly string[]).includes(match[2])) throw new ForemanError('Choose one of the actions offered for this task.');
      const input = await body(req);
      const result = await store.transition(match[1], match[2] as Action, match[2] === 'answer' ? undefined : input.note, undefined, { build: input.build, answers: input.answers });
      if (!result.ok) throw new ForemanError(result.error.message, 409, result.error.code);
      return send(res, { task: result.task });
    }
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/diff$/)) && method === 'GET') return send(res, { diff: await taskDiff(store, await store.getTask(match[1])) });
    if ((match = path.match(/^\/api\/tasks\/([^/]+)\/attachments\/([^/]+)$/)) && method === 'GET') {
      const bytes = await store.readAttachment(match[1], match[2]);
      res.writeHead(200, { 'Content-Type': contentType(match[2]), 'Content-Length': bytes.length, 'Cache-Control': 'no-cache',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(match[2])}` });
      return res.end(bytes);
    }
    if ((match = path.match(/^\/api\/notes\/([^/]+)$/)) && method === 'GET') return send(res, { notes: await store.listNotes(match[1]) });
    if ((match = path.match(/^\/api\/notes\/([^/]+)\/([^/]+)$/))) {
      if (method === 'GET') return send(res, await store.readNote(match[1], match[2]));
      if (method === 'PUT') { const input = await body(req); return send(res, await store.writeNote(match[1], match[2], input.content)); }
    }
    if (path === '/api/usage' && method === 'GET') {
      const usage = await store.readUsage({ project: url.searchParams.get('project') || undefined, from: url.searchParams.get('from') || undefined, to: url.searchParams.get('to') || undefined });
      return send(res, { usage, totals: usage.reduce((total, line) => ({ runs: total.runs + 1, input: total.input + line.tokens.input, cached: total.cached + line.tokens.cached, output: total.output + line.tokens.output }), { runs: 0, input: 0, cached: 0, output: 0 }) });
    }
    const known = /^\/api\/(?:overview|projects(?:\/[^/]+(?:\/tasks)?)?|tasks\/[^/]+(?:\/actions\/[^/]+|\/diff|\/attachments\/[^/]+)?|notes\/[^/]+(?:\/[^/]+)?|usage|stream)$/.test(path);
    throw new ForemanError(known ? 'That request method is not supported here.' : 'That API endpoint could not be found.', known ? 405 : 404);
  }
  const server = httpServer((req, res) => {
    void route(req, res).catch(error => {
      if (res.headersSent) { res.destroy(); return; }
      const expected = error instanceof ForemanError;
      send(res, { error: expected ? error.message : 'Foreman could not complete that request.' }, expected ? error.status : 500);
    });
  });
  server.on('close', () => stream.close());
  return server;
}
