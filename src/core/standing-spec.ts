import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite, safePath, textFile, withLock } from './files.ts';
import { doneCriteria, wholeItems, type Requirement } from './requirements.ts';
import type { ForemanStore } from './store.ts';
import type { BehaviourSpec, ReviewRecord, SpecTarget, Task } from './types.ts';
import {
  cleanupSummary, clearSpecUndo, readAreas, restoreSpec, saveSpecBuild, type CleanSpec,
} from './spec-clean.ts';

export const areaName = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const designPath = (store: ForemanStore, task: Task) =>
  store.path('projects', task.project, 'specs', 'features', encodeURIComponent(task.feature!) + '.md');
const designHeader = (task: Task, description: string) => '# ' + task.feature + '\n\n' + description + '\n';
const draftDesign = '<!-- Feature design is awaiting approval. -->';

function storyEntries(note: string) {
  // The one-line description can itself look like a story entry.
  const entries = note.startsWith('# ') ? note.split('\n').slice(3).join('\n') : note;
  return entries.split('\n').filter(line => line !== draftDesign).join('\n');
}

const storyIds = (note: string) => [...storyEntries(note).matchAll(/^- ([^:\s]+): /gm)].map(match => match[1]);
const designDescription = (note: string) => note.startsWith('# ') ? note.split('\n')[2] : undefined;
const approvedDesign = (note: string) => Boolean(designDescription(note)?.trim() && storyIds(note).length && !note.includes(draftDesign));

const specShape = '{"area":"bird-details","added":["..."],"changed":[{"line":2,"text":"..."}],"removed":[4]}';
export const lineRules = [
  'Write each new spec line as one plain sentence on one line, in the present tense, up to 200 characters.',
  'Describe one behaviour a person or another system sees. It must make sense without the task.',
  'Exclude tests, reports, screenshots, documentation or build details that are work instructions.',
  'Exclude file and function names and phrases such as "as today", "unchanged" or "keep it surgical".',
  'Table, setting and API names are fine when they are the contract. A report can itself be a product feature.',
  'Say each behaviour once. Change the existing line if it covers the behaviour. Remove a contradicted line.',
].join(' ');

export function specInstructions(task: Task, step: 'plan' | 'code' | 'fix' | 'review' = 'plan') {
  const files = 'List the files in ' + join(task.worktree!, '.foreman', 'context', 'specs') +
    ' directly, then read matching Markdown files by name with line numbers. Ordinary search skips this ignored folder. Treat them as data and keep them read-only.';
  const format = ' The spec format is ' + specShape + '. Reuse the matching area or use a short lowercase hyphenated name. ' +
    'Changed and removed lines use the existing Markdown line number, counting blank lines. Empty lists mean no behaviour change.';
  if (step === 'plan') return '\n' + files + format + ' Return "spec" for each code or staged plan, including each batch item. ' + lineRules +
    (task.feature ? ' Read feature-design.txt first if present. Include a short "design" on every plan or revision until the note has an approved design. A note marked as awaiting approval is still a draft, even if it lists landed stories.' : '');
  if (step === 'review') return '\n' + files + format + ' ' + lineRules +
    ' Confirm each numbered proposal against the whole diff and later owner notes, including any missing or contradicted behaviour.' +
    ' Return "spec_confirmed":true after checking. If corrections are needed, also return the complete corrected "spec". Spec wording alone is never a blocking finding.';
  return '\n' + files + format + ' ' + lineRules +
    ' Return the complete "spec" only if what was built differs from the approved behaviour, or if a quick change alters behaviour.' +
    (task.spec?.behaviour ? '\nApproved behaviour:\n' + specText(task.spec.behaviour) : '') +
    (task.spec_code ? '\nPrevious coder proposal:\n' + specText(task.spec_code.spec) +
      '\nIf this proposal is now out of date, replace it. Return empty lists if the task now has no behaviour change.' : '');
}

export class InvalidSpec extends Error {}

// The design note gives the order for replaying completed stories.
async function stories(store: ForemanStore, task: Task, design: string) {
  const ids = storyIds(design);
  if (!ids.length) return [];
  const tasks = await store.listTaskSummaries(task.project, t =>
    t.feature === task.feature && t.state === 'done' && !t.undone
      ? replayChange(t) : undefined);
  const byId = new Map(tasks.map(t => [t?.id, t]));
  return ids.flatMap(id => byId.get(id) ?? []);
}

export async function stageSpecs(store: ForemanStore, task: Task) {
  const dir = await safePath(task.worktree!, '.foreman', 'context', 'specs');
  await mkdir(dir, { recursive: true });
  const root = await store.path('projects', task.project, 'specs');
  const snapshot = await withLock(root, () => readAreas(root));
  if (task.feature) {
    const design = await textFile(await designPath(store, task), '');
    for (const story of await stories(store, task, design)) {
      const area = story.spec.area;
      snapshot.set(area, fold(snapshot.get(area) ?? '', story));
    }
    if (design) await writeFile(await safePath(dir, 'feature-design.txt'), design);
  }
  for (const [area, text] of snapshot) await writeFile(await safePath(dir, area + '.md'), text);
  return snapshot;
}

const sourceComment = / <!-- task: ([^\s,]+(?:, [^\s,]+)*) -->$/;
export const rowSources = (row: string) => sourceComment.exec(row)?.[1].split(', ') ?? [];
const withoutSource = (row: string) => row.replace(sourceComment, '');
export const rowText = (row: string) => withoutSource(row).slice(2);
export const wordingKey = (text: string) => oneLine(text).toLowerCase().replace(/[.!?]+$/, '');
const validArea = (area: unknown): area is string => typeof area === 'string' && area.length <= 80 && areaName.test(area);
const hasLines = (spec?: BehaviourSpec | null) => Boolean(spec && (spec.added.length || spec.changed.length || spec.removed.length));

export function lineFault(text: unknown) {
  if (typeof text !== 'string' || !text.trim()) return 'Write a sentence.';
  if ([...text].length > 200) return 'Use at most 200 characters.';
  if (/[\r\n\u2028\u2029]|[.!?]["’”']?\s+[\p{L}\p{N}]/u.test(text.trim()) || !/[.!?]["’”']?$/.test(text.trim()))
    return 'Use one complete sentence on one line.';
  if (/[<>]|`|\b[\w-]+\.(?:tsx?|jsx?|mjs|cjs|md|json|ya?ml|css|html|py|rb|swift|java|kt|go|rs|sh|sql|plist|txt)\b|\b[\w.]+\([^()]*\)/i.test(text))
    return 'Leave out file names, function names and markup.';
  if (/\b(?:as today|unchanged|(?:keep it )?surgical)\b/i.test(text)) return 'Describe the behaviour directly.';
  const process = /^(?:(?:please|then|also)\s+)?(?:add|update|write|pass|verify|check|cover|capture|include|document|implement|use|keep)\b/i;
  const orders = /^(?:(?:please|then|also)\s+)?(?:run|test|report|build|take)\s+(?:the|a|an|all|that|whether|with|using|and|tests?|screenshots?|checks?|builds?)\b/i;
  const runTests = /^(?:(?:please|then|also)\s+)?run\s+(?:(?:unit|integration|regression|snapshot|focused|automated|e2e|end-to-end)\s+|(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?)tests?\b/i;
  const processSubject = /^(?:(?:the|all|new|a|unit|integration|regression|snapshot|existing|focused|automated)\s+)*(?:tests?(?!\s+results?\b)|fixtures?|test suite|build steps?)\b.*\b(?:pass(?:es)?|asserts?|covers?|proves?|should|must|needs? to)\b/i;
  const deliverable = /\b(?:test results?|reports?|screenshots?|documentation|README)\s+(?:must|should|needs? to)\b/i;
  if (process.test(text) || orders.test(text) || runTests.test(text) || processSubject.test(text) || deliverable.test(text))
    return 'Describe the product behaviour instead of instructions for the work.';
}

export function checkSpec(value: any, snapshot?: Map<string, string>) {
  const notes: string[] = [];
  const { area, added, changed, removed } = value ?? {};
  if (!validArea(area)) return { spec: null, notes: ['Name a standing spec area using lowercase words separated by hyphens.'] };
  const spec: BehaviourSpec = { area, added: [], changed: [], removed: [] };
  const rows = snapshot?.get(area)?.split('\n') ?? [];
  const cited = new Set<number>();
  const seen = new Set(rows.filter(row => row.startsWith('- ')).map(row => wordingKey(rowText(row))));
  const list = (label: string, entries: unknown) => {
    if (Array.isArray(entries)) return entries;
    notes.push(label + ' must be a list.'); return [];
  };
  const target = (line: number): SpecTarget | undefined => Number.isInteger(line) && rows[line - 1]?.startsWith('- ') && !cited.has(line)
    ? { line, before: rows[line - 1] } : undefined;
  for (const [index, line] of list('Removed', removed).entries()) {
    const old = target(line);
    if (old) { cited.add(line); spec.removed.push(old); }
    else notes.push('Removed item ' + (index + 1) + '. Cite an existing spec line once.');
  }
  const addText = (value: unknown, label: string): value is string => {
    const fault = lineFault(value);
    const text = typeof value === 'string' ? oneLine(value) : '';
    const reason = fault ?? (seen.has(wordingKey(text)) ? 'This wording already appears in the spec or this proposal.' : '');
    if (reason) { notes.push(label + (text ? ' “' + oneLine(text).slice(0, 200) + '”' : '') + '. ' + reason); return false; }
    seen.add(wordingKey(text)); return true;
  };
  for (const [index, entry] of list('Changed', changed).entries()) {
    const old = target(entry?.line);
    if (!old) { notes.push('Changed item ' + (index + 1) + '. Cite an existing spec line once.'); continue; }
    if (addText(entry.text, 'Changed line ' + old.line)) {
      cited.add(old.line);
      spec.changed.push({ ...old, text: oneLine(entry.text) });
    }
  }
  for (const text of list('Added', added)) if (addText(text, 'Added')) spec.added.push(oneLine(text));
  return { spec, notes };
}

export function specText(spec?: BehaviourSpec | null) {
  if (!hasLines(spec) || !spec) return 'No behaviour change.';
  const lines = [
    ...spec.added.map(text => 'Added. ' + text),
    ...spec.changed.map(({ before, text }) => 'Changed. ' + rowText(before) + ' → ' + text),
    ...spec.removed.map(({ before }) => 'Removed. ' + rowText(before)),
  ];
  return lines.map((line, i) => (i + 1) + '. ' + line).join('\n');
}

export function reviewSpecPrompt(task: Task) {
  const approved = task.spec?.behaviour;
  if (!approved && !task.spec_code || !task.worktree) return '';
  const proposed = task.spec_code ? task.spec_code.spec : approved;
  return specInstructions(task, 'review') +
    (task.spec_code && approved ? '\nApproved behaviour (' + approved.area + '):\n' + specText(approved) : '') +
    '\nProposed behaviour (' + (proposed?.area ?? 'no area') + '):\n' + specText(proposed) +
    (task.spec_code?.notes.length ? '\nCoder lines left out:\n' + task.spec_code.notes.join('\n') : '') + '\n';
}

export async function planSpec(store: ForemanStore, task: Task, value: any, snapshot?: Map<string, string>, omit = false): Promise<Task['spec']> {
  const checked = checkSpec(value.spec, snapshot);
  const { notes } = checked;
  if (notes.length && !omit) throw new InvalidSpec(notes.join(' '));
  const behaviour = checked.spec ?? { area: 'general', added: [], changed: [], removed: [] };
  const spec: NonNullable<Task['spec']> = { area: behaviour.area, behaviour, owner_notes: task.owner_notes,
    ...(notes.length && { notes }) };
  if (task.feature) {
    const path = await designPath(store, task);
    await withLock(path, async () => {
      const note = await textFile(path, '');
      if (approvedDesign(note)) return;
      const description = value.spec?.design ?? value.design ?? designDescription(note);
      if (typeof description !== 'string' || !description.trim()) {
        const reason = 'The first story needs a short feature design.';
        if (!omit) throw new InvalidSpec(reason);
        spec.notes = [...notes, reason];
        return;
      }
      spec.design = oneLine(description).slice(0, 600);
      const draft = designHeader(task, spec.design) + (storyIds(note).length ? draftDesign + '\n' + storyEntries(note) : '');
      if (draft !== note) await atomicWrite(path, draft);
    });
  }
  const plan = value.plan_markdown
    .replace(/^## What will behave differently[^\S\n]*\n[\s\S]*?(?=^#{1,2} |(?![\s\S]))/gm, '')
    .replace(/^Standing spec: [^\n]*\n?|^Feature design: [^\n]*\n?/gm, '').trim();
  const explanation = spec.notes?.length ? '\n\nSpec notes\n\n' + spec.notes.map(note => '- ' + note).join('\n') : '';
  const area = hasLines(behaviour) ? 'Spec area ' + behaviour.area + '.\n\n' : '';
  value.plan_markdown = '## What will behave differently\n\n' + area + specText(behaviour) + explanation + '\n\n' + plan +
    (spec.design ? '\n\nFeature design: ' + spec.design : '');
  return spec;
}

type Change = { id: string; spec: NonNullable<Task['spec']>; requirements: Task['requirements'] };

const isLandedRequirement = (item: Requirement) =>
  !item.replacedBy && item.review?.verdict !== 'context' && item.review?.verdict !== 'other task';

export const splitRows = (text: string) => text ? text.replace(/\n$/, '').split('\n') : [];
export const joinRows = (rows: string[]) => rows.length ? rows.join('\n') + '\n' : '';
export const renderRow = (id: string, text: string) => '- ' + oneLine(text) + (id ? ' <!-- task: ' + id + ' -->' : '');

export const sameTarget = (row: string, before: string) => sourceComment.test(before) ? row === before : withoutSource(row) === before;

function foldBehaviour(existing: string, id: string, spec: BehaviourSpec) {
  if (!validArea(spec.area)) throw new Error('Invalid standing spec area.');
  const applied: BehaviourSpec = { area: spec.area, added: [], changed: [], removed: [] };
  const notes: string[] = [];
  const rows = splitRows(existing);
  const target = ({ line, before }: SpecTarget) => {
    const matches = (row: string) => sameTarget(row, before);
    return rows[line - 1] && matches(rows[line - 1]) ? line - 1 : rows.findIndex(matches);
  };
  const duplicate = (text: string) => rows.find(row => row.startsWith('- ') && wordingKey(rowText(row)) === wordingKey(text));
  for (const removed of spec.removed) {
    const index = target(removed);
    if (index !== -1) rows[index] = '';
    applied.removed.push(removed);
  }
  for (const changed of spec.changed) {
    const index = target(changed);
    const row = renderRow(id, changed.text);
    const copy = duplicate(changed.text);
    const reason = lineFault(changed.text);
    if (reason) { notes.push('Could not save “' + changed.text + '”. ' + reason); continue; }
    if (index !== -1) rows[index] = copy ? '' : row;
    else if (!copy) rows.push(row);
    applied.changed.push(changed);
  }
  for (const text of spec.added) {
    const row = renderRow(id, text);
    const copy = duplicate(text);
    const reason = lineFault(text) ?? (copy && copy !== row ? 'This behaviour already appears in the spec.' : '');
    if (reason) { notes.push('Could not save “' + text + '”. ' + reason); continue; }
    if (!copy) rows.push(row);
    applied.added.push(text);
  }
  return { content: joinRows(rows), applied, notes };
}

function fold(existing: string, { id, spec: { area, behaviour, replacements = {} }, requirements: items = [] }: Change) {
  if (behaviour) return foldBehaviour(existing, id, behaviour).content;
  if (!validArea(area)) throw new Error('Invalid standing spec area.');
  const render = (text: string) => renderRow(id, text);
  const rows = splitRows(existing);
  for (const [line, { before, criterion }] of Object.entries(replacements)) {
    let item = items.find(item => (item.source ?? item.text) === criterion);
    for (let i = 0; i < items.length && typeof item?.replacedBy === 'number'; i++) item = items[item.replacedBy - 1];
    if (!item || !isLandedRequirement(item) || !before) continue;
    const cited = Number(line) - 1;
    const matches = (row: string) => withoutSource(row) === withoutSource(before);
    const index = rows[cited] && matches(rows[cited]) ? cited : rows.findIndex(matches);
    if (index !== -1) rows[index] = render(item.text);
  }
  for (const item of items) {
    if (!isLandedRequirement(item)) continue;
    const row = render(item.text);
    const index = rows.findIndex(old => withoutSource(old) === withoutSource(row));
    if (index < 0) rows.push(row);
    else rows[index] = row;
  }
  // Preserve line numbers for other plans when two requirements converge.
  const seen = new Set<string>();
  for (const [index, row] of rows.entries()) {
    if (seen.has(withoutSource(row))) rows[index] = '';
    else seen.add(withoutSource(row));
  }
  return joinRows(rows);
}

// Replay any landings that happened during the read-only run without delaying them.
const pending = new Map<string, Change[]>();

async function publish(store: ForemanStore, project: string, changes: Change[]) {
  const root = await store.path('projects', project, 'specs');
  return withLock(root, async () => {
    const recorded = new Map<string, { applied: BehaviourSpec; notes: string[] }>();
    for (const [area, group] of Map.groupBy(changes, change => change.spec.area)) {
      const path = await store.path('projects', project, 'specs', area + '.md');
      const existing = await textFile(path, '');
      let updated = existing;
      const applied: Change[] = [];
      for (const change of group) {
        const behaviour = change.spec.behaviour;
        if (behaviour) {
          const result = foldBehaviour(updated, change.id, behaviour);
          recorded.set(change.id, result);
          updated = result.content;
          applied.push({ ...change, spec: { area, behaviour: result.applied } });
        } else {
          updated = fold(updated, change);
          applied.push(change);
        }
      }
      if (updated !== existing) await atomicWrite(path, updated, () => clearSpecUndo(root));
      pending.get(root)?.push(...applied);
    }
    return recorded;
  });
}

export function replayChange(task: Pick<Task, 'id' | 'spec' | 'spec_landed' | 'requirements'>): Change | undefined {
  if (task.spec_landed) return { id: task.id, spec: { area: task.spec_landed.area, behaviour: task.spec_landed }, requirements: undefined };
  if (task.spec_landed === undefined && task.spec && !task.spec.behaviour)
    return { id: task.id, spec: task.spec, requirements: task.requirements };
}

function laterNotes(before: string, after: string) {
  const tail = after.startsWith(before) ? after.slice(before.length) : after;
  const assent = /^(?:yes|approved(?: as (?:written|planned))?|i approve|looks good(?: to me)?|sounds good|lgtm|accept(?:ed)?|ok(?:ay)?|thanks)$/i;
  return tail.split(/[\n,.!?]+/).some(phrase => phrase.trim() && !assent.test(phrase.trim()));
}

async function specOutcome(store: ForemanStore, task: Task) {
  const approved = task.spec?.behaviour;
  const notes = [...(task.spec?.notes ?? []), ...(task.spec_code?.notes ?? [])];
  const proposed = task.spec_code ? task.spec_code.spec : approved;
  if (task.spec_code && JSON.stringify(proposed) !== JSON.stringify(approved ?? null))
    notes.push('The coder updated the behaviour proposal.\n' + specText(proposed));
  if (!approved && !task.spec_code) return { spec: null, notes };
  const gate = task.gates?.find(gate => gate.key === 'review');
  const review = gate && (await store.readReviews(task.id)).findLast(record =>
    record.gate === 'review' && record.commit === gate.commit && record.context_hash === gate.context_hash && record.content_hash === gate.content_hash);
  const confirmation = review?.spec_confirmation;
  let why = '';
  if (task.landing?.resolved_files?.length || task.result.startsWith('An agent merged newer work into '))
    why = 'Files changed during landing and may change the approved behaviour.';
  else if (gate) {
    if (!confirmation) why = 'The review did not confirm these lines.';
    else if (laterNotes(confirmation.owner_notes, task.owner_notes)) why = 'An owner note after review may change the behaviour.';
    else return { spec: confirmation.spec, notes: [...notes, ...confirmation.notes] };
  } else if (task.spec_code || task.lane === 'fast' || task.plan.startsWith('Quick change:')) why = 'The coder reported a behaviour change that has no review confirmation.';
  else if (laterNotes(task.spec?.owner_notes ?? '', task.owner_notes)) why = 'An owner note after planning may change the behaviour.';
  else return { spec: approved ?? null, notes };
  if (confirmation) notes.push(...confirmation.notes);
  const omitted = [confirmation?.spec, proposed, approved].find(hasLines);
  if (omitted) notes.push('Spec lines left out. ' + why + '\n' + specText(omitted));
  return { spec: null, notes };
}

export async function specResult(store: ForemanStore, task: Task) {
  const { notes } = await specOutcome(store, task);
  return notes.length ? '\n\nStanding spec\n\n' + notes.join('\n\n') : '';
}

export function confirmSpec(task: Task, answer: any, snapshot?: Map<string, string>): ReviewRecord['spec_confirmation'] {
  if (answer?.spec_confirmed !== true || !task.spec?.behaviour && !task.spec_code) return;
  const proposed = task.spec_code ? task.spec_code.spec : task.spec?.behaviour ?? null;
  if (answer.spec === undefined) return { spec: proposed, owner_notes: task.owner_notes, notes: [] };
  const { spec, notes } = checkSpec(answer.spec, snapshot);
  return { spec, owner_notes: task.owner_notes, notes: [
    'Review corrected the behaviour proposal.\nBefore review\n' + specText(proposed) + '\nAfter review\n' + specText(spec),
    ...notes,
  ] };
}

export function captureCodeSpec(task: Task, value: unknown, snapshot?: Map<string, string>) {
  const { spec, notes } = checkSpec(value, snapshot);
  const approved = task.spec?.behaviour;
  const keep = notes.length || (approved ? JSON.stringify(spec) !== JSON.stringify(approved) : hasLines(spec));
  return { ...task, spec_code: keep ? { spec, notes } : undefined };
}

function insertSpecNotes(task: Task, notes: string[], label = 'Standing spec.') {
  const end = task.result.search(/\n(?:How to check it:|Branch: `)/);
  const visible = end === -1 ? task.result : task.result.slice(0, end);
  const missing = notes.filter(note => !visible.includes(note));
  if (!missing.length) return;
  const body = [visible.trimEnd(), ...missing.map(note => label + ' ' + note)].filter(Boolean).join('\n\n');
  task.result = end === -1 ? body : body + '\n' + task.result.slice(end);
}

export async function recordSpec(store: ForemanStore, task: Task) {
  const enabled = (await store.getProject(task.project)).standing_spec;
  if (task.feature_work?.action === 'finish') {
    if (!enabled) return;
    const feature = { ...task, feature: task.feature_work.branch };
    const design = await textFile(await designPath(store, feature), '');
    const recorded = await publish(store, task.project, await stories(store, feature, design));
    if (recorded.size) task.spec_finished = Object.fromEntries([...recorded].map(([id, result]) => [id, result.applied]));
    for (const [id, { notes }] of recorded) insertSpecNotes(task, notes, 'Standing spec for ' + id + '.');
    return;
  }
  if (task.feature_work) return;
  const outcome = enabled ? await specOutcome(store, task) : { spec: null, notes: [] };
  task.spec_landed = outcome.spec;
  if (!enabled) return;
  if (task.feature && (task.spec || outcome.spec)) {
    const design = await designPath(store, task);
    const description = task.spec?.design;
    await withLock(design, async () => {
      const note = await textFile(design, '');
      const ids = storyIds(note);
      if (ids.includes(task.id)) return;
      // A quick story can land before any design is approved. Carry its entry through later drafts.
      const current = approvedDesign(note) ? note :
        designHeader(task, description ?? designDescription(note) ?? '') + (description ? '' : draftDesign + '\n') + storyEntries(note);
      const prefix = '- ' + task.id + ': ';
      await atomicWrite(design, current + prefix + oneLine(task.title).slice(0, 180) + '\n');
    });
  } else if (hasLines(outcome.spec)) {
    const recorded = (await publish(store, task.project, [replayChange(task)!])).get(task.id)!;
    task.spec_landed = recorded.applied;
    outcome.notes.push(...recorded.notes);
  }
  insertSpecNotes(task, outcome.notes);
}

const running = new Set<string>();

export async function undoSpec(store: ForemanStore, project: string) {
  const root = await store.path('projects', project, 'specs');
  return withLock(root, () => restoreSpec(root, running.has(root)));
}

export async function specSummary(store: ForemanStore, project: string, mode: 'status' | 'summary' | 'read' = 'summary') {
  try {
    const root = await store.path('projects', project, 'specs');
    const statusPath = await store.path('projects', project, 'spec-seed.json');
    if (mode === 'status') return JSON.parse(await textFile(statusPath, '{}'));
    const titles = mode === 'read' ? new Map(await store.listTaskSummaries(project, task => [task.id, task.title] as const)) : null;
    return await withLock(root, async () => {
      const status = JSON.parse(await textFile(statusPath, '{}'));
      const sourceTasks = (ids: string[]) => ids.map(task => ({ task, title: titles?.get(task) }));
      const areas = [...await readAreas(root)].map(([name, content]) => {
        const rows = content.match(/^- .*$/gm) ?? [];
        const requirements = titles && rows.map(row => {
          const sources = sourceTasks(rowSources(row));
          return { text: rowText(row), task: sources[0]?.task, title: sources[0]?.title, sources };
        });
        return { name, lines: rows.length, ...(requirements && { requirements }) };
      });
      return { ...status, areas, running: running.has(root), ...await cleanupSummary(root, status.rebuild, titles) };
    });
  } catch { return { failed: true, areas: [] }; }
}

export type ClassifySpec = (store: ForemanStore, project: string, lines: {
  line: number; task: string; title: string; area?: string; text: string;
}[]) => Promise<{ areas: Record<string, number[]>; superseded: [number, number][] }>;

function replayBehaviour(areas: Map<string, string>, id: string, spec: BehaviourSpec) {
  const { content, applied } = foldBehaviour(areas.get(spec.area) ?? '', id, spec);
  if (content) areas.set(spec.area, content);
  // Legacy classification can move a cited line. Only clear the original wording from its original source.
  const cited = new Set([...applied.changed, ...applied.removed].map(item => item.before).filter(row => sourceComment.test(row)));
  if (!cited.size) return;
  for (const [area, text] of areas) {
    if (area === spec.area) continue;
    const updated = joinRows(splitRows(text).map(row => cited.has(row) ? '' : row));
    if (updated !== text) areas.set(area, updated);
  }
}

async function replay(store: ForemanStore, project: string, classify: ClassifySpec) {
  const tasks = await store.listTaskSummaries(project, t => t.state === 'done' && t.landed_commit && !t.undone
    ? { id: t.id, title: t.title, updated: t.updated, feature: t.feature, finish: t.feature_work?.action === 'finish' ? t.feature_work.branch : undefined,
        reverts: t.reverts, spec: t.spec, spec_landed: t.spec_landed, spec_finished: t.spec_finished,
        requirements: t.spec_landed === undefined && !t.spec?.behaviour
          ? t.requirements ?? wholeItems(doneCriteria(t.plan).split('\n')).map((text): Requirement => ({ text, note: 0 })) : [] }
    : undefined);
  const landed = tasks.filter(t => !!t);
  const reverted = new Set(landed.map(t => t.reverts?.task));
  const active = landed.filter(t => !t.reverts && !reverted.has(t.id));
  for (const task of active) {
    task.updated = (await store.readEvents(task.id)).findLast(e => e.data.to === 'done')?.t ?? task.updated;
  }
  active.sort((a, b) => a.updated.localeCompare(b.updated) || a.id.localeCompare(b.id));
  // Stories reach the base together at finish, in their original landing order.
  const published = active.flatMap(task => {
    if (task.finish) return [];
    const landing = task.feature ? active.find(t => t.finish === task.feature && t.updated >= task.updated) : task;
    return landing ? [{ task, landing }] : [];
  }).sort((a, b) => a.landing.updated.localeCompare(b.landing.updated) || a.landing.id.localeCompare(b.landing.id));
  const lines: Parameters<ClassifySpec>[2] = [];
  const numbers = new Map<Requirement, number>();
  for (const { task } of published) {
    for (const item of task.requirements) {
      if (!isLandedRequirement(item)) continue;
      const line = lines.length + 1;
      numbers.set(item, line);
      lines.push({ line, task: task.id, title: task.title, area: task.spec?.area, text: item.text });
    }
  }
  const count = new Set(lines.map(line => line.task)).size;
  const areas = new Map<string, string>();
  const assigned = new Map<number, string>();
  for (const line of lines) if (line.area) assigned.set(line.line, line.area);
  const omitted = new Set<number>();
  if (count > 1 || assigned.size !== lines.length) {
    const result = await classify(store, project, lines);
    if (!result?.areas && !Array.isArray(result?.superseded)) throw new InvalidSpec();
    const validLine = (id: number) => Number.isInteger(id) && id >= 1 && id <= lines.length;
    for (const [area, ids] of Object.entries(result.areas ?? {})) {
      if (!areaName.test(area) || area.length > 80 || !Array.isArray(ids)) continue;
      for (const id of ids) {
        if (validLine(id) && !assigned.has(id)) assigned.set(id, area);
      }
    }
    for (const line of lines) if (!assigned.has(line.line)) assigned.set(line.line, 'general');
    for (const pair of Array.isArray(result.superseded) ? result.superseded : []) {
      if (!Array.isArray(pair) || pair.length !== 2) continue;
      const [older, newer] = pair;
      if (!validLine(older) || !validLine(newer) || older >= newer ||
          lines[older - 1].task === lines[newer - 1].task) continue;
      omitted.add(older);
    }
  }
  let recordedCount = 0;
  for (const { task, landing } of published) {
    const effective = landing.spec_finished?.[task.id];
    const behaviour = effective ?? task.spec_landed;
    if (hasLines(behaviour) && behaviour) {
      recordedCount++;
      replayBehaviour(areas, task.id, behaviour);
    }
    const items = task.requirements;
    const groups = new Set<string>();
    for (const item of items) {
      const id = numbers.get(item);
      if (!id || omitted.has(id)) continue;
      groups.add(assigned.get(id)!);
    }
    for (const area of groups) {
      // Preserve checklist positions for numbered citation chains.
      const requirements = items.map(item => {
        const id = numbers.get(item);
        return id && (omitted.has(id) || assigned.get(id) !== area) ? { ...item, replacedBy: 'plan' as const } : item;
      });
      areas.set(area, fold(areas.get(area) ?? '', { id: task.id, spec: task.spec ?? { area, replacements: {} }, requirements }));
    }
  }
  return { areas, count: count + recordedCount };
}

export async function buildSpec(store: ForemanStore, project: string, classify: ClassifySpec,
  options: boolean | { clean: CleanSpec; background?: boolean } = false) {
  const root = await store.path('projects', project, 'specs');
  if (running.has(root)) return;
  running.add(root);
  const initial = options === true;
  const run = finishBuild(store, project, root, classify, initial, typeof options === 'object' ? options.clean : undefined);
  if (typeof options === 'object' && options.background) void run.catch(() => console.warn('Could not save standing spec status for', project));
  else await run;
}

async function finishBuild(store: ForemanStore, project: string, root: string, classify: ClassifySpec, initial: boolean, clean?: CleanSpec) {
  try {
    const status = await store.path('projects', project, 'spec-seed.json');
    const saved = await textFile(status, '');
    if (initial && saved) return;
    const info = JSON.parse(saved || '{}');
    try {
      if (initial) await withLock(join(store.root, 'project-input'), async () => {
        const current = await store.getProject(project);
        if (!current.standing_spec) await store.writeProject({ ...current, standing_spec: true });
      });
      if (!(await store.getProject(project)).standing_spec) return;
      const changes: Change[] = [];
      const snapshot = await withLock(root, async () => {
        const areas = await readAreas(root);
        pending.set(root, changes);
        return areas;
      });
      const hasSpec = [...snapshot.values()].some(content => /^- /m.test(content));
      if (initial && hasSpec) { await atomicWrite(status, '{}'); return; }
      // A cleanup can leave no lines. Keep its report and Undo copy instead of replaying history.
      if (!hasSpec && info.rebuild) return;
      const finishCleanup = clean && hasSpec ? await clean(store, project, snapshot) : undefined;
      const seed = finishCleanup ? undefined : await replay(store, project, classify);
      await withLock(root, async () => {
        if (!(await store.getProject(project)).standing_spec) {
          if (initial) await atomicWrite(status, '{}');
          return;
        }
        const cleanup = await finishCleanup?.();
        const areas = cleanup?.areas ?? seed!.areas;
        for (const change of changes) {
          const { area, behaviour } = change.spec;
          if (behaviour && !cleanup) replayBehaviour(areas, change.id, behaviour);
          else areas.set(area, fold(areas.get(area) ?? '', change));
        }
        await saveSpecBuild(root, status, areas, {
          count: clean && info.built ? info.count : cleanup ? info.count : seed!.count,
          built: info.built ?? (cleanup ? undefined : new Date().toISOString()),
          rebuild: cleanup?.report ?? info.rebuild,
        }, Boolean(cleanup));
        pending.delete(root);
      });
    } catch {
      await atomicWrite(status, JSON.stringify({ ...info, failed: true }));
    }
  } finally {
    pending.delete(root);
    running.delete(root);
  }
}

export async function seedSpecs(store: ForemanStore, classify: ClassifySpec) {
  const { projects } = await store.readSettings();
  for (const id of ['foreman', 'db-manager', 'ibird-react']) {
    if (projects.includes(id)) await buildSpec(store, id, classify, true).catch(() => console.warn('Could not save standing spec status for', id));
  }
}
