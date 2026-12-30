import { fallbackTitle, inferIntake, retitleLater } from '../worker/intake.ts';
import type { ForemanStore } from '../core/store.ts';
import type { ChatSuggestion } from '../core/types.ts';
import { ForemanError } from '../core/types.ts';
import { withLock } from '../core/files.ts';
import { rulesInfo, listSkills, listAgents } from '../core/context.ts';
import { propose, decideProposal } from '../core/proposals.ts';
import { updatePublicSettings } from '../core/settings.ts';

function earlierPositions(after: unknown, index: number): number[] {
  return Array.isArray(after) && after.every(n => Number.isInteger(n) && n >= 0 && n < index) ? [...new Set<number>(after)] : [];
}

export function chatSuggestions(input: unknown, scope: 'task' | 'project'): ChatSuggestion[] {
  if (!Array.isArray(input)) return [];
  const positions = new Map<number, number>();
  return input.slice(0, 3).flatMap<ChatSuggestion>((s, index) => {
    if (!s || typeof s !== 'object') return [];
    const str = (key: string, max: number) => typeof s[key] === 'string' && s[key].trim() && s[key].length <= max;
    positions.set(index, positions.size);
    if (s.type === 'script-change' && str('file', 4096) && s.old !== s.new && [s.old, s.new].every(lines => typeof lines === 'string' && lines.length <= 30000)) return [{ type: s.type, file: s.file, old: s.old, new: s.new }];
    if (['task', 'research'].includes(s.type) && str('title', 100) && str('request', 30000)) {
      const after = earlierPositions(s.after, index).filter(n => positions.has(n)).map(n => positions.get(n)!);
      return [{ type: s.type, ...(after.length && s.alternative !== true ? { after } : {}),
        ...(s.alternative === true ? { alternative: true } : {}), ...(str('order_reason', 250) ? { order_reason: s.order_reason } : {}),
        ...(str('feature_name', 100) ? { feature_name: s.feature_name } : {}), ...(str('suggestion_note', 250) ? { suggestion_note: s.suggestion_note } : {}), title: s.title, request: s.request, ...(typeof s.project === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s.project) ? { project: s.project } : {}), ...(typeof s.reason === 'string' && s.reason.length <= 500 ? { reason: s.reason } : {}) }];
    }
    if ((s.type === 'rule' || s.type === 'amend' && scope === 'task') && str('text', 30000)) return [{ type: s.type, text: s.text }];
    if (['skill', 'agent'].includes(s.type) && str('name', 100) && str('content', 30000)) return [{ type: s.type, name: s.name, content: s.content }];
    if (['project-setting', 'setting'].includes(s.type) && s.changes && typeof s.changes === 'object' && !Array.isArray(s.changes) && JSON.stringify(s.changes).length <= 30000) return [{ type: s.type, changes: s.changes }];
    positions.delete(index);
    return [];
  });
}

export async function applyChatSuggestion(store: ForemanStore, scope: 'task' | 'project', id: string, messageId: string, index: number | null, destination?: string, intake = inferIntake, start = false) {
  return withLock(await store.chatPath(scope, id, 'chat-suggestions'), async () => {
    const message = (await store.readChat(scope, id)).find(m => m.id === messageId && m.role === 'agent');
    const suggestion: ChatSuggestion | undefined = index === null
      ? message && { type: 'amend', text: message.text, done: message.amended }
      : message?.suggestions?.[index];
    if (!message || !suggestion) throw new ForemanError('That suggestion could not be found.', 404);
    if (suggestion.type === 'script-change') throw new ForemanError('Edit this file on your Mac. No task can change it.', 409);
    if (suggestion.done) throw new ForemanError('This suggestion was already applied.', 409);
    const s = chatSuggestions([suggestion], scope)[0];
    if (!s) throw new ForemanError('Invalid suggestion.');
    const projectId = scope === 'project' ? id : (await store.getTask(id)).project;
    let task, done = 'Done';
    if (s.type === 'task' || s.type === 'research') {
      const target = destination ?? s.project ?? projectId;
      if (target !== projectId && target !== s.project) throw new ForemanError('Choose the suggested project or the current project.', 400);
      await store.getProject(target);
      const after: string[] = [];
      if (index !== null && 'after' in suggestion && !s.alternative) {
        for (const n of earlierPositions(suggestion.after, index)) {
          const earlier = message.suggestions![n];
          if (!earlier.done) {
            const title = 'title' in earlier ? earlier.title : 'earlier suggestion ' + (n + 1);
            throw new ForemanError(`Create “${title}” first, so this task can start after it.`, 409);
          }
          if (earlier.done !== 'Done') after.push(earlier.done);
        }
      }
      const repair = scope === 'project' && message.state === 'failed' && s.type === 'task' ? message.repair_ignored_output : undefined;
      task = await store.createTask(target, { after, links: scope === 'task' ? [id] : [], title: s.title.length > 70 ? fallbackTitle(s.title) : s.title, request: s.request, ...(s.type === 'research' ? { kind: 'research' as const } : {}) },
        repair ? t => ({ ...t, repair_ignored_output: repair }) : undefined); done = task.id;
      if (scope === 'task') await store.updateTask(id, t => ({ ...t, suggestion_links: [...(t.suggestion_links ?? []), done] }));
      if (s.title.length > 70) void retitleLater(store, task, intake(store, target, s.request));
    } else if (s.type === 'amend') {
      if (start) {
        const result = await store.transition(id, 'request-changes', s.text.trim());
        if (!result.ok) throw new ForemanError(result.error.message, 409, result.error.code);
        task = result.task;
      } else task = await store.amendTask(id, s.text);
      done = task.id;
      const receipt = start ? 'requested' : task.state;
      if (index === null || message.text.trim() === s.text.trim()) message.amended = receipt;
      for (const item of message.suggestions ?? []) {
        if (item.type === 'amend' && item.text.trim() === s.text.trim()) {
          item.done = done;
          item.amended = receipt;
        }
      }
    } else if (s.type === 'setting') await updatePublicSettings(store, s.changes);
    else if (s.type === 'project-setting') {
      const allowed = ['gates', 'base', 'model_rules', 'model_rules_small', 'research_web', 'research_budget', 'checks_one_at_a_time'];
      if (Object.keys(s.changes).some(key => !allowed.includes(key))) throw new ForemanError('Chat cannot change command or path settings.');
      const project = await store.getProject(projectId);
      const changes = { ...s.changes };
      if ('gates' in changes) {
        const gates = changes.gates;
        if (!gates || typeof gates !== 'object' || Array.isArray(gates) || Object.keys(gates).some(key => key !== 'sensitive')) throw new ForemanError('Chat cannot change gate commands.');
        changes.gates = { ...project.gates, ...gates };
      }
      await store.saveProject({ ...project, ...changes }, projectId);
    } else {
      const project = await store.getProject(projectId);
      let proposal;
      if (s.type === 'rule') proposal = await propose(store, projectId, { kind: 'rule-add', title: 'Add rule from chat', why: 'Owner applied a chat suggestion.', after: [(await rulesInfo(project, project.repo)).managed, s.text].filter(Boolean).join('\n') });
      else if (s.type === 'skill' || s.type === 'agent') {
        const exists = s.type === 'skill' ? (await listSkills(store, project)).some(item => item.name === s.name && item.scope === 'project') : (await listAgents(project)).some(item => item.id === s.name);
        proposal = await propose(store, projectId, { kind: `${s.type}-${exists ? 'update' : 'new'}`, name: s.name, title: `Apply ${s.type} ${s.name}`, why: 'Owner applied a chat suggestion.', after: s.content, project_only: true });
      }
      if (!proposal) throw new ForemanError('Invalid suggestion.');
      const applied = await decideProposal(store, proposal.id, true); done = applied.task ?? 'Done';
    }
    suggestion.done = done;
    return { task, message: await store.saveChat(scope, id, message) };
  });
}
