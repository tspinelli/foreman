import { ownerChecks } from '../core/owner-checks.ts';
import type { Proposal } from '../core/proposals.ts';
import type { ReleaseState } from '../worker/release.ts';
import type { State, Task } from '../core/index.ts';
import type { taskStages } from '../server/task-stages.ts';

export const labels: Record<string, string> = { start: 'Start now', 'to-backlog': 'To backlog', choose: 'Answered', 'stop-here': 'Stop here, nothing more needed', 'follow-up': 'Ask a follow-up', finish: 'Done', answer: 'Answer questions', approve: 'Approve plan', 'approve-later': 'Approve to backlog', 'change-plan': 'Change the plan', accept: 'Accept', 'accept-anyway': 'Accept anyway', 'request-changes': 'Request changes', retry: 'Try again', 'retry-note': 'Try again with a note', 'more-budget': 'Give it more time', 'use-resolution': 'Approve this result and land', 'resolve-myself': "I'll resolve it myself", cancel: 'Cancel and clean up', open: 'Open' };
export const messageTextLimit = 4000;
export const pairingHint = "To connect this chat, send /pair and the six-digit code from the project's Telegram settings.";

export function html(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
export function plain(text: string): string {
  return text.replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

export const telegramMinutes = (ms: number) => Math.max(0, Math.round(ms / 60000)) + ' min';
function telegramText(text: string) {
  return text.replace(/\p{RGI_Emoji}/gv, '').replace(/\s*·\s*/g, ', ');
}
export function telegramLine(text: string, limit = 160) {
  const clean = telegramText(text).replace(/\s+/g, ' ').trim();
  return clean.length > limit ? clean.slice(0, limit - 1).trimEnd() + '…' : clean;
}

function preview(text: string) {
  const line = text.split('\n').find(line => line.trim() && !/^\s*(?:#|\||```)/.test(line));
  return telegramLine((line ?? '').replace(/^\s*(?:[-*]|\d+\.)\s+/, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\*\*|`/g, ''));
}

function plainLines(md: string) {
  return md.split(/\r?\n/).flatMap(line => {
    const clean = line.replace(/^\s*#{1,6}\s+/, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\*\*|`/g, '');
    if (!clean.trimStart().startsWith('|')) return [clean];
    const cells = clean.split('|').map(cell => cell.trim()).filter(Boolean);
    return cells.every(cell => /^:?-+:?$/.test(cell)) ? [] : [cells.join(', ')];
  }).join('\n').trim();
}

function cutAtSentence(text: string, max: number) {
  if (!text || html(text).length <= max) return text;
  const more = 'More on the board.';
  let end = 0;
  for (const sentence of text.matchAll(/[.!?…](?=\s|$)/g)) {
    if (html(text.slice(0, sentence.index + 1)).length + more.length + 1 > max) break;
    end = sentence.index + 1;
  }
  return end ? `${text.slice(0, end)} ${more}` : more;
}

function fitNotice(before: string[], after: string[], summary = '', label = '') {
  const room = messageTextLimit - html([...before, ...after].join('\n') + label).length - 200;
  const lines = [...before, summary && label + cutAtSentence(summary, Math.min(600, room)), ...after].filter(Boolean).join('\n').split('\n');
  const messages: string[] = [];
  let message = '';
  for (let line of lines) {
    if (message && html(`${message}\n${line}`).length > messageTextLimit) {
      messages.push(message);
      message = '';
    }
    while (html(line).length > messageTextLimit) {
      let length = 0, end = 0;
      for (const character of line) {
        length += html(character).length;
        if (length > messageTextLimit) break;
        end += character.length;
      }
      const prefix = line.slice(0, end);
      const cut = (prefix.match(/^.*[.!?…]\s/) ?? prefix.match(/^.*\s/))?.[0].length ?? end;
      messages.push(line.slice(0, cut));
      line = line.slice(cut);
    }
    message += (message ? '\n' : '') + line;
  }
  if (message) messages.push(message);
  return messages;
}

export function telegramState(task: Task, stage: string) {
  const words: Partial<Record<State, string>> = {
    ready: task.kind === 'research' ? 'Report ready' : task.kind === 'batch' ? 'Batch plan ready' : 'Ready for you',
    stuck: 'Stuck in ' + stage, decision: 'Needs your decision', questions: 'Has questions for you',
    'plan-ready': 'Plan ready for you', done: task.landed_commit ? 'Landed' : 'Done', cancelled: 'Cancelled',
  };
  return words[task.state] ?? stage;
}

export const taskSubject = (id: string, project: string, limit = 80) => `${id} (${telegramLine(project, limit)})`;
const boardLinkLabel = 'Open the board';
export const openLine = (url: string) => `${url.startsWith('https://') ? boardLinkLabel : 'Open on your Mac'}: ${url}`;
export const openButton = (id: string, url: string) => url.startsWith('https://')
  ? { text: boardLinkLabel, url } : { text: 'Open', callback_data: `f:${id}:open` };

function taskNotice(task: Task, project: string, staged: ReturnType<typeof taskStages>, url: string, recommended?: string) {
  const state = task.state === 'done' ? 'Landed' : telegramState(task, staged.current_stage);
  const header = `${taskSubject(task.id, project, Infinity)}\n${state}\n${telegramLine(task.title, Infinity)}`;
  const open = openLine(url);
  if (task.state === 'done') return fitNotice([header], [open]);
  if (task.state === 'ready') {
    const { working_ms, waiting_ms } = staged.stage_time;
    const summary = plainLines(task.result.split(/^[ \t]*(?:How to check it:|Branch:)/m, 1)[0]);
    return fitNotice([header], [ownerChecks({ check_steps: task.check_steps?.map(plainLines), watch_for: task.watch_for?.map(plainLines) }),
      `${telegramMinutes(working_ms)} working, ${telegramMinutes(waiting_ms)} waiting`, open], summary || 'Open Foreman to see the result.');
  }
  if (task.state === 'stuck' || task.state === 'decision') {
    const reason = plainLines(task.decision?.headline || task.needs_you_reason);
    const [first, rest] = reason.match(/^([\s\S]*?[.!?])\s+([\s\S]+)$/)?.slice(1) ?? [reason, ''];
    const sentence = (text: string) => text + (/[.!?…]$/.test(text) ? '' : '.');
    const why = first ? sentence(first) : 'Foreman paused this task.';
    const detail = preview(task.decision?.report ?? '').split(/(?<=[.!?])\s+/, 1)[0];
    const next = rest ? sentence(rest) : detail && sentence(detail) !== sentence(first) ? sentence(detail)
      : task.decision?.gate ? 'Open the task to see the findings and move work to a follow-up.'
      : task.gates?.some(gate => gate.status === 'failed') ? 'Open the task to see what failed.' : 'Foreman is waiting for you to choose how to continue.';
    const choices = task.state === 'decision' ? (task.decision?.choices ?? []).map(({ label, effect }) => plainLines(`${label}: ${effect}`).replace(/\s*\n\s*/g, ' ')) : [];
    return fitNotice([header, why, next, recommended ? 'Recommended: ' + telegramLine(recommended) : 'No recommendation yet.', ...choices], [open]);
  }
  if (task.state === 'questions') return fitNotice([header, ...(task.questions ?? []).slice(0, 4).map((question, i) => `${i + 1}. ${telegramLine(question, 120)}`), 'Open the task in Foreman to answer them.'], [open]);

  const [intro, ...parts] = task.plan.split(/^##[ \t]+(.+)$/m);
  const sections: { name: string; body: string }[] = [];
  for (let i = 0; i < parts.length; i += 2) sections.push({ name: parts[i].trim().toLowerCase(), body: parts[i + 1].trim() });
  const section = (name: string) => sections.findLast(part => part.name === name)?.body ?? '';
  const paragraphs = (md: string) => md.split(/\n[ \t\r]*\n/).map(plainLines).filter(Boolean);
  const outcome = paragraphs(sections.find(part => part.name === 'outcome')?.body ?? '')[0];
  const prose = (text: string) => !/^\s*(?:[-*]|\d+\.)\s/.test(text) && (text.length >= 40 || /[.!?…]$/.test(text));
  const context = sections.filter(part => ['context', 'outcome'].includes(part.name)).flatMap(part => paragraphs(part.body))
    .find(text => prose(text) && text !== 'A report with choices for you (no code changes)' && text !== 'A research report saved in project notes');
  const other = sections.filter(part => !/^(before you approve|needs approval|outcome|steps|testing notes|left out|files expected to change|done when)$/.test(part.name));
  const summary = plainLines(section('summary')) || context || [intro, ...other.map(part => part.body)].flatMap(paragraphs).find(prose)
    || plainLines(intro).split('\n', 1)[0].replace(/^\s*(?:[-*]|\d+\.)\s+/, '');
  const findings = plainLines(task.plan_findings?.length ? task.plan_findings.map(finding => `- ${finding.problem} — Suggested fix: ${finding.suggestion}`).join('\n') : section('before you approve'));
  const approval = plainLines(section('needs approval')), done = plainLines(section('done when'));
  return fitNotice([header, findings && `Before you approve:\n${findings}`], [approval && `Needs approval:\n${approval}`,
    `Plan: ${outcome || 'Open Foreman to review the plan.'}`, `Files expected to change: ${task.files?.length ?? 0}`, done && `Done when: ${done}`, open], summary, 'What it will do: ');
}

export const telegramBuild = (build: string) => build ? `Build ${telegramLine(build, 32)} is out` : 'A new build is out';

export function actionLabel(task: Task, key: string): string {
  if (key === 'approve' && task.plan_stale) return 'Run as planned';
  if (key === 'retry' && task.plan_risk_pending) return 'Approve to continue';
  if (key === 'retry' && task.landing && task.needs_you_reason.startsWith('The push was rejected:')) return 'Push again';
  return labels[key] ?? task.decision?.choices[Number(key.slice(7))]?.label ?? key;
}

/** The commands Telegram shows when the owner types "/" (registered with each bot when its polling starts). */
export const COMMANDS = [
  { command: 'status', description: 'What is running and what is waiting for you' },
  { command: 'task', description: 'See a task and what it is waiting for: /task task-number' },
  { command: 'new', description: 'Save a task to the backlog: /new description' },
  { command: 'help', description: 'Show this list' },
];

export function releaseText(project: string, state: ReleaseState) {
  const name = telegramLine(project, 80);
  const tasks = state.carried ?? [];
  const ids = `${tasks.slice(0, 3).join(', ')}${tasks.length > 3 ? ` and ${tasks.length - 3} more` : ''}`;
  return [ids ? taskSubject(ids, name) : name, telegramBuild(state.build),
    state.feature && `Feature build: ${telegramLine(state.feature, 80)}${state.tip ? ` at ${state.tip.slice(0, 8)}` : ''}`,
  ].filter(Boolean).join('\n');
}

export function proposalText(project: string, proposal: Proposal) {
  return `${telegramLine(project, 80)}\nNeeds your decision\n${telegramLine(proposal.title)}\n${telegramLine(proposal.why)}\n${telegramLine(proposal.path)}\nBefore: ${telegramLine(proposal.before ?? '(new file)', 250)}\nAfter: ${telegramLine(proposal.after ?? '(remove or promote)', 250)}`;
}

export function chatAnswer(project: string, text: string, taskId?: string) {
  const subject = taskId ? taskSubject(taskId, project) : telegramLine(project, 80);
  const lines = text.split('\n').flatMap(line => {
    if (!line.trim().startsWith('|')) return [telegramText(line)];
    const cells = line.split('|').map(cell => cell.trim()).filter(Boolean);
    return cells.every(cell => /^:?-+:?$/.test(cell)) ? [] : [telegramText(cells.join(', '))];
  });
  return html([subject, ...lines].join('\n'));
}

export function noticeWithButtons(task: Task, project: string, staged: ReturnType<typeof taskStages>, url: string,
  id: string, keys: string[], recommended?: string) {
  const first = recommended ? keys.includes(recommended) ? recommended : 'open' : keys[0];
  const open = openButton(id, url);
  const recommendationText = recommended ? `${actionLabel(task, recommended)}${first === 'open' ? `. Tap ${open.text} to use this choice.` : ''}` : undefined;
  const [notice, ...replies] = taskNotice(task, project, staged, url, recommendationText);
  const keyboard = [first, ...keys.filter(key => key !== first)].map(key => [key === 'open' ? open : { text: telegramLine(actionLabel(task, key), 64), callback_data: `f:${id}:${key}` }]);
  return { notice, replies, keyboard };
}

export function cardText(task: Task, project: string, backlog: boolean, stage: string, detail: string, activity: string | undefined, url: string) {
  return [`${task.id} (${telegramLine(project, 80)})`, backlog ? 'In the backlog' : telegramState(task, stage), telegramLine(task.title), telegramLine(detail),
    ...(task.questions ?? []).slice(0, 4).map(question => telegramLine(question)), activity !== undefined && 'Last activity: ' + telegramLine(activity),
    openLine(url)].filter((line): line is string => Boolean(line)).map(html).join('\n');
}

export function helpText(project?: string) {
  return ['You can simply write to Foreman in plain words.', `<b>Foreman${project !== undefined ? ' for ' + html(project) : ''}. What you can send here:</b>`, ...COMMANDS.map(item => `• /${html(item.command)} — ${html(item.description)}`), 'To add a story to an open feature, put its branch before the description, for example /new feature/background-assets Add a loading indicator.'].join('\n');
}

export function backlogReceiptText(task: Task, start: boolean, url: string, picture: boolean) {
  const lines = [`Saved ${task.id} to the backlog: ${task.title}`, `Nothing starts until you ${start ? 'tap Start now or ' : ''}start it on the board.`, openLine(url)];
  if (picture) lines.push('The picture was not saved. You can add it on the task page.');
  return html(lines.join('\n'));
}
