import type { ForemanStore } from './store.ts';
import type { Task } from './types.ts';
import { problemLines } from '../worker/checks.ts';

export const evidenceFile = /^(?:failure-)|\.(?:log|txt|png|jpe?g|webp|gif|heic)$/i;

export async function attachFailures(store: ForemanStore, task: Task, all: Task[], files: { name: string; bytes: Buffer }[]) {
  const notice = task.suggested_from?.source.startsWith('notice:') && !task.feature_work;
  const systemic = notice && /^Systemic fix:/i.test(task.title);
  const check = /\b(?:tests?|checks?|suite) failed\b/i.test(task.title) || /^Foreman failed its start-up check/.test(task.request);
  if (!notice && !check && !task.links?.length) return;
  const sources = all.filter(t => systemic && task.request.includes('(/t/' + t.id + ')') ||
    t.project === task.project && task.links?.includes(t.id) && (t.state === 'stuck' || t.gates?.some(g => g.status === 'failed')));
  if (!sources.length && !notice && !check) return;
  const { redact } = await import('../worker/launch-gate.ts');
  function add(name: string, bytes?: Buffer) {
    if (bytes?.length && bytes.length <= 10 * 1024 * 1024 && files.length < 20 && name.length <= 180 && !files.some(f => f.name === name))
      files.push({ name, bytes });
  }
  if (notice || check) add(check ? 'failure-check.txt' : 'notice.txt', Buffer.from(redact(task.request).slice(-24000)));
  for (const source of sources) {
    if (files.length >= 20) break;
    const prefix = 'failure-' + source.id;
    const lastFailure = !source.needs_you_reason && !source.gates?.some(g => g.status === 'failed')
      ? (await store.readEvents(source.id)).findLast(e => e.type === 'stuck' || e.type === 'check-failed')?.text : undefined;
    const parts = [source.title, source.needs_you_reason, lastFailure];
    for (const gate of source.gates ?? []) {
      if (gate.status !== 'failed') continue;
      const log = gate.log ? await store.readRunLog(source.id, gate.log).catch(() => '') : '';
      parts.push(gate.name, gate.detail, ...problemLines(log, []).slice(0, 20), redact(log).slice(-12000));
    }
    add(prefix + '.txt', Buffer.from(redact(parts.filter(Boolean).join('\n')).slice(0, 29000)));
    for (const { name } of source.attachments) {
      if (files.length >= 20) break;
      if (!evidenceFile.test(name) || name.startsWith('failure-')) continue;
      const bytes = await store.readAttachment(source.id, name).catch(() => undefined);
      add(prefix + '-' + name, bytes && /\.(log|txt)$/i.test(name) ? Buffer.from(redact(bytes.toString()).slice(-24000)) : bytes);
    }
    for (const picture of source.snapshot_update?.files ?? []) {
      for (const path of [picture.before, picture.after]) {
        if (path && files.length < 20) add(prefix + '-' + path.split('/').at(-1), await store.readRunImage(source.id, path).catch(() => undefined));
      }
    }
  }
}
