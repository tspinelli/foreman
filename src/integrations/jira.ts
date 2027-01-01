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
const adfText = (text: string) => ({
  version: 1, type: 'doc', content: [{ type: 'paragraph', content: text.split('\n').flatMap((line, index) => [
    ...(index ? [{ type: 'hardBreak' }] : []), ...(line ? [{ type: 'text', text: line }] : []),
  ]) }],
});
type Flow = { project: string; start_status?: string; done_status?: string; done_assignee?: string; done_assignee_name?: string };
const finalAssignee = (flow: Flow) => flow.done_assignee
  ? { accountId: flow.done_assignee, name: flow.done_assignee_name || 'the configured final assignee' } : undefined;
/** Every Jira project linked to a Foreman project; each has its own workflow choices. */
const flows = (project: Project): Flow[] => project.jira?.project ? [project.jira, ...(project.jira.also ?? [])] : [];
const flowFor = (project: Project, key: string): Flow | undefined => flows(project).find(flow => key.toUpperCase().startsWith(flow.project.toUpperCase() + '-'));
const ticketTasks = (tasks: Task[], key: string) => tasks.filter(task => task.jira_key?.toUpperCase() === key)
  .sort((a, b) => b.created.localeCompare(a.created) || b.id.localeCompare(a.id));
const unfinished = (task: Task) => task.state !== 'done' && task.state !== 'cancelled';
function canWorkAgain(tasks: Task[], status: any, flow?: Flow) {
  const name = status?.name?.toLowerCase();
  return tasks.length > 0 && !tasks.some(unfinished) && Boolean(name) &&
    name !== flow?.start_status?.toLowerCase() && name !== flow?.done_status?.toLowerCase() &&
    (status.statusCategory?.key ?? status.statusCategory?.name ?? name).toLowerCase() !== 'done';
}
const ticketRecord = (credentials: Credentials, key: string) => createHash('sha256').update(credentials.site + '/' + key.toUpperCase()).digest('hex');
type DoneRecord = { transition?: boolean; assignee?: boolean; note?: boolean | 'pending'; open_note?: boolean | 'pending'; moved?: string };
type DoneStep = { result: 'done' | 'already' | 'left' | 'failed'; status?: string; reason?: string; confirmed?: boolean };
type DoneSteps = Partial<Record<'transition' | 'assignee' | 'note', DoneStep>>;

function jiraStepText(name: string, step: DoneStep): string {
  if (name === 'transition') {
    if (step.result === 'done') return `moved to ${step.status}`;
    if (step.result === 'already') return `already ${step.status} in Jira`;
    if (step.result === 'left') return step.confirmed ? `left at ${step.status} (${step.reason})` : step.reason!;
    return `could not move to ${step.status}: ${step.reason}`;
  }
  if (name === 'assignee') {
    if (step.result === 'done') return `assigned to ${step.status}`;
    if (step.result === 'already') return `already assigned to ${step.status} in Jira`;
    if (step.result === 'left') return step.reason!;
    return `could not assign to ${step.status}: ${step.reason}`;
  }
  if (step.result === 'done') return 'added the internal build note';
  if (step.result === 'already') return 'the internal build note was already in Jira';
  return `could not add the internal build note: ${step.reason}`;
}

export function jiraOutcome(key: string, steps: DoneSteps): string {
  const entries = Object.entries(steps);
  const intro = entries.some(([, step]) => step.result === 'done') ? `Updated ${key} in Jira` : `Nothing changed in ${key} in Jira`;
  if (!entries.length) return intro + '. No Jira updates were configured for this run.';
  const details = entries.map(([name, step], index) => {
    const text = jiraStepText(name, step).replace(/\.$/, '');
    return index === 0 ? text : text.charAt(0).toUpperCase() + text.slice(1);
  });
  return intro + ': ' + details.join('. ') + '.';
}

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
    return Promise.all(cached.issues.map(async issue => {
      const linked = ticketTasks(tasks, issue.key);
      const task = linked[0], flow = flowFor(project, issue.key);
      const facts = task?.state === 'done' && (!task.feature || task.jira_keep_open) && !task.undone && !task.reverts
        ? await this.#doneFacts(credentials, project, task, issue.key) : undefined;
      return { key: issue.key, title: issue.fields.summary, status: issue.fields.status?.name ?? '', type: issue.fields.issuetype?.name ?? '', priority: issue.fields.priority?.name ?? '', reporter: issue.fields.reporter?.displayName ?? '', created: issue.fields.created ?? '', updated: issue.fields.updated ?? '', url: credentials.site + '/browse/' + encodeURIComponent(issue.key),
        done_status: flow?.done_status ?? '', can_work_again: canWorkAgain(linked, issue.fields.status, flow),
        ...(task ? { task_id: task.id, task_state: task.state, task_build: task.build, task_pending: facts ? task.jira_pending?.reason : undefined,
          task_moved: facts?.moved, task_waiting: facts?.waiting, task_keep_open: facts?.keep_open } : {}) };
    }));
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
    const assignee = finalAssignee(flow);
    return { key, status: cached.status, done_status: flow.done_status ?? '', url: credentials.site + '/browse/' + encodeURIComponent(key),
      ...(assignee ? { done_assignee: assignee.accountId, done_assignee_name: assignee.name } : {}),
      ...await this.#doneFacts(credentials, project, task, key) };
  }
  async setKeepOpen(taskId: string, keepOpen: unknown) {
    if (typeof keepOpen !== 'boolean') throw new ForemanError('Choose whether to keep the Jira ticket open.');
    return this.store.updateTask(taskId, async task => {
      if (!task.jira_key) throw new ForemanError('This task is not linked to a Jira ticket.', 409);
      if (task.state === 'cancelled' || task.unlanded || task.undone) throw new ForemanError('This task can no longer change its Jira release choice.', 409);
      if (task.state === 'done') {
        const project = await this.store.getProject(task.project);
        if (!project.release?.trim()) throw new ForemanError('This project updates Jira at landing. This task has already landed.', 409);
        if (task.build || task.jira_released) throw new ForemanError('This task has already gone out in a release.', 409);
      }
      if (keepOpen) task.jira_keep_open = true;
      else delete task.jira_keep_open;
      return task;
    });
  }
  async #assign(credentials: Credentials, path: string, accountId: string) {
    await this.#request(credentials, path + '/assignee', 'PUT', { accountId });
  }
  async #comment(credentials: Credentials, path: string, text: string, internal: boolean) {
    await this.#request(credentials, path + '/comment', 'POST', {
      body: adfText(text), properties: [{ key: 'sd.public.comment', value: { internal } }],
    });
  }
  async addNote(taskId: string, input: { text?: unknown; public?: unknown; assign?: unknown }) {
    const task = await this.store.getTask(taskId);
    if (!task.jira_key) throw new ForemanError('This task is not linked to a Jira ticket.', 409);
    if (typeof input.text !== 'string' || !input.text.trim() ||
        (input.public !== undefined && typeof input.public !== 'boolean')) {
      throw new ForemanError('Enter a note and choose who can see it.');
    }
    const key = task.jira_key.toUpperCase(), path = '/rest/api/3/issue/' + encodeURIComponent(key);
    const note = input.text.replace(/\r\n?/g, '\n'), internal = input.public !== true;
    const record = (type: string, text: string) => this.store.appendEvent(taskId, {
      t: new Date().toISOString(), type, text, data: { note, internal },
    });
    let assigned = '';
    try {
      const { credentials, project } = await this.#context(task.project);
      const flow = flowFor(project, key);
      if (!flow) throw new ForemanError('That ticket is not in this project.', 404);
      if (input.assign !== undefined && input.assign !== false) {
        const assignee = finalAssignee(flow);
        const preview = input.assign as { accountId?: unknown; name?: unknown } | null;
        if (!assignee || preview?.accountId !== assignee.accountId || preview?.name !== assignee.name) {
          throw new ForemanError('The final assignee changed. Review the refreshed Jira preview before sending again.', 409);
        }
        const { accountId, name } = assignee;
        try { await this.#assign(credentials, path, accountId); }
        catch (error) { throw new ForemanError(`Could not assign ${key} to ${name}: ${(error as Error).message} No note was sent. Check the assignee before trying again.`, 502); }
        assigned = `Assigned ${key} to ${name}. `;
      }
      try { await this.#comment(credentials, path, note, internal); }
      catch (error) {
        const reason = (error as Error).message;
        throw new ForemanError(assigned + ((error as ForemanError).code === 'JIRA_REJECTED'
          ? `Jira rejected the note: ${reason} Check the ticket settings and try again.`
          : `The note may have arrived (${reason.replace(/\.$/, '')}). Check ${key} in Jira before sending again.`), 502);
      }
    } catch (error) {
      await record('jira-note-error', (error as Error).message);
      throw error;
    } finally {
      this.#cache.clear();
    }
    const text = assigned + (internal ? `Added an internal note to ${key}.` : `Sent a reply the reporter can see on ${key}.`);
    await record('jira-note-sent', text);
    return { text };
  }
  async #ticketText(credentials: Credentials, key: string, linked: Task[], flow: Flow) {
    const path = '/rest/api/3/issue/' + encodeURIComponent(key);
    const issue = await this.#request(credentials, path);
    const comments: any[] = []; let start = 0;
    while (true) {
      const page = await this.#request(credentials, path + `/comment?expand=properties&maxResults=100&startAt=${start}`);
      const items = page.comments ?? []; comments.push(...items); start += items.length;
      if (!items.length || start >= (page.total ?? start)) break;
    }
    const visible = comments.filter(c => c.jsdPublic === true || c.properties?.some((p: any) => p.key === 'sd.public.comment' && p.value?.internal === false));
    const again = canWorkAgain(linked, issue.fields.status, flow);
    let landed = 0;
    if (again && visible.length) {
      for (const task of linked) {
        if (task.state !== 'done' || task.unlanded) continue;
        // Release updates can change the task's timestamp long after the fix landed.
        const done = (await this.store.readEvents(task.id)).findLast(e => e.type === 'done' || e.data.to === 'done');
        if (done?.data.action && done.data.action !== 'landed') continue;
        landed = Math.max(landed, Date.parse(done?.t ?? task.updated));
      }
    }
    const recent = (c: any) => landed > 0 && Date.parse(c.created) > landed;
    const newer = visible.filter(recent).sort((a, b) => Date.parse(b.created) - Date.parse(a.created));
    const earlier = visible.filter(c => !recent(c));
    const render = (c: any) => `${c.author?.displayName ?? 'Customer'}: ${adfMarkdown(c.body)}`;
    const original = [adfMarkdown(issue.fields.description), earlier.length ? '## Comments\n\n' + earlier.map(render).join('\n\n') : ''].filter(Boolean).join('\n\n');
    const request = newer.length ? `New since the last fix\n\n${newer.map(render).join('\n\n')}\n\nAlready done earlier\n\n${original}` : original;
    return { issue, visible, request, again };
  }
  /** Read one ticket for viewing inside Foreman: description, customer-visible comments, image list. */
  async ticket(projectId: string, key: string) {
    if (!/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(key)) throw new ForemanError('Choose a valid Jira ticket.');
    const { credentials, project } = await this.#context(projectId);
    const flow = flowFor(project, key);
    if (!flow) throw new ForemanError('Choose a ticket from this project.');
    key = key.toUpperCase();
    const linked = ticketTasks(await this.store.listTaskRecordsForDisplay(projectId), key);
    const { issue, visible, request } = await this.#ticketText(credentials, key, linked, flow);
    return {
      request,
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
  async importTicket(projectId: string, key: string, autoPlan = false, backlog = false, edits: { title?: string; request?: string; note?: string } = {}): Promise<Task> {
    if (!/^[A-Za-z][A-Za-z0-9_]*-\d+$/.test(key)) throw new ForemanError('Choose a valid Jira ticket.');
    key = key.toUpperCase();
    return withLock(`${this.store.root}/jira-import/${projectId}/${key}`, async () => {
      const { credentials, project } = await this.#context(projectId);
      const flow = flowFor(project, key);
      if (!flow) throw new ForemanError('Choose a ticket from this project.');
      const linked = ticketTasks(await this.store.listTasks(projectId), key);
      const active = linked.find(unfinished);
      const ticket = active ? undefined : await this.#ticketText(credentials, key, linked, flow);
      if (!ticket || (linked.length && !ticket.again)) {
        if (edits.title !== undefined || edits.request !== undefined || edits.note !== undefined) {
          throw new ForemanError('This ticket already has a task. Your draft was not applied. Refresh Jira to see the task.', 409);
        }
        return active ?? linked[0];
      }
      const { issue, request } = ticket;
      const attachments: { name: string; base64: string }[] = [];
      let failed = 0;
      for (const image of (issue.fields.attachment ?? []).filter((a: any) => a.mimeType?.startsWith('image/')).slice(0, 10)) {
        try {
          if (image.size > 15 * 1024 * 1024) throw new Error();
          const url = new URL(image.content);
          if (url.origin !== credentials.site) throw new Error();
          const response = await this.#fetch(url.href, { headers: { Authorization: 'Basic ' + Buffer.from(`${credentials.email}:${credentials.token}`).toString('base64') }, signal: AbortSignal.timeout(30000) });
          const bytes = await limitedBytes(response, 15 * 1024 * 1024);
          const name = `${image.id}-${basename(image.filename).replace(/[^a-zA-Z0-9._-]/g, '_')}`.slice(0, 180);
          attachments.push({ name, base64: bytes.toString('base64') });
        } catch { failed++; }
      }
      const task = await this.store.createTask(projectId, {
        title: edits.title ?? issue.fields.summary, request: edits.request ?? request, attachments, source: 'jira', jira_key: key, backlog,
      }, task => ({ ...task, owner_notes: edits.note ?? '', ...(autoPlan ? { auto_plan: true } : {}) }));
      for (let i = 0; i < failed; i++) await this.store.appendEvent(task.id, { t: new Date().toISOString(), type: 'jira-attachment', text: 'Could not import a Jira image; it was unavailable or larger than 15 MB.', data: {} });
      return this.store.getTask(task.id);
    });
  }
  /** Owner marks a ticket as already implemented: the same "complete" changes, without a task. */
  async markDone(projectId: string, key: string, build?: string) {
    const { project, credentials } = await this.#context(projectId);
    const jira = flowFor(project, key);
    if (!jira) throw new ForemanError('That ticket is not in this project.', 404);
    if (!jira.done_status && !jira.done_assignee) throw new ForemanError('Choose what Foreman changes on a finished ticket in Project settings first.', 409);
    const story = (await this.store.listTasks(projectId)).find(task =>
      task.feature && task.state !== 'cancelled' && task.jira_key?.toUpperCase() === key.toUpperCase());
    if (story) {
      const { text } = await this.#syncDone(story.id, build, true);
      return { key, text };
    }
    const steps = await this.#done(project, credentials, key, build?.trim() ?? '', true);
    return { key, text: jiraOutcome(key, steps) };
  }
  async #record(credentials: Credentials, key: string) {
    const file = await this.store.path('jira-done', ticketRecord(credentials, key) + '.json');
    const builds: Record<string, DoneRecord> = Object.create(null);
    try { Object.assign(builds, JSON.parse(await readFile(file, 'utf8'))); }
    catch (error: any) { if (error.code !== 'ENOENT') throw error; }
    return { file, builds };
  }
  async #doneFacts(credentials: Credentials, project: Project, task: Task, key: string) {
    const waiting = Boolean(project.release?.trim() && !task.build);
    if (task.jira_keep_open) return { keep_open: true, waiting: waiting && !task.jira_released };
    const moved = task.state === 'done' ? (await this.#record(credentials, key)).builds[task.build ?? '']?.moved : undefined;
    return { moved, waiting };
  }
  async #done(project: Project, credentials: Credentials, key: string, build: string, owner = false, keepOpen = false) {
    const flow = flowFor(project, key);
    if (!flow) throw new ForemanError('That ticket is not in this project.', 404);
    const ticket = ticketRecord(credentials, key);
    return withLock(`${this.store.root}/jira-done/${ticket}`, async () => {
      const { file, builds } = await this.#record(credentials, key);
      const completed = builds[build] ??= {};
      const path = '/rest/api/3/issue/' + encodeURIComponent(key), failed: string[] = [];
      const steps: DoneSteps = {};
      let issue: Promise<any> | undefined;
      const live = async () => (await (issue ??= this.#request(credentials, path + '?fields=status,assignee'))).fields;
      const step = async (name: keyof DoneSteps, write: () => Promise<DoneStep['result'] | void>, status?: string) => {
        const record = name === 'note' && keepOpen ? 'open_note' : name;
        try {
          const recorded = completed[record] === true;
          let verified = false;
          if (name !== 'note' && (owner || recorded)) {
            const fields = await live();
            const current = fields?.status?.name || 'an unknown status';
            verified = name === 'transition' ? current === status : fields?.assignee?.accountId === flow.done_assignee;
            if (recorded && !owner && !verified) {
              const confirmed = Boolean(completed.moved && current !== completed.moved && fields?.status?.name);
              steps[name] = name === 'transition'
                ? { result: 'left', status: current, confirmed, reason: confirmed ? 'reopened in Jira after Foreman moved it' : `Jira shows ${current}, not ${status}. Foreman's earlier move was not confirmed, so it was left alone.` }
                : { result: 'left', reason: 'Jira now shows a different assignee. Automatic updates leave it alone.' };
              return;
            }
          }
          const result = verified || (name === 'note' && recorded) ? 'already' : (await write()) ?? 'done';
          const confirmed = name === 'transition';
          if (!recorded || (confirmed && completed.moved !== status)) {
            completed[record] = true;
            if (confirmed) completed.moved = status;
            await atomicWrite(file, JSON.stringify(builds, null, 2));
          }
          steps[name] = { result, ...(status ? { status } : {}), ...(confirmed ? { confirmed } : {}) };
        } catch (error) {
          const reason = (error as Error).message;
          const failure: DoneStep = { result: 'failed', ...(status ? { status } : {}), reason };
          steps[name] = failure;
          failed.push(jiraStepText(name, failure).replace(/\.$/, '') + '.');
        }
      };
      if (!keepOpen && flow.done_status) await step('transition', async () => {
        const response = await this.#request(credentials, path + '/transitions');
        const next = response.transitions?.find((item: any) => item.to?.name === flow.done_status);
        if (next) {
          await this.#request(credentials, path + '/transitions', 'POST', { transition: { id: next.id } });
          issue = undefined;
        } else {
          const current = (await live())?.status?.name;
          if (current === flow.done_status) return 'already';
          throw new Error(`Jira offers no move from ${current || 'the current status'} to ${flow.done_status}`);
        }
      }, flow.done_status);
      if (!keepOpen && flow.done_assignee) await step('assignee', () =>
        this.#assign(credentials, path, flow.done_assignee!), flow.done_assignee_name || 'the configured assignee');
      if (build) await step('note', async () => {
        const text = keepOpen ? `Included in build ${build}. The ticket stays open.` : `Resolved in build ${build}.`;
        const record = keepOpen ? 'open_note' : 'note';
        // Also reconcile a POST that reached Jira just before a restart or a lost response.
        let start = 0;
        while (true) {
          const page = await this.#request(credentials, path + `/comment?expand=properties&maxResults=100&startAt=${start}`);
          const comments = page.comments ?? [];
          if (comments.some((note: any) => adfMarkdown(note.body) === text && (note.jsdPublic === false || note.properties?.some((p: any) => p.key === 'sd.public.comment' && p.value?.internal === true)))) return 'already';
          start += comments.length;
          if (!comments.length || start >= (page.total ?? start)) break;
        }
        if (completed[record] === 'pending') throw new Error('The build note may already have reached Jira. Foreman will check again without posting a second note.');
        completed[record] = 'pending'; await atomicWrite(file, JSON.stringify(builds, null, 2));
        try { await this.#comment(credentials, path, text, true); }
        catch (error) {
          if ((error as ForemanError).code === 'JIRA_REJECTED') { delete completed[record]; await atomicWrite(file, JSON.stringify(builds, null, 2)); }
          throw error;
        }
      });
      this.#cache.clear();
      this.#status.clear();
      if (failed.length) throw Object.assign(new ForemanError(failed.join(' '), 502), { steps });
      return steps;
    });
  }
  async syncDone(taskId: string, build?: string, owner = false): Promise<Task> {
    return (await this.#syncDone(taskId, build, owner)).task;
  }
  async #syncDone(taskId: string, build: string | undefined, owner: boolean) {
    let task = await this.store.getTask(taskId);
    if (task.state !== 'done' || !task.jira_key) throw new ForemanError('Only a finished task that is linked to a Jira ticket can update Jira.', 409);
    // A release supplies a build argument even when the command leaves the number unknown.
    const releasedWithoutNumber = !owner && build === '';
    if (releasedWithoutNumber && !task.jira_released) task = await this.store.updateTask(taskId, t => ({ ...t, jira_released: true }));
    if (task.feature && !(releasedWithoutNumber && task.jira_keep_open) && (!task.build || build?.trim() && build.trim() !== task.build)) {
      throw new ForemanError('This story can update Jira only for the base build that included it.', 409);
    }
    if (build?.trim() && (!owner || !task.jira_keep_open)) {
      task = await this.store.updateTask(taskId, t => owner && t.jira_keep_open ? t : { ...t, build: build.trim() });
    }
    try {
      let steps: DoneSteps = {};
      if (!task.jira_keep_open || task.build) {
        const { project, credentials } = await this.#context(task.project);
        steps = await this.#done(project, credentials, task.jira_key!, task.build ?? '', owner, task.jira_keep_open);
      }
      const text = (task.jira_keep_open ? `Kept ${task.jira_key} open. ` : '') +
        (!task.jira_keep_open || task.build ? jiraOutcome(task.jira_key!, steps) : 'There is no build number for an internal note.');
      await this.store.updateTask(taskId, t => { delete t.jira_pending; return t; });
      await this.store.appendEvent(taskId, { t: new Date().toISOString(), type: 'jira-updated', text, data: { build: task.build ?? '', steps } });
      return { task: await this.store.getTask(taskId), text };
    } catch (error) {
      const { message: reason, steps } = error as Error & { steps?: DoneSteps };
      await this.store.updateTask(taskId, t => ({ ...t, jira_pending: { build: task.build ?? '', reason } }));
      const text = steps ? jiraOutcome(task.jira_key!, steps) : "Couldn't update Jira: " + reason;
      await this.store.appendEvent(taskId, { t: new Date().toISOString(), type: 'jira-error', text, data: { build: task.build ?? '', steps } });
      throw new ForemanError(reason, 502, 'JIRA_SYNC_RECORDED');
    }
  }
  start() { if (this.#started) return; this.#started = true; this.store.changes.on('transition', this.#changed); }
  stop() { this.#started = false; this.store.changes.off('transition', this.#changed); }
  idle() { return this.#pending; }
  #changed = (task: Task, event: TaskEvent) => {
    this.#pending = this.#pending.then(() => this.#sync(task, event)).catch(async error => {
      if (error instanceof ForemanError && error.code === 'JIRA_SYNC_RECORDED') return;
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
    const project = await this.store.getProject(task.project);
    if (!task.reverts && task.state === 'done' && project.release?.trim() && !task.build) return; // updated when its release is cut
    if (task.state === 'done' && task.jira_keep_open) { await this.syncDone(task.id); return; }
    const credentials = (await readSecrets(this.store)).projects?.[task.project]?.jira;
    const flow = flowFor(project, task.jira_key);
    if (!credentials || !flow) return;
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
      this.#cache.clear();
    });
  }
}
