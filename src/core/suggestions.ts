import { basename, dirname } from 'node:path';
import { atomicWrite, frontMatter, textFile } from './files.ts';
import type { Proposal } from './proposals.ts';
import { isStandardRequirementFinding } from './requirements.ts';
import { detectAgentsUsed } from './skill-usage.ts';
import type { ForemanStore } from './store.ts';
import { taskCategory, type Category } from './task-kinds.ts';
import type { RunReceipt, Task, TaskEvent } from './types.ts';
import { protectedRule } from './rules.ts';

export const suggestionKinds = ['rule-add', 'skill-new', 'agent-new'] as const;
type SuggestionKind = typeof suggestionKinds[number];
type SignalKind = 'review' | 'fix round' | 'send-back' | 'plan change' | 'retry' | 'stuck' | 'Fix again' | 'review overruled' | 'procedure';
type Signal = { kind: SignalKind; text: string; count?: number };
export type EvidenceTask = { id: string; title: string; count: number; signals: SignalKind[] };
export type SuggestionMatch = { category: Category; paths: string[] }[];
export type PromptTokens = { listed: number; opened?: number };
export type ProposalInput = Pick<Proposal, 'kind' | 'title' | 'why' | 'after'> & {
  name?: string; tasks: unknown[]; expected?: unknown; procedure?: unknown; defect_class?: unknown; look_at?: unknown;
};
type Lesson = { task?: string; kind?: string; finding?: string; missed?: string[]; unused?: string[] };
type Work = { id: string; title: string; category: Category; files: string[]; finished: string; fix_rounds: number; send_backs: number; reopened: number };
export type TaskSummary = Work & { signals: Signal[] };
const day = 86400000;
const compact = (value: string, limit: number) => value.replace(/\s+/g, ' ').trim().slice(0, limit);
const distinct = <T>(values: T[]) => [...new Set(values)];
const doneTime = (events: TaskEvent[]) => events.findLast(e => e.type === 'done' || e.data.to === 'done')?.t;
const sendBack = (e: TaskEvent) => e.data.action === 'request-changes' || e.data.from === 'ready' && e.data.to === 'queued';
const planChange = (e: TaskEvent) => e.data.action === 'change-plan' || e.data.from === 'plan-ready' && e.data.to === 'planning';
const taskFiles = (task: Task, lesson?: Lesson) => distinct([...(task.files ?? []).filter(file => !lesson?.unused?.includes(file)), ...(lesson?.missed ?? [])]);
const pathKey = (path: string) => path.replace(/^\.\//, '').replace(/\/$/, '');
const pathTouches = (folder: string, file: string) => pathKey(file) === pathKey(folder) || pathKey(file).startsWith(pathKey(folder) + '/');

function reopenedTasks(tasks: Task[]) {
  const fixes = tasks.filter(t => t.title.startsWith('Fix again: ')).map(t => {
    const [note, reference] = t.request.split('\n\nThis came back after ', 2);
    return { id: reference?.split(/\s/, 1)[0], title: t.title.slice('Fix again: '.length), note, created: t.created };
  });
  return (task: Task, finished: string) => fixes.filter(f => f.created > finished && (f.id ? f.id === task.id : f.title === task.title));
}

function reviewEvidence(findings: { text: string; file?: string }[]) {
  const specific = findings.filter(finding => !isStandardRequirementFinding(finding.text));
  return specific.length ? specific : findings;
}

export async function suggestionHistory(store: ForemanStore, project: string, lessons: Lesson[], proposals: Proposal[], now = Date.now()) {
  const tasks = await store.listTasks(project);
  const applyIds = new Set(proposals.flatMap(p => p.task ? [p.task] : []));
  const files = new Map(lessons.filter(l => l.kind === 'plan-files').map(l => [l.task, l]));
  const reopened = reopenedTasks(tasks);
  const finishes = new Map<string, string>();
  const rows: { task: Task; events: TaskEvent[]; work: Work }[] = [];
  for (const task of tasks) {
    if (task.state !== 'done') continue;
    const applies = applyIds.has(task.id);
    if (!applies && (task.kind || task.proposal_id || task.proposal_ids?.length)) continue;
    const events = await store.readEvents(task.id), finished = doneTime(events);
    if (!finished || !Number.isFinite(Date.parse(finished))) continue;
    if (applies) { finishes.set(task.id, finished); continue; }
    const work = { id: task.id, title: compact(task.title, 160), category: taskCategory(task).category, files: taskFiles(task, files.get(task.id)), finished,
      fix_rounds: task.gates?.reduce((sum, gate) => sum + gate.rounds, 0) ?? 0, send_backs: events.filter(sendBack).length,
      reopened: Number(reopened(task, finished).length > 0) };
    rows.push({ task, events, work });
  }
  rows.sort((a, b) => b.work.finished.localeCompare(a.work.finished));
  const runs = new Map<string, RunReceipt[]>();
  const seenRuns = new Set<string>();
  const receipts = (await store.readUsage({ project })).filter(r => r.ended);
  const skillUsage: { runs?: Record<string, { names: string[] }> } = receipts.some(r => r.skills_used === undefined)
    ? JSON.parse(await textFile(await store.path('projects', project, 'skill-usage.json'), '{}')) : {};
  for (const r of receipts) {
    const id = runKey({ task: r.task, receipt: r });
    if (seenRuns.has(id)) continue;
    seenRuns.add(id);
    const list = runs.get(r.task) ?? [];
    const skills_used = r.skills_used ?? skillUsage.runs?.[id]?.names;
    list.push({ ...r, skills_used }); runs.set(r.task, list);
  }
  const getRuns = (task: string) => runs.get(task) ?? [];
  for (const { work } of rows) {
    const rounds = getRuns(work.id).filter(r => r.fix_gate).map(r => `${r.budget_epoch ?? ''}:${r.fix_gate}:${r.fix_round ?? r.run}`);
    work.fix_rounds = Math.max(work.fix_rounds, distinct(rounds).length);
  }
  const summary: TaskSummary[] = [];
  let bytes = 2;
  for (const { task, events, work } of rows.slice(0, 40)) {
    if (Date.parse(work.finished) < now - 90 * day) break;
    const signals: Signal[] = [];
    const add = (kind: SignalKind, source: unknown) => {
      if (typeof source !== 'string') return;
      const text = compact(source, 200);
      if (!text) return;
      const repeated = signals.find(s => s.kind === kind && s.text === text);
      if (repeated && kind !== 'procedure') repeated.count = (repeated.count ?? 1) + 1;
      else if (!repeated && signals.filter(s => s.kind === kind).length < 3) signals.push({ kind, text });
    };
    const reviews = await store.readReviews(task.id);
    const reviewEvidenceGates = new Set(reviews.map(review => review.gate));
    for (const review of reviews.filter(r => !r.reused_from && r.result === 'failed').reverse()) {
      const findings = (review.classified?.blocking ?? review.findings).filter((_, index) => !review.findings[index]?.correction);
      for (const { text, file } of reviewEvidence(findings)) {
        add('review', file && !text.includes(file) ? `${file}: ${text}` : text);
      }
    }
    const recentEvents = events.slice().reverse();
    if (!reviews.length) {
      for (const e of recentEvents) {
        if (e.type !== 'gate-finished' || e.data.status !== 'failed' || !Array.isArray(e.data.findings)) continue;
        const findings = e.data.findings.filter(finding => typeof finding?.text === 'string' && finding.text.trim());
        if (findings.length && typeof e.data.gate === 'string') reviewEvidenceGates.add(e.data.gate);
        for (const finding of reviewEvidence(findings)) add('review', finding.text);
      }
    }
    for (const e of recentEvents) {
      const gate = e.data.gate;
      if (sendBack(e)) add('send-back', e.data.note ?? e.text);
      if (planChange(e)) add('plan change', e.data.note ?? e.text);
      if (e.type === 'retried' || e.type === 'landing-retry') add('retry', e.data.note ?? e.text);
      if (e.type === 'stuck') add('stuck', e.data.note ?? e.text);
      if (work.fix_rounds && e.type === 'check-failed' && !(typeof gate === 'string' && reviewEvidenceGates.has(gate))
        && (getRuns(task.id).some(r => r.fix_gate === gate) || task.gates?.some(g => g.key === gate && g.rounds))) add('fix round', e.data.failure ?? e.text);
    }
    if (work.fix_rounds && !signals.some(s => s.kind === 'fix round')) {
      for (const gate of task.gates ?? []) if (gate.rounds && gate.status === 'failed' && !reviewEvidenceGates.has(gate.key)) add('fix round', gate.detail);
    }
    for (const fix of reopened(task, work.finished)) add('Fix again', fix.note);
    for (const lesson of lessons) if (lesson.task === task.id && lesson.kind === 'review-overruled') add('review overruled', lesson.finding);
    for (const source of [task.request, task.plan, task.result]) {
      const exact = source.split('\n').filter(line => references(line).length).slice(0, 4).join(' ');
      add('procedure', exact || source);
    }
    const row = { ...work, files: work.files.slice(0, 16).map(file => file.slice(0, 200)), signals };
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes > 24 * 1024) break;
    summary.push(row);
  }
  return { summary, work: rows.map(row => row.work), finishes, getRuns };
}

const generic = new Set(('about across added after again also before both change changes check checks code correct defect does done each ensure evidence every file files ' +
  'first from guidance have into item keep look made model must name need only pass project proposed review reviewer role rule should skill steps task tasks text ' +
  'that their them then these they thing this those tool used using want when what where which will with work working would ' +
  'always during error never test tests src sources swift java typescript javascript').split(' '));
const pathPattern = /(?:[\w.-]+\/)+[\w.-]+\/?|\b[\w-]+\.(?:[a-z][a-z\d]{0,9})\b/gi;
const words = (text: string) => distinct((text.replace(pathPattern, ' ').toLowerCase().match(/\p{L}{4,}/gu) ?? []).filter(word => !generic.has(word)));
function references(text: string) {
  const source = text.replace(/\b(?:e\.g|i\.e)\.?(?=\W|$)|\b(?:and\/or|read\/write)\b/gi, ' ');
  const paths = source.match(pathPattern) ?? [];
  const symbols = source.match(/\b(?:[a-z]+[A-Z]\w*|[A-Z]{2,}(?:_[A-Z\d]+)+|[A-Z][a-z]+[A-Z]\w*|[a-z]+_[a-z_]\w*|[\w.]+(?=\(\)))/g) ?? [];
  const commands = (source.match(/\b(?:(?:npm|pnpm|yarn|bun) +run +[\w:.-]+|(?:node|npm|npx|pnpm|yarn|bun|git|make|python[\d.]*|ruby|bash|sh|swift|xcodebuild|gradle|docker|psql|sqlite3) +(?!run\b|sure\b|sense\b|the\b|a\b|an\b)[\w./-]+)(?: +(?:--?[\w-]+|(?:[\w.-]+\/)+[\w.-]+\/?|[\w-]+\.[a-zA-Z][a-zA-Z\d]{0,9}\b))*/g) ?? [])
    .map(command => command.replace(/\.$/, ''));
  const marked = [...source.matchAll(/`([a-zA-Z_]\w*)`|`(just +[\w:-]+(?: +[\w./=-]+)*)`/g)]
    .map(m => m[1] ?? m[2]).filter(ref => !generic.has(ref.toLowerCase()) && !/^just +(?:make|read|use)\b/.test(ref));
  return distinct([...paths, ...symbols, ...commands, ...marked]);
}
function backs(key: string, text: string, exact = references(key), minimum = 1) {
  const found = exact.filter(ref => mentions(text, ref));
  if (found.length >= minimum) return true;
  // A lone command such as npm run seed:demo cannot also supply the procedure name.
  const present = new Set(words(found.length ? text.replaceAll(found[0], ' ') : text));
  return words(key).filter(word => present.has(word)).length >= 2;
}
const job = '(?:developer|engineer|programmer|architect|expert|specialist|consultant|professional|guru|authority)';
const persona = new RegExp(`\\b(?:you(?: are|'re|’re)|i am|(?:your|the) role is|(?:the|this) agent is) (?:a|an|the) [^.!?\\n]{0,70}\\b${job}\\b|` +
  '\\b(?:expert|expertise|act as|world[- ]class|seasoned|senior|renowned|highly experienced|\\d+\\+? years? of experience)\\b', 'i');
const identity = /^(?:you (?:are|serve as|have been assigned as)|your (?:role|identity) is|as (?:a|an|the) |i am )[^.!?\n]*(?:[.!?]+\s*|$)/i;
const instruction = /^(?:always|never|do|don.t|use|keep|run|avoid|write|read|prefer|ensure|require|include|set|place|add|put|preserve|skip|verify|check|confirm|trace|inspect|compare|look|test|reject|flag|report|find|follow)\b/i;
const ruleLines = (text: string | null | undefined) => (text ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
const addedLines = (before: string | null | undefined, after: string | null | undefined) => ruleLines(after).filter(line => !ruleLines(before).includes(line));
const plain = (line: string) => line.replace(/^\s*(?:[-*+] |\d+[.)] )?/, '').replace(identity, '').trim();
const tokens = (text: string) => Math.ceil(Buffer.byteLength(text) / 4);
const targetName = (proposal: Pick<Proposal, 'path' | 'kind'>) => proposal.kind.startsWith('skill-')
  ? basename(dirname(proposal.path)) : basename(proposal.path, '.md');
const defectSignals = new Set<SignalKind>(['review', 'fix round', 'Fix again', 'send-back']);
const correctionSignals = new Set<SignalKind>([...defectSignals, 'plan change', 'retry', 'review overruled']);

export function checkSuggestion(item: ProposalInput, summary: TaskSummary[], prior: Proposal[], managed: string, target: string, ownerRules = '') {
  const kind = item.kind;
  if (!item.after || typeof item.after !== 'string' || typeof item.expected !== 'string' || !item.expected.trim()) return;
  const expected = compact(item.expected, 400);
  const rule = kind === 'rule-add', skill = kind === 'skill-new';
  if (!rule && (!item.name || typeof item.name !== 'string')) return;
  let after = item.after;
  if (rule && ownerRules) {
    const ownerOnly = new Set(addedLines(managed, ownerRules));
    after = after.split(/\r?\n/).filter(line => !ownerOnly.has(line.trim())).join('\n');
  }
  const key = rule ? addedLines(managed, after).join('\n') : skill ? item.procedure : item.defect_class;
  if (typeof key !== 'string' || !key.trim() || (!rule && key.length > 240)) return;
  if ((!rule && /\n/.test(key)) || (kind === 'agent-new' && /[.!?]\s+\p{Lu}/u.test(key))) return;
  let body = key, description = '', name = '';
  if (rule) {
    if (addedLines(after, managed).length) return;
  } else {
    try {
      const parsed = frontMatter(item.after);
      body = parsed.body;
      name = String(parsed.header.name ?? '');
      description = String(parsed.header.description ?? '');
    } catch { return; }
    if (name !== item.name || !description.trim()) return;
  }
  if ([key, body, name, description, item.name ?? '', item.title, item.why, item.expected].some(text => persona.test(text))) return;
  const content = body.split('\n').map(plain).filter(Boolean);
  const steps = body.split('\n').filter(line => /^\s*\d+[.)] +\S/.test(line)).map(plain).filter(Boolean);
  const look = Array.isArray(item.look_at) ? item.look_at.filter((entry): entry is string =>
    typeof entry === 'string' && /^[\w./-]+(?:\(\))?$/.test(entry) && entry.length <= 200) : [];
  const exactSteps = references(steps.join('\n'));
  if (rule) {
    if (!content.some(line => references(line).length || instruction.test(line) && line.split(/\s+/).length >= 6)) return;
  } else if (skill) {
    if (distinct(steps).length < 3 || !exactSteps.length) return;
  } else {
    const checks = distinct(content.filter(line => instruction.test(line) && (words(line).length >= 2 || references(line).length)));
    if (!content.some(line => line.includes(key)) || !look.some(entry => content.some(line => mentions(line, entry))) || checks.filter(line => !line.includes(key)).length < 2) return;
  }
  // A command and its embedded script path are one reference.
  const procedureReferences = skill ? exactSteps.filter(ref => !exactSteps.some(other => other !== ref && mentions(other, ref))) : [];
  const ruleReferences = rule ? references(key).filter(ref => !/^[\w./-]*[./][\w./-]*$/.test(ref)) : [];
  const matched = summary.filter(t => item.tasks.includes(t.id)).flatMap(task => {
    let signals: Signal[];
    if (skill) {
      const text = [task.title, ...task.signals.map(s => s.text), ...task.files].join('\n');
      if (!backs(key, text, procedureReferences, 2)) return [];
      signals = [{ kind: 'procedure', text: task.title }];
    } else {
      signals = task.signals.filter(s => rule ? correctionSignals.has(s.kind) && backs(key, s.text, ruleReferences)
        : defectSignals.has(s.kind) && (backs(key, s.text) || look.some(entry =>
          references(s.text).some(ref => pathTouches(entry.replace(/\(\)$/, ''), ref)))));
    }
    return signals.length ? [{ task, signals }] : [];
  });
  if (matched.length < (skill ? 2 : 3)) return;
  const keyWords = words(key);
  for (const p of prior) {
    if (p.status !== 'rejected' || p.kind !== kind) continue;
    const earlierKey = p.key ?? (rule ? addedLines(p.before, p.after).join('\n') : p.title);
    const earlier = words(earlierKey);
    const shared = keyWords.filter(word => earlier.includes(word)).length;
    const same = (!rule && targetName(p) === item.name) || earlierKey === key || shared > 0 && shared * 2 >= Math.min(keyWords.length, earlier.length);
    if (same && !matched.some(({ task }) => task.finished > (p.decided ?? p.created))) return;
  }
  const evidence_tasks = matched.map(({ task, signals }) => ({
    id: task.id, title: task.title, count: signals.reduce((total, signal) => total + (signal.count ?? 1), 0), signals: distinct(signals.map(signal => signal.kind)),
  }));
  const match = distinct(matched.map(({ task }) => task.category)).map(category => ({
    category, paths: distinct(matched.filter(({ task }) => task.category === category).flatMap(({ task }) => task.files)),
  }));
  const listed = rule ? tokens(key) : tokens(`${name}: ${description.replace(/\s+/g, ' ')} — ${target}\n`);
  return { after, expected, key, evidence: evidence_tasks.map(task => task.id), evidence_tasks, match,
    prompt_tokens: rule ? { listed } : { listed, opened: tokens(body) } };
}

function mentions(text: string, reference: string) {
  if (reference.includes(' ')) {
    const parts = text.replace(/\.(?=\s|$)/g, '').split(/[^\w./=: -]+/);
    return parts.some(part => ` ${part} `.includes(` ${reference} `));
  }
  const parts = text.split(/[^\w./-]+/);
  return parts.some(part => pathTouches(reference.replace(/\(\)$/, ''), part.replace(/\.$/, '')));
}

type WorkScore = { tasks: number; fix_rounds: number; send_backs: number; reopened: number };
type Impact = { state: 'applying' | 'unknown' | 'adopted'; id: string; adopted_at?: string; before?: WorkScore; after?: WorkScore;
  used?: number; no_benefit?: boolean; unused?: boolean; waiting?: boolean };
type ImpactFile = { version: 1; items: Impact[]; runs: Record<string, string[] | null> };
const impactPath = (store: ForemanStore, project: string) => store.path('projects', project, 'suggestion-impact.json');
const readImpact = async (store: ForemanStore, project: string): Promise<ImpactFile> => {
  const saved = JSON.parse(await textFile(await impactPath(store, project), '{}'));
  return saved.version === 1 ? saved : { version: 1, items: [], runs: {} };
};
const removalKind = { 'rule-add': 'rule-remove', 'skill-new': 'skill-remove', 'agent-new': 'agent-remove' } as const;
function removesRule(key: string, before: string, after: string) {
  const removed = addedLines(after, before);
  return removed.length > 0 && !addedLines(before, after).length && ruleLines(key).every(line => removed.includes(line))
    && removed.every(line => ruleLines(key).includes(line));
}
function adoptedProposals(proposals: Proposal[]) {
  return proposals.filter(p => suggestionKinds.some(kind => kind === p.kind) && p.match && p.key && ['applying', 'approved'].includes(p.status) && !proposals.some(other =>
    other.kind === removalKind[p.kind as SuggestionKind] && other.status === 'approved' && other.path === p.path && other.created > p.created
      && (p.kind !== 'rule-add' || ruleLines(p.key).every(line => addedLines(other.after, other.before).includes(line)))));
}
const matches = (match: SuggestionMatch, t: Work) => match.some(m => m.category === t.category && (!m.paths.length || t.files.some(f => m.paths.includes(f))));
const score = (list: Work[]): WorkScore => {
  const average = (key: 'fix_rounds' | 'send_backs' | 'reopened') => list.length ? list.reduce((sum, task) => sum + task[key], 0) / list.length : 0;
  return { tasks: list.length, fix_rounds: average('fix_rounds'), send_backs: average('send_backs'), reopened: average('reopened') };
};
const total = (s: WorkScore) => s.fix_rounds + s.send_backs + s.reopened;
type MatchingRun = { task: string; receipt: RunReceipt };

export function measureSuggestion(p: Proposal, finished: string | undefined, work: Work[], getRuns: (task: string) => RunReceipt[], agents: ImpactFile['runs'], now = Date.now()): Impact {
  const id = p.id;
  if (p.status === 'applying') return { id, state: 'applying' };
  if (!finished || !Number.isFinite(Date.parse(finished))) return { id, state: 'unknown' };
  const relevant = work.filter(t => t.id !== p.task && matches(p.match ?? [], t));
  const before = score(relevant.filter(t => t.finished < finished).sort((a, b) => b.finished.localeCompare(a.finished)).slice(0, 20));
  const afterWork = relevant.filter(t => t.finished > finished), after = score(afterWork);
  const beforeTotal = total(before), afterTotal = total(after);
  if (p.kind === 'rule-add') {
    const waiting = before.tasks < 8 || after.tasks < 20 && (after.tasks < 8 || now - Date.parse(finished) < 30 * day);
    const no_benefit = !waiting && (beforeTotal > 0 || afterTotal > 0)
      && (['fix_rounds', 'send_backs', 'reopened'] as const).every(key => after[key] >= before[key]);
    return { id, state: 'adopted', adopted_at: finished, before, after, no_benefit, waiting };
  }
  const no_benefit = before.tasks > 0 && after.tasks >= 8 && afterTotal >= beforeTotal && (beforeTotal > 0 || afterTotal > 0);
  const result = { id, state: 'adopted' as const, adopted_at: finished, before, after, no_benefit };
  const skill = p.kind === 'skill-new', name = targetName(p);
  const runs = matchingRuns(afterWork, finished, getRuns);
  const used = runs.filter(run => (skill ? run.receipt.skills_used : agents[runKey(run)])?.includes(name)).length;
  const measured = new Set(runs.filter(run => skill ? run.receipt.skills_used !== undefined : Array.isArray(agents[runKey(run)])).map(run => run.task));
  const complete = runs.every(run => skill ? run.receipt.skills_used !== undefined : Array.isArray(agents[runKey(run)]));
  return { ...result, used, unused: complete && measured.size >= 10 && used === 0 };
}

function matchingRuns(work: Work[], finished: string, getRuns: (task: string) => RunReceipt[]): MatchingRun[] {
  return work.flatMap(task => getRuns(task.id).filter(run => run.ended && run.started >= finished)
    .map(receipt => ({ task: task.id, receipt })));
}
const runKey = ({ task, receipt }: MatchingRun) => `${task}:${receipt.run}:${receipt.started}`;

export async function suggestionImpact(store: ForemanStore, project: string, proposals: Proposal[], history: Awaited<ReturnType<typeof suggestionHistory>>) {
  const cached = await readImpact(store, project), { work, finishes, getRuns } = history;
  const adopted = adoptedProposals(proposals), candidates = new Map<string, MatchingRun>();
  for (const p of adopted) {
    const finished = p.task && finishes.get(p.task);
    if (p.status !== 'approved' || p.kind !== 'agent-new' || !finished) continue;
    for (const run of matchingRuns(work.filter(t => t.finished > finished && matches(p.match!, t)), finished, getRuns)) candidates.set(runKey(run), run);
  }
  const runs: ImpactFile['runs'] = Object.create(null);
  let scans = 0, bytes = 0;
  for (const key of candidates.keys()) {
    if (!Object.hasOwn(cached.runs, key)) continue;
    runs[key] = cached.runs[key];
    bytes += Buffer.byteLength(JSON.stringify([key, runs[key]]));
  }
  for (const [key, run] of candidates) {
    if (scans >= 40 || bytes >= 384 * 1024) break;
    if (Object.hasOwn(runs, key)) continue;
    scans++;
    const { transcript } = await store.readRunFiles(run.task, run.receipt.run);
    runs[key] = transcript.trim() ? detectAgentsUsed(transcript) : null;
    bytes += Buffer.byteLength(JSON.stringify([key, runs[key]]));
  }
  const items = adopted.map(p => measureSuggestion(p, p.task ? finishes.get(p.task) : undefined, work, getRuns, runs));
  if (items.length || cached.items.length) await atomicWrite(await impactPath(store, project), JSON.stringify({ version: 1, items, runs }));
  return items;
}

export async function readSuggestionImpact(store: ForemanStore, project: string, proposals: Proposal[]) {
  const { items } = await readImpact(store, project);
  return Promise.all(adoptedProposals(proposals).map(async (p): Promise<Impact> => {
    if (p.status === 'applying') return { id: p.id, state: 'applying' };
    const task = p.task ? await store.getTask(p.task).catch(error => {
      if (error.status !== 404) throw error;
    }) : undefined;
    const finished = task?.project === project && task.state === 'done' ? doneTime(await store.readEvents(task.id)) : undefined;
    if (!finished || !Number.isFinite(Date.parse(finished))) return { id: p.id, state: 'unknown' };
    return items.find(item => item.id === p.id && item.adopted_at === finished && (p.kind !== 'rule-add' || item.waiting !== undefined))
      ?? { id: p.id, state: 'adopted' };
  }));
}

export function flaggedRemovals(proposals: Proposal[], impact: Impact[]) {
  const flagged = new Set(impact.filter(item => item.no_benefit || item.unused).map(item => item.id));
  const ruleRemovals = proposals.filter(p => p.kind === 'rule-remove' && ['open', 'applying', 'rejected'].includes(p.status));
  return proposals.filter(p => {
    if (!flagged.has(p.id)) return false;
    if (p.kind !== 'rule-add') return true;
    const lines = ruleLines(p.key);
    return lines.length > 0 && !protectedRule(p.key!) && !ruleRemovals.some(removal => {
      if (removal.project !== p.project || removal.path !== p.path) return false;
      const removed = addedLines(removal.after, removal.before);
      return lines.every(line => removed.includes(line));
    });
  }).map(p => ({
    kind: removalKind[p.kind as SuggestionKind], name: targetName(p), key: p.key!, evidence: p.evidence ?? [], title: p.title,
  }));
}

export function flaggedRemoval(item: ProposalInput, managed: string, flagged: ReturnType<typeof flaggedRemovals>) {
  return flagged.find(p => p.kind === item.kind && (p.kind === 'rule-remove'
    ? typeof item.after === 'string' && removesRule(p.key, managed, item.after) : p.name === item.name));
}
