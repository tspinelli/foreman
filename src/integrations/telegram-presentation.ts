import { ownerChecks } from '../core/owner-checks.ts';
import type { Proposal } from '../core/proposals.ts';
import type { ReleaseState } from '../worker/release.ts';
import type { State, Task, TaskEvent } from '../core/index.ts';
import type { taskStages } from '../server/task-stages.ts';

export const labels: Record<string, string> = { start: 'Start now', 'to-backlog': 'To backlog', choose: 'Answered', 'stop-here': 'Stop here, nothing more needed', 'follow-up': 'Ask a follow-up', finish: 'Done', answer: 'Answer questions', approve: 'Approve plan', 'approve-later': 'Approve to backlog', 'change-plan': 'Change the plan', accept: 'Accept', 'accept-anyway': 'Accept anyway', 'request-changes': 'Request changes', retry: 'Try again', 'retry-note': 'Try again with a note', 'more-budget': 'Give it more time', 'use-resolution': 'Approve this result and land', 'resolve-myself': "I'll resolve it myself", cancel: 'Cancel and clean up', open: 'Open' };
export const messageTextLimit = 4000;
export const pairingHint = "To connect this chat, send /pair and the six-digit code from the project's Telegram settings.";

export function html(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
const entities = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"' };

export function plain(text: string): string {
  return text.replace(/<[^>]*>/g, '').replace(/&(?:amp|lt|gt|quot);/g, entity => entities[entity as keyof typeof entities]);
}

export function fitHtml(text: string, limit = messageTextLimit) {
  if (plain(text).length <= limit) return text;
  const tags: string[] = [];
  let result = '', length = 0;
  for (const [part] of text.matchAll(/<[^>]*>|&(?:amp|lt|gt|quot);|[^]/gu)) {
    if (part.startsWith('<')) {
      if (part.startsWith('</')) tags.pop();
      else tags.push(part.match(/^<([a-z]+)/i)![1]);
    } else {
      length += part.startsWith('&') && part.length > 1 ? 1 : part.length;
      if (length >= limit) break;
    }
    result += part;
  }
  return result + '…' + tags.reverse().map(tag => '</' + tag + '>').join('');
}

export function telegramAge(ms: number) {
  const minutes = Math.max(0, Math.floor(ms / 60000)) || 0;
  if (minutes >= 1440) return Math.floor(minutes / 1440) + (minutes < 2880 ? ' day' : ' days');
  if (minutes >= 60) return Math.floor(minutes / 60) + (minutes < 120 ? ' hour' : ' hours');
  return minutes + ' min';
}
export function agesInText(text: string) {
  return text.replace(/(?<![\w.])\d[\d,]* (?:minutes?|mins?)\b/gi, match => {
    const minutes = Number(match.split(' ', 1)[0].replaceAll(',', ''));
    return Number.isSafeInteger(minutes) ? telegramAge(minutes * 60000) : match;
  });
}
function telegramText(text: string, code = false) {
  const clean = text.replace(/\p{RGI_Emoji}/gv, '').replace(/[ \t]*(?:[·←-⇿]|<->|->|=>|<-)[ \t]*/g, ', ');
  return code ? clean : clean.split('\n').map(line => line === line.toUpperCase()
    ? line.toLowerCase().replace(/\p{Ll}/u, letter => letter.toUpperCase()) : line).join('\n');
}
export function telegramLine(text: string, limit = 160) {
  const clean = telegramText(text).replace(/\s+/g, ' ').trim();
  if (clean.length <= limit) return clean;
  const prefix = clean.slice(0, limit);
  const atWord = /\s/.test(clean[limit]) ? prefix : prefix.match(/^.*(?=\s)/)?.[0];
  return (atWord ?? '').trimEnd() + '…';
}

export const messageBody = (text: string) => html(telegramText(text));
export const heading = (text: string) => '<b>' + messageBody(text) + '</b>';
export const sections = (...parts: string[]) => parts.filter(Boolean).join('\n\n');
export const bullet = (content: string) => '• ' + content;
export const expandable = (content: string) => content ? '<blockquote expandable>' + content + '</blockquote>' : '';

function link(text: string, url: string, chat = false) {
  if (!url || !(chat ? /^https?:\/\//i : /^https:\/\//).test(url) || !URL.canParse(url)) return text;
  const href = html(new URL(url).href).replace(/"/g, '&quot;');
  return '<a href="' + href + '">' + text + '</a>';
}
export const taskTitle = (task: Pick<Task, 'title'>, url: string) => link(messageBody(telegramLine(task.title, 120) || 'Untitled task'), url);
export const taskURL = (origin: string, id: string) => origin + '/t/' + encodeURIComponent(id);
export const taskItem = (task: Pick<Task, 'title'>, url: string, detail = '') =>
  bullet(taskTitle(task, url) + (detail ? ', ' + messageBody(detail) : ''));

/** Rows are supplied in priority order. A lower section only gets space after every earlier row fits. */
export function fitSections(first: string, groups: [string, string[]][], footer = '') {
  const active = groups.filter(([, rows]) => rows.length);
  const count = active.reduce((sum, [, rows]) => sum + rows.length, 0);
  const header = ([label, rows]: [string, string[]]) => heading(label + ' (' + rows.length + ')');
  const complete = sections(first, ...active.map(group => [header(group), ...group[1]].join('\n')), footer);
  if (plain(complete).length <= messageTextLimit) return complete;
  const more = (remaining: number) => 'and ' + remaining + ' more';
  let room = messageTextLimit - plain(sections(first, footer, more(count))).length;
  const visible: string[] = [];
  let shown = 0;
  for (const group of active) {
    const label = header(group);
    room -= plain(label).length + 2;
    const rows: string[] = [];
    for (const row of group[1]) {
      room -= plain(row).length + 1;
      if (room < 0) break;
      rows.push(row);
      shown++;
    }
    if (rows.length) visible.push([label, ...rows].join('\n'));
    if (rows.length < group[1].length) break;
  }
  return sections(first, ...visible, footer, more(count - shown));
}

function plainLines(md: string, keepHeadings = false) {
  return md.split(/\r?\n/).flatMap(line => {
    const clean = (keepHeadings ? line : line.replace(/^\s*#{1,6}\s+/, '')).replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\*\*|`/g, '');
    if (!clean.trimStart().startsWith('|')) return [clean.replace(/^\s*[-*]\s+/, '• ')];
    const cells = clean.split('|').map(cell => cell.trim()).filter(Boolean);
    return cells.every(cell => /^:?-+:?$/.test(cell)) ? [] : [cells.join(', ')];
  }).join('\n').trim();
}

function cutAtSentence(text: string, max = 600) {
  const clean = telegramText(text).trim();
  if (clean.length <= max) return clean;
  const more = 'More on the board.';
  const prefix = clean.slice(0, max - more.length - 1);
  const end = [...prefix.matchAll(/[.!?…](?=\s|$)/g)].at(-1)?.index;
  return (end === undefined ? telegramLine(prefix, 160) : prefix.slice(0, end + 1)) + ' ' + more;
}

function noticeDetail(text: string) {
  return text.split('\n').map(line => {
    const title = /^\s*#{1,6}\s+(.+)$/.exec(line)?.[1];
    return title ? heading(title) : html(line);
  }).join('\n');
}

function noticeParts(first: string, detail = '', footer = '', split = false) {
  const messages: string[] = [];
  let header = first, tail = footer;
  let rest = telegramText(agesInText(detail)).trim();
  while (rest) {
    const room = messageTextLimit - plain(sections(header, tail)).length - 4;
    let part = rest;
    if (rest.length > room) {
      const more = '\n\nMore on the board.';
      const prefix = rest.slice(0, split ? room : room - more.length).replace(/[\uD800-\uDBFF]$/, '');
      part = prefix.match(/^[\s\S]*\s/)?.[0] ?? prefix;
      if (!split) return [sections(header, expandable(noticeDetail(part.trimEnd()) + more), tail)];
    }
    messages.push(sections(header, expandable(noticeDetail(part.trimEnd())), tail));
    rest = rest.slice(part.length).trimStart();
    header = heading('More task detail. See the first message to act');
    tail = '';
  }
  return messages.length ? messages : [sections(first, footer)];
}

export function ownerSections<T extends Pick<Task, 'state'>>(tasks: T[], row: (task: T) => string): [string, string[]][] {
  const labels = {
    questions: 'Answer a question', decision: 'Make a decision', 'plan-ready': 'Approve a plan', ready: 'Check a result', stuck: 'Stuck',
  } as Partial<Record<State, string>>;
  const other = 'Other items need you';
  const groups = Map.groupBy(tasks, task => labels[task.state] ?? other);
  return [...Object.values(labels), other].map(label => [label, (groups.get(label) ?? []).map(row)]);
}

export function waitStarted(task: Pick<Task, 'state' | 'updated'>, events: TaskEvent[]) {
  const entered = events.findLast(event => (event.data.to ?? event.type) === task.state && event.data.from !== task.state);
  return Date.parse(entered?.t ?? task.updated);
}

export function telegramState(task: Task, stage: string) {
  const words: Partial<Record<State, string>> = {
    ready: task.kind === 'research' ? 'Report ready' : task.kind === 'batch' ? 'Batch plan ready' : 'Ready for you',
    stuck: 'Stuck in ' + stage, decision: 'Needs your decision', questions: 'Has questions for you',
    'plan-ready': 'Plan ready for you', done: task.landed_commit ? 'Landed' : 'Done', cancelled: 'Cancelled',
  };
  return words[task.state] ?? stage;
}

export const boardLinkLabel = 'Open the board';
export const openLine = (url: string) => url.startsWith('https://')
  ? link(boardLinkLabel, url) : messageBody('Open on your Mac: ' + url);
export const openButton = (id: string, url: string) => url.startsWith('https://')
  ? { text: boardLinkLabel, url } : { text: 'Open', callback_data: `f:${id}:open` };

const short = (text: string) => messageBody(cutAtSentence(agesInText(plainLines(text))));
const localLine = (url: string) => url.startsWith('https://') ? '' : openLine(url);
const taskFooter = (task: Task, url: string) => sections(localLine(url), messageBody(task.id));

function taskHeading(task: Task, stage: string) {
  const state = telegramState(task, stage);
  if (['decision', 'questions'].includes(task.state)) return heading(state);
  const actions: Partial<Record<State, string>> = {
    stuck: 'Check what stopped', ready: 'Check the result', 'plan-ready': 'Review the plan',
  };
  return heading(state + '. ' + (actions[task.state] ?? (task.needs_you ? 'Check the task' : 'No action needed')));
}

function taskNotice(task: Task, project: string, staged: ReturnType<typeof taskStages>, url: string, recommended?: string, review = '') {
  const state = task.state === 'done' ? heading('Landed. No action needed') : taskHeading(task, staged.current_stage);
  const header = sections(state, taskTitle(task, url) + '\n' + messageBody(telegramLine(project, 80)));
  if (task.state === 'done') return noticeParts(header, '', localLine(url));
  const footer = taskFooter(task, url);
  if (task.state === 'ready') {
    const { working_ms, waiting_ms } = staged.stage_time;
    const summary = plainLines(task.result.split(/^[ \t]*(?:How to check it:|Branch:)/m, 1)[0]);
    const checks = plainLines(ownerChecks({ check_steps: task.check_steps, watch_for: task.watch_for }))
      .replace(/^(How to check it|Also watch for):$/gm, '## $1');
    return noticeParts(sections(header, short(summary || 'Open Foreman to see the result.'),
      messageBody(`${telegramAge(working_ms)} working, ${telegramAge(waiting_ms)} waiting`)),
    [summary.length > 600 ? summary : '', checks].filter(Boolean).join('\n\n'), footer);
  }
  if (task.state === 'stuck' || task.state === 'decision') {
    const reason = plainLines(task.decision?.headline || task.needs_you_reason);
    const report = plainLines(task.decision?.report ?? '', true);
    const next = task.decision?.gate ? 'Open the task to see the findings and move work to a follow-up.'
      : task.gates?.some(gate => gate.status === 'failed') ? 'Open the task to see what failed.' : '';
    const choices = task.state === 'decision' ? (task.decision?.choices ?? []).map(({ label, effect }) => bullet(telegramLine(label + ': ' + effect, 240))) : [];
    return noticeParts(sections(header, short(reason || 'Foreman paused this task.'), messageBody(next),
      recommended ? messageBody('Recommended: ' + telegramLine(recommended)) : ''),
    [reason.length > 600 ? reason : '', report, review, choices.length ? ['## Choices', ...choices].join('\n') : ''].filter(Boolean).join('\n\n'), footer);
  }
  if (task.state === 'questions') {
    const questions = task.questions ?? [];
    return noticeParts(sections(header, [heading('Questions'), ...questions.slice(0, 4).map((question, i) => `${i + 1}. ${messageBody(telegramLine(question, 120))}`)].join('\n'),
      'Open the task in Foreman to answer them.'), questions.length > 4 || questions.some(q => q.length > 120) ? questions.join('\n\n') : '', footer);
  }

  const [intro, ...parts] = task.plan.split(/^##[ \t]+(.+)$/m);
  const section = (name: string) => {
    const index = parts.findLastIndex((part, i) => i % 2 === 0 && part.trim().toLowerCase() === name);
    return index < 0 ? '' : plainLines(parts[index + 1] ?? '');
  };
  const summary = section('summary') || section('context') || plainLines(intro) || section('outcome') || 'Open Foreman to review the plan.';
  const plan = plainLines(task.plan, true);
  const savedText = plan.replace(/\s+/g, ' ');
  const findings = task.plan_findings?.flatMap(({ problem, suggestion }) => {
    const saved = plainLines(`${problem} — Suggested fix: ${suggestion}`).replace(/\s+/g, ' ');
    return savedText.includes(saved) ? [] : [bullet(`${problem}. Suggested fix: ${suggestion}`)];
  }) ?? [];
  const detail = [findings.length && ['## Additional findings', ...findings].join('\n'), plan,
    task.files?.length && !section('files expected to change') ? '## Files expected to change\n' + task.files.map(file => '• ' + file).join('\n') : '']
    .filter(Boolean).join('\n\n');
  return noticeParts(sections(header, heading('Plan in brief') + '\n' + short(summary),
    findings.length || section('before you approve') ? 'Expand the details to read the findings before approving.' : ''), detail, footer, true);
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

export function releaseText(project: string, state: ReleaseState, tasks: Pick<Task, 'title' | 'id'>[] = [], origin = '') {
  const action = state.unpushed ? 'Push the version commit' : 'No action needed';
  const title = heading(`${telegramLine(project, 80)}: ${telegramBuild(state.build)}. ${action}`);
  const feature = state.feature ? heading('Feature build') + '\n' + messageBody(telegramLine(state.feature, 80) + (state.tip ? ' at ' + state.tip.slice(0, 8) : '')) : '';
  return fitSections(sections(title, feature, state.unpushed ? 'Open the feature in Foreman and choose Push it now.' : ''), [['Included in the build', tasks.map(task => taskItem(task, taskURL(origin, task.id)))]]);
}

export function proposalText(project: string, proposal: Proposal, url: string) {
  const preview = (text: string) => {
    const clean = telegramText(text);
    return html(clean.length <= 1200 ? clean : clean.slice(0, 1200).replace(/[\uD800-\uDBFF]$/, '').trimEnd() + '…\nMore on the board.');
  };
  const detail = sections(heading('File') + '\n' + messageBody(telegramLine(proposal.path, 250)),
    heading('Before') + '\n' + preview(proposal.before ?? '(new file)'),
    heading('After') + '\n' + preview(proposal.after ?? '(remove or promote)'));
  return sections(heading('Proposal needs your decision'), link(messageBody(telegramLine(proposal.title, 120)), url),
    messageBody(telegramLine(project, 80)), short(proposal.why), expandable(detail));
}

function inlineMarkdown(text: string, bold = false, href = ''): string {
  const prose = (text: string) => {
    const body = messageBody(agesInText(text));
    return body.trim() ? link(bold ? '<b>' + body + '</b>' : body, href, true) : body;
  };
  let result = '', end = 0;
  for (const match of text.matchAll(/(`+)(.+?)\1(?!`)|\[([^\]\n]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)|\*\*(.+?)\*\*|__(.+?)__/g)) {
    const [, , code, label, url, stars, underscores] = match;
    result += prose(text.slice(end, match.index));
    result += code !== undefined ? '<code>' + html(telegramText(code, true)) + '</code>'
      : label !== undefined ? inlineMarkdown(label, bold, url) : inlineMarkdown(stars ?? underscores, true, href);
    end = match.index + match[0].length;
  }
  return result + prose(text.slice(end));
}

function chatMarkdown(text: string) {
  const lines: string[] = [];
  let fence = '';
  for (const line of text.split(/\r?\n/)) {
    const marker = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && !marker[2].trim()) {
        lines.push('</pre>');
        fence = '';
      } else lines.push(html(telegramText(line, true)));
    } else if (marker) {
      fence = marker[1];
      lines.push('<pre>');
    } else if (/^\s*#{1,6}\s+/.test(line)) {
      lines.push(inlineMarkdown(line.replace(/^\s*#{1,6}\s+/, ''), true));
    } else if (line.trimStart().startsWith('|')) {
      const cells = line.split('|').map(cell => cell.trim()).filter(Boolean);
      if (!cells.every(cell => /^:?-+:?$/.test(cell))) lines.push(cells.map(cell => inlineMarkdown(cell)).join(', '));
    } else lines.push(inlineMarkdown(line.replace(/^\s*[-*+]\s+/, '• ')));
  }
  if (fence) lines.push('</pre>');
  return lines.join('\n').replace(/<pre>\n|\n<\/pre>/g, marker => marker.trim());
}

export function chatAnswer(project: string, text: string, task?: Task, url = '') {
  const body = chatMarkdown(text);
  const first = heading(telegramLine(project, 80) + ': Chat reply. Reply if needed');
  const subject = task ? taskTitle(task, url) : '';
  const footer = task ? messageBody(task.id) : '';
  if (plain(body).length <= 600) return sections(first, subject, body, footer);
  const intro = plainLines(text).split(/\n\s*\n/, 1)[0];
  const header = sections(first, subject, short(intro), footer);
  return sections(first, subject, short(intro), expandable(fitHtml(body, messageTextLimit - plain(header).length - 4)), footer);
}

export function noticeWithButtons(task: Task, project: string, staged: ReturnType<typeof taskStages>, url: string,
  id: string, keys: string[], recommended?: string, review?: string) {
  const first = recommended ? keys.includes(recommended) ? recommended : 'open' : keys[0];
  const open = openButton(id, url);
  const recommendationText = recommended ? `${actionLabel(task, recommended)}${first === 'open' ? `. Tap ${open.text} to use this choice.` : ''}` : undefined;
  const [notice, ...replies] = taskNotice(task, project, staged, url, recommendationText, review);
  const keyboard = [first, ...keys.filter(key => key !== first)].map(key => [key === 'open' ? open : { text: telegramLine(actionLabel(task, key), 64), callback_data: `f:${id}:${key}` }]);
  return { notice, replies, keyboard };
}

export function cardText(task: Task, project: string, backlog: boolean, stage: string, detail: string, activity: string | undefined, url: string) {
  const questions = (task.questions ?? []).slice(0, 4);
  return sections(backlog ? heading('In the backlog. Start when you’re ready') : taskHeading(task, stage),
    taskTitle(task, url) + '\n' + messageBody(telegramLine(project, 80)), short(detail),
    questions.length ? [heading('Questions'), ...questions.map(question => bullet(messageBody(telegramLine(question))))].join('\n') : '',
    activity ? expandable(heading('Last activity') + '\n' + short(activity)) : '', taskFooter(task, url));
}

export function helpText(project?: string) {
  return sections(heading((project ? 'Foreman help for ' + telegramLine(project, 80) : 'Foreman help') + '. No action needed'),
    'You can simply write to Foreman in plain words.',
    COMMANDS.map(item => bullet(messageBody(`/${item.command}: ${item.description}`))).join('\n'),
    'To add a story to an open feature, put its branch before the description, for example /new feature/background-assets Add a loading indicator.');
}

export function backlogReceiptText(task: Task, start: boolean, url: string, picture: boolean) {
  return sections(heading('Saved to the backlog. Start when you’re ready'), taskTitle(task, url),
    `Nothing starts until you ${start ? 'tap Start now or ' : ''}start it on the board.`,
    picture ? 'The picture was not saved. You can add it on the task page.' : '', taskFooter(task, url));
}
