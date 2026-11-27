import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { atomicWrite } from '../core/files.ts';
import { basename } from 'node:path';
import { ForemanError, withLock } from '../core/index.ts';
import type { ForemanStore, Project, Task, TaskEvent } from '../core/index.ts';
import { readSecrets, updateSecrets } from '../core/settings.ts';
import type { JiraConnection } from '../core/settings.ts';
import { limitedBytes, httpReason } from './http.ts';
import type { Transport } from './http.ts';

type Credentials = JiraConnection;
export function adfMarkdown(node: any): string {
  if (!node) return ''; if (typeof node === 'string') return node;
  const children = () => (node.content ?? []).map(adfMarkdown).join('');
  switch (node.type) {
    case 'text': {
      let text = node.text ?? '';
      for (const mark of node.marks ?? []) {
        if (mark.type === 'link') text = `[${text}](${mark.attrs?.href ?? ''})`;
        if (mark.type === 'code') text = '`' + text + '`';
        if (mark.type === 'strong') text = `**${text}**`;
        if (mark.type === 'em') text = `_${text}_`;
      }
      return text;
    }
    case 'doc': return children().trim();
    case 'paragraph': return children() + '\n\n';
    case 'heading': return '#'.repeat(Math.min(6, Math.max(1, node.attrs?.level ?? 1))) + ' ' + children() + '\n\n';
    case 'hardBreak': return '\n';
    case 'bulletList': case 'orderedList': return (node.content ?? []).map((item: any, index: number) => {
      const lines = adfMarkdown(item).trim().split('\n');
      const prefix = node.type === 'orderedList' ? `${(node.attrs?.order ?? 1) + index}. ` : '- ';
      return prefix + lines.join('\n' + ' '.repeat(prefix.length));
    }).join('\n') + '\n\n';
    case 'listItem': return children();
    case 'codeBlock': {
      const text = (node.content ?? []).map((item: any) => item.text ?? '').join('');
      const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(m => m[0].length + 1)));
      return `${fence}${node.attrs?.language ?? ''}\n${text}\n${fence}\n\n`;
    }
    case 'blockquote': return children().trim().split('\n').map((line: string) => '> ' + line).join('\n') + '\n\n';
    case 'rule': return '---\n\n';
    case 'mention': return node.attrs?.text ?? '';
    case 'inlineCard': return node.attrs?.url ?? '';
    default: return children();
  }
}
const adfText = (text: string) => ({ version: 1, type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: text || 'Foreman finished work.' }] }] });
type Flow = { project: string; start_status?: string; done_status?: string; done_assignee?: string; done_assignee_name?: string };
/** Every Jira project linked to a Foreman project; each has its own workflow choices. */
const flows = (project: Project): Flow[] => project.jira?.project ? [project.jira, ...(project.jira.also ?? [])] : [];
const flowFor = (project: Project, key: string): Flow | undefined => flows(project).find(flow => key.toUpperCase().startsWith(flow.project.toUpperCase() + '-'));
export class Jira {
  store: ForemanStore;
  #fetch: Transport;
  #cache = new Map<string, { expires: number; issues: any[] }>();
  #status = new Map<string, { expires: number; status: string }>();
  #pending: Promise<void> = Promise.resolve();
  #started = false;
  constructor(store: ForemanStore, options: { fetch?: Transport } = {}) { this.store = store; this.#fetch = options.fetch ?? globalThis.fetch; }
  async #request(credentials: Credentials, path: string, method = 'GET', body?: unknown): Promise<any> {
    let response: Response;
    try {
      response = await this.#fetch(credentials.site + path, { method, headers: { Authorization: 'Basic ' + Buffer.from(`${credentials.email}:${credentials.token}`).toString('base64'), Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(12000), redirect: 'error' });
    } catch { throw new ForemanError('could not reach the Jira site.'); }
    if (!response.ok) { await response.body?.cancel(); throw new ForemanError(httpReason(response.status), 502, response.status >= 400 && response.status < 500 && response.status !== 408 ? 'JIRA_REJECTED' : 'JIRA_UNCERTAIN'); }
    if (response.status === 204) return {};
    try { return await response.json(); } catch { throw new ForemanError('Jira returned an unreadable response.'); }
  }
  async connect(projectId: string, input: any) {
    await this.store.getProject(projectId);
    if (typeof input?.same_as === 'string') {
      await this.store.getProject(input.same_as);
      const source = (await readSecrets(this.store)).projects?.[input.same_as]?.jira;
      if (!source) throw new ForemanError('That project has no Jira connection.', 409);
      await updateSecrets(this.store, secrets => { ((secrets.projects ??= {})[projectId] ??= {}).jira = { ...source }; });
      this.#cache.clear(); return { configured: true, site: source.site, email: source.email };
    }
    let site: URL;
    try { site = new URL(input?.site); if (site.protocol !== 'https:' || site.username || site.password || site.pathname !== '/' || site.search || site.hash) throw new Error(); }
    catch { throw new ForemanError("Jira didn't accept that: enter the HTTPS address of your Jira site."); }
    if (typeof input?.email !== 'string' || !input.email.trim() || typeof input?.token !== 'string' || !input.token.trim()) throw new ForemanError("Jira didn't accept that: enter an email and API token.");
    const credentials = { site: site.origin, email: input.email.trim(), token: input.token };
    try { await this.#request(credentials, '/rest/api/3/myself'); }
    catch (error) { throw new ForemanError("Jira didn't accept that: " + (error as Error).message); }
    await updateSecrets(this.store, secrets => { ((secrets.projects ??= {})[projectId] ??= {}).jira = credentials; }); this.#cache.clear();
    return { configured: true, site: credentials.site, email: credentials.email };
  }
  async disconnect(projectId: string) { await this.store.getProject(projectId); await updateSecrets(this.store, secrets => { if (secrets.projects?.[projectId]) delete secrets.projects[projectId].jira; }); this.#cache.clear(); return { configured: false }; }
  async #context(projectId: string) {
    const credentials = (await readSecrets(this.store)).projects?.[projectId]?.jira;
    if (!credentials) throw new ForemanError('Connect Jira in Project settings first.', 409);
    const project = await this.store.getProject(projectId);
    if (!project.jira?.project) throw new ForemanError('Link this project to a Jira project first.', 409);
    return { credentials, project };
  }
  /** The Jira projects this account can see, for choosing keys in Project settings. */
  async projects(projectId: string): Promise<{ key: string; name: string }[]> {
    const credentials = (await readSecrets(this.store)).projects?.[projectId]?.jira;
    if (!credentials) throw new ForemanError('Connect Jira in Project settings first.', 409);
    await this.store.getProject(projectId);
    const response = await this.#request(credentials, '/rest/api/3/project/search?maxResults=100&orderBy=key');
    return (response.values ?? []).map((item: any) => ({ key: String(item.key), name: String(item.name ?? '') }));
  }
  async options(projectId: string, jiraProject?: string) {
    const { credentials, project } = await this.#context(projectId);
    if (jiraProject !== undefined && !/^[A-Za-z][A-Za-z0-9_]*$/.test(jiraProject)) throw new ForemanError('Enter a Jira project key.');
    const key = encodeURIComponent(jiraProject ?? project.jira!.project);
    const [types, users] = await Promise.all([
      this.#request(credentials, `/rest/api/3/project/${key}/statuses`),
      this.#request(credentials, `/rest/api/3/user/assignable/search?project=${key}&maxResults=1000`),
    ]);
    const names = new Set<string>((types ?? []).flatMap((type: any) => (type.statuses ?? []).map((status: any) => status.name)));
    return { statuses: [...names].map(name => ({ name })), assignees: (users ?? []).map((user: any) => ({ accountId: user.accountId, name: user.displayName })) };
  }
  async tickets(projectId: string, query = '', refresh = false) {
    const { credentials, project } = await this.#context(projectId);
    const cacheKey = JSON.stringify([credentials.site, credentials.email, flows(project).map(flow => flow.project), query]);
    let cached = this.#cache.get(cacheKey);
    if (!cached || cached.expires <= Date.now() || refresh) {
      const quote = (value: string) => '"' + value.replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"';
      const jql = `project in (${flows(project).map(flow => quote(flow.project)).join(', ')}) AND statusCategory != Done${query ? ` AND text ~ ${quote(query)}` : ''} ORDER BY updated DESC`;
      const params = new URLSearchParams({ jql, maxResults: '50', fields: 'summary,status,issuetype,priority,reporter,created,updated' });
      const response = await this.#request(credentials, '/rest/api/3/search/jql?' + params);
      cached = { expires: Date.now() + 60000, issues: (response.issues ?? []).slice(0, 50) }; this.#cache.set(cacheKey, cached);
      if (this.#cache.size > 100) this.#cache.delete(this.#cache.keys().next().value!);
    }
    const tasks = await this.store.listTasks(projectId);
    return cached.issues.map(issue => ({ key: issue.key, title: issue.fields.summary, status: issue.fields.status?.name ?? '', type: issue.fields.issuetype?.name ?? '', priority: issue.fields.priority?.name ?? '', reporter: issue.fields.reporter?.displayName ?? '', created: issue.fields.created ?? '', updated: issue.fields.updated ?? '', url: credentials.site + '/browse/' + encodeURIComponent(issue.key),
      ...(tasks.find(task => task.jira_key === issue.key) ? { task_id: tasks.find(task => task.jira_key === issue.key)!.id, task_state: tasks.find(task => task.jira_key === issue.key)!.state } : {}) }));
  }
  async status(taskId: string) {
    const task = await this.store.getTask(taskId);
    if (!task.jira_key) throw new ForemanError('This task is not linked to a Jira ticket.', 409);
    const key = task.jira_key.toUpperCase();
    const { credentials, project } = await this.#context(task.project);
    const flow = flowFor(project, key);
    if (!flow) throw new ForemanError('That ticket is not in this project.', 404);
    const cacheKey = JSON.stringify([credentials.site, credentials.email, key]);
    let cached = this.#status.get(cacheKey);
    if (!cached || cached.expires <= Date.now()) {
      const issue = await this.#request(credentials, '/rest/api/3/issue/' + encodeURIComponent(key) + '?fields=status');
      cached = { expires: Date.now() + 30000, status: issue.fields?.status?.name ?? '' };
      this.#status.set(cacheKey, cached);
      if (this.#status.size > 100) this.#status.delete(this.#status.keys().next().value!);
    }
    return { key, status: cached.status, done_status: flow.done_status ?? '', url: credentials.site + '/browse/' + encodeURIComponent(key) };
  }
  /** Read one ticket for viewing inside Foreman: description, customer-visible comments, image list. */
  async ticket(projectId: string, key: string) {
    if (!/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(key)) throw new ForemanError('Choose a valid Jira ticket.');
    const { credentials, project } = await this.#context(projectId);
    if (!flowFor(project, key)) throw new ForemanError('Choose a ticket from this project.');
    const path = '/rest/api/3/issue/' + encodeURIComponent(key.toUpperCase());
    const issue = await this.#request(credentials, path);
    const page = await this.#request(credentials, path + '/comment?expand=properties&maxResults=50');
    const visible = (page.comments ?? []).filter((c: any) => c.jsdPublic === true || c.properties?.some((p: any) => p.key === 'sd.public.comment' && p.value?.internal === false));
    return {
      key: issue.key, title: issue.fields.summary, status: issue.fields.status?.name ?? '', type: issue.fields.issuetype?.name ?? '',
      reporter: issue.fields.reporter?.displayName ?? '', created: issue.fields.created, url: `${credentials.site}/browse/${issue.key}`,
      body: adfMarkdown(issue.fields.description),
      comments: visible.map((c: any) => ({ author: c.author?.displayName ?? 'Customer', t: c.created, body: adfMarkdown(c.body) })),
      images: (issue.fields.attachment ?? []).filter((a: any) => a.mimeType?.startsWith('image/')).slice(0, 10).map((a: any) => ({ id: String(a.id), name: a.filename })),
    };
  }
  /** Proxy one ticket image; the browser has no Jira sign-in. */
  async image(projectId: string, id: string): Promise<{ bytes: Buffer; type: string }> {
    if (!/^\d+$/.test(id)) throw new ForemanError('Choose a valid attachment.');
    const { credentials } = await this.#context(projectId);
    const response = await this.#fetch(`${credentials.site}/rest/api/3/attachment/content/${id}`, { headers: { Authorization: 'Basic ' + Buffer.from(`${credentials.email}:${credentials.token}`).toString('base64') }, redirect: 'follow', signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new ForemanError('That image is not available from Jira.', 404);
    const type = response.headers.get('content-type') ?? '';
    if (!type.startsWith('image/')) throw new ForemanError('That attachment is not an image.', 400);
    return { bytes: await limitedBytes(response, 15 * 1024 * 1024), type };
  }
  async importTicket(projectId: string, key: string, autoPlan = false, backlog = false): Promise<Task> {
    if (!/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(key)) throw new ForemanError('Choose a valid Jira ticket.');
    key = key.toUpperCase();
    return withLock(`${this.store.root}/jira-import/${projectId}/${key}`, async () => {
      const { credentials, project } = await this.#context(projectId);
      if (!flowFor(project, key)) throw new ForemanError('Choose a ticket from this project.');
      const existing = (await this.store.listTasks(projectId)).find(task => task.jira_key === key); if (existing) return existing;
      const path = '/rest/api/3/issue/' + encodeURIComponent(key);
      const issue = await this.#request(credentials, path);
      const comments: any[] = []; let start = 0;
      while (true) {
        const page = await this.#request(credentials, path + `/comment?expand=properties&maxResults=100&startAt=${start}`);
        const items = page.comments ?? []; comments.push(...items); start += items.length;
        if (!items.length || start >= (page.total ?? start)) break;
      }
      const visible = comments.filter(c => c.jsdPublic === true || c.properties?.some((p: any) => p.key === 'sd.public.comment' && p.value?.internal === false));
      const request = [adfMarkdown(issue.fields.description), visible.length ? '## Comments\n\n' + visible.map(c => `${c.author?.displayName ?? 'Customer'}: ${adfMarkdown(c.body)}`).join('\n\n') : ''].filter(Boolean).join('\n\n');
      const task = await this.store.createTask(projectId, { title: issue.fields.summary, request, source: 'jira', jira_key: key, backlog }, autoPlan ? task => ({ ...task, auto_plan: true }) : undefined);
      for (const image of (issue.fields.attachment ?? []).filter((a: any) => a.mimeType?.startsWith('image/')).slice(0, 10)) {
        try {
          if (image.size > 15 * 1024 * 1024) throw new Error();
          const url = new URL(image.content);
          if (url.origin !== credentials.site) throw new Error();
          const response = await this.#fetch(url.href, { headers: { Authorization: 'Basic ' + Buffer.from(`${credentials.email}:${credentials.token}`).toString('base64') }, signal: AbortSignal.timeout(30000) });
          const bytes = await limitedBytes(response, 15 * 1024 * 1024);
          const name = `${image.id}-${basename(image.filename).replace(/[^a-zA-Z0-9._-]/g, '_')}`.slice(0, 180);
          await this.store.writeAttachment(task.id, { name, base64: bytes.toString('base64') }, 15 * 1024 * 1024);
        } catch { await this.store.appendEvent(task.id, { t: new Date().toISOString(), type: 'jira-attachment', text: 'Could not import a Jira image; it was unavailable or larger than 15 MB.', data: {} }); }
      }
      return this.store.getTask(task.id);
    });
  }
  /** Owner marks a ticket as already implemented: the same "complete" changes, without a task. */
  async markDone(projectId: string, key: string, build?: string) {
    const { project, credentials } = await this.#owner(projectId);
    const jira = flowFor(project, key);
    if (!jira) throw new ForemanError('That ticket is not in this project.', 404);
    if (!jira.done_status && !jira.done_assignee) throw new ForemanError('Choose what Foreman changes on a finished ticket in Project settings first.', 409);
    const story = (await this.store.listTasks(projectId)).find(task =>
      task.feature && task.state !== 'cancelled' && task.jira_key?.toUpperCase() === key.toUpperCase());
    if (story) {
      await this.syncDone(story.id, build);
      return { key };
    }
    await this.#done(project, credentials, key, build?.trim() ?? '');
    return { key };
  }
  async #done(project: Project, credentials: Credentials, key: string, build: string) {
    const flow = flowFor(project, key);
    if (!flow) throw new ForemanError('That ticket is not in this project.', 404);
    const ticket = createHash('sha256').update(credentials.site + '/' + key.toUpperCase()).digest('hex');
    return withLock(`${this.store.root}/jira-done/${ticket}`, async () => {
      const file = await this.store.path('jira-done', ticket + '.json');
      let builds: Record<string, { transition?: boolean; assignee?: boolean; note?: boolean | 'pending' }> = Object.create(null);
      try { builds = Object.assign(Object.create(null), JSON.parse(await readFile(file, 'utf8'))); } catch (error: any) { if (error.code !== 'ENOENT') throw error; }
      const completed = builds[build] ??= {};
      const path = '/rest/api/3/issue/' + encodeURIComponent(key), failed: string[] = [];
      const steps: Record<string, { result: 'done' | 'already' | 'failed'; reason?: string }> = {};
      const step = async (name: 'transition' | 'assignee' | 'note', write: () => Promise<unknown>) => {
        if (completed[name] === true) { steps[name] = { result: 'already' }; return; }
        try {
          const result = await write();
          completed[name] = true; await atomicWrite(file, JSON.stringify(builds, null, 2));
          steps[name] = { result: result === 'already' ? 'already' : 'done' };
        } catch (error) {
          const reason = (error as Error).message;
          steps[name] = { result: 'failed', reason }; failed.push(reason);
        }
      };
      if (flow.done_status) await step('transition', async () => {
        const response = await this.#request(credentials, path + '/transitions');
        const next = response.transitions?.find((item: any) => item.to?.name === flow.done_status);
        if (next) await this.#request(credentials, path + '/transitions', 'POST', { transition: { id: next.id } });
        else if ((await this.#request(credentials, path + '?fields=status')).fields?.status?.name !== flow.done_status) throw new Error(`The status ${flow.done_status} is unavailable.`);
        else return 'already';
      });
      if (flow.done_assignee) await step('assignee', () => this.#request(credentials, path + '/assignee', 'PUT', { accountId: flow.done_assignee }));
      if (build) await step('note', async () => {
        const text = `Resolved in build ${build}.`;
        // Also reconcile a POST that reached Jira just before a restart or a lost response.
        let start = 0;
        while (true) {
          const page = await this.#request(credentials, path + `/comment?expand=properties&maxResults=100&startAt=${start}`);
          const comments = page.comments ?? [];
          if (comments.some((note: any) => adfMarkdown(note.body) === text && (note.jsdPublic === false || note.properties?.some((p: any) => p.key === 'sd.public.comment' && p.value?.internal === true)))) return 'already';
          start += comments.length;
          if (!comments.length || start >= (page.total ?? start)) break;
        }
        if (completed.note === 'pending') throw new Error('The build note may already have reached Jira. Foreman will check again without posting a second note.');
        completed.note = 'pending'; await atomicWrite(file, JSON.stringify(builds, null, 2));
        try { await this.#request(credentials, path + '/comment', 'POST', { body: adfText(text), properties: [{ key: 'sd.public.comment', value: { internal: true } }] }); }
        catch (error) {
          if ((error as ForemanError).code === 'JIRA_REJECTED') { delete completed.note; await atomicWrite(file, JSON.stringify(builds, null, 2)); }
          throw error;
        }
      });
      this.#cache.clear();
      this.#status.clear();
      if (failed.length) throw Object.assign(new ForemanError(`Jira update pending for ${key}: ${failed.join(' ')}`, 502), { steps });
      return steps;
    });
  }
  async #owner(projectId: string) {
    const credentials = (await readSecrets(this.store)).projects?.[projectId]?.jira;
    if (!credentials) throw new ForemanError('Connect Jira in Project settings first.', 409);
    const project = await this.store.getProject(projectId);
    if (!project.jira?.project) throw new ForemanError('Link this project to a Jira project first.', 409);
    return { project, credentials };
  }
  /** Owner asks to apply the "complete" Jira changes to a finished task now (e.g. it finished before Jira was linked). */
  async syncDone(taskId: string, build?: string): Promise<Task> {
    let task = await this.store.getTask(taskId);
    if (task.state !== 'done' || !task.jira_key) throw new ForemanError('Only a finished task that is linked to a Jira ticket can update Jira.', 409);
    if (task.feature && (!task.build || build?.trim() && build.trim() !== task.build)) {
      throw new ForemanError('This story can update Jira only for the base build that included it.', 409);
    }
    if (build?.trim()) task = await this.store.updateTask(taskId, t => ({ ...t, build: build.trim() }));
    try {
      const { project, credentials } = await this.#context(task.project);
      const steps = await this.#done(project, credentials, task.jira_key!, task.build ?? '');
      await this.store.updateTask(taskId, t => { delete t.jira_pending; return t; });
      await this.store.appendEvent(taskId, { t: new Date().toISOString(), type: 'jira-updated', text: `Updated ${task.jira_key} in Jira.`, data: { build: task.build ?? '', steps } });
    } catch (error) {
      const reason = (error as Error).message;
      await this.store.updateTask(taskId, t => ({ ...t, jira_pending: { build: task.build ?? '', reason } }));
      await this.store.appendEvent(taskId, { t: new Date().toISOString(), type: 'jira-error', text: "Couldn't update Jira: " + reason, data: { build: task.build ?? '', steps: (error as any).steps } });
      throw new ForemanError(reason, 502);
    }
    return this.store.getTask(taskId);
  }
  start() { if (this.#started) return; this.#started = true; this.store.changes.on('transition', this.#changed); }
  stop() { this.#started = false; this.store.changes.off('transition', this.#changed); }
  idle() { return this.#pending; }
  #changed = (task: Task, event: TaskEvent) => {
    this.#pending = this.#pending.then(() => this.#sync(task, event)).catch(async () => {
      await this.store.appendEvent(task.id, { t: new Date().toISOString(), type: 'jira-error', text: "Couldn't update Jira: the connection was unavailable.", data: {} }).catch(() => {});
    });
  };
  async #sync(task: Task, event: TaskEvent) {
    if (!task.jira_key || !['running', 'done'].includes(task.state) || event.data.from === task.state) return;
    if (task.feature && task.state === 'done') return;
    if (task.state === 'running') {
      if ((await this.store.readEvents(task.id)).some(e => e.type === 'jira-started')) return;
      await this.store.appendEvent(task.id, { t: new Date().toISOString(), type: 'jira-started', text: 'Recorded the first start for Jira.', data: {} });
    }
    const project = await this.store.getProject(task.project), credentials = (await readSecrets(this.store)).projects?.[task.project]?.jira;
    const flow = flowFor(project, task.jira_key);
    if (!credentials || !flow) return;
    if (!task.reverts && task.state === 'done' && project.release?.trim() && !task.build) return; // updated when its release is cut
    if (!task.reverts && task.state === 'done') { await this.syncDone(task.id); return; }
    const path = '/rest/api/3/issue/' + encodeURIComponent(task.jira_key);
    const attempt = async (write: () => Promise<unknown>) => {
      try { await write(); }
      catch { await this.store.appendEvent(task.id, { t: new Date().toISOString(), type: 'jira-error', text: "Couldn't update Jira: the requested change was unavailable.", data: {} }); }
    };
    const status = flow.start_status;
    if (status) await attempt(async () => {
      const response = await this.#request(credentials, path + '/transitions');
      const next = response.transitions?.find((item: any) => item.to?.name === status);
      if (!next) throw new Error('Status unavailable');
      await this.#request(credentials, path + '/transitions', 'POST', { transition: { id: next.id } });
    });
  }
}
