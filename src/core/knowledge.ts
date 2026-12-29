import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { atomicWrite, missing, withLock } from './files.ts';
import type { Task } from './types.ts';
import type { ForemanStore } from './store.ts';

type Kind = 'note' | 'research' | 'map' | 'task';
type SearchState = Extract<Task['state'], 'done' | 'stuck'>;
type Doc = { state?: SearchState; group?: string; doc: string; kind: Kind; title: string; content: string; updated: string };
type Passage = { title: string; state?: SearchState; group?: string; doc: string; kind: Kind; heading: string; text: string; length: number; terms: Record<string, number> };
type Index = { fingerprint: string; passages: Passage[]; frequencies: Record<string, number>; length: number; documentFingerprints?: Record<string, string> };
const indexVersion = 'titles-and-states:v2:';
const parsedIndexes = new WeakMap<ForemanStore, Map<string, Index>>();
const documentFingerprint = ({ updated: _updated, ...doc }: Doc) => createHash('sha256').update(indexVersion).update(JSON.stringify(doc)).digest('hex');

async function collectDocs(store: ForemanStore, project: string): Promise<Doc[]> {
  const [notes, tasks] = await Promise.all([store.listNotes(project), store.listTaskRecordsForDisplay(project)]);
  const docs: Doc[] = notes.map(n => ({
    doc: n.file, kind: n.file.startsWith('map/') ? 'map' : n.file.startsWith('research/') ? 'research' : 'note',
    title: /^#\s+(.+)$/m.exec(n.content)?.[1] || n.file.replace(/\.md$/, ''), content: n.content, updated: n.updated,
  }));
  const noteFiles = new Set(notes.map(n => n.file));
  for (const task of tasks) {
    if (task.state !== 'stuck' && (task.state !== 'done' || !task.result.trim())) continue;
    const content = task.state === 'stuck' ? [task.needs_you_reason, task.request, task.result].filter(Boolean).join('\n\n') : task.result;
    const note = task.research?.note;
    const group = task.state === 'done' && note && noteFiles.has(note) ? note : undefined;
    docs.push({ group, doc: 'task:' + task.id, kind: 'task', title: task.title, content, updated: task.updated, state: task.state });
  }
  return docs;
}

const stop = new Set('a an and are as at be by do for from how i in is it of on or that the this to was what with'.split(' '));
const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
function stem(word: string) {
  // Keep the singular e in plurals such as eclipses and collapses.
  if (word.endsWith('pses')) return word.slice(0, -1);
  return word.length > 3 ? word.replace(/(?<=.{3})(?:ing|ed|es|s)$/, '') : word;
}
const tokens = (text: string) => words(text).filter(w => !stop.has(w)).map(stem);
const normalized = (text: string) => ' ' + words(text).join(' ') + ' ';

function passages(doc: Doc): Passage[] {
  const result: Passage[] = [];
  let heading = doc.title, paragraph = '';
  function flush() {
    let rest = paragraph.trim();
    while (rest) {
      const space = rest.lastIndexOf(' ', 600);
      const end = rest.length <= 600 ? rest.length : space > 0 ? space : 600;
      const text = rest.slice(0, end);
      const terms: Record<string, number> = Object.create(null);
      const termsList = tokens([doc.doc, doc.title === heading ? '' : doc.title, heading, text].join(' '));
      for (const term of termsList) terms[term] = (terms[term] || 0) + 1;
      result.push({ group: doc.group, doc: doc.doc, kind: doc.kind, title: doc.title, state: doc.state, heading, text, terms, length: termsList.length });
      rest = rest.slice(end).trimStart();
    }
    paragraph = '';
  }
  for (const line of doc.content.split(/\r?\n/)) {
    const match = /^#{1,6}\s+(.+)/.exec(line);
    if (match || !line.trim()) flush();
    if (match) heading = match[1].trim();
    else if (line.trim()) paragraph += ' ' + line.trim();
  }
  flush();
  if (!result.length) { paragraph = heading; flush(); }
  return result;
}

function updateIndex(docs: Doc[], fingerprint: string, prior?: Index): Index {
  const previous = prior?.documentFingerprints ? prior : undefined;
  const remaining = new Map<string, Passage[]>(previous && Map.groupBy(previous.passages, p => p.doc));
  const documentFingerprints: Record<string, string> = Object.create(null);
  const frequencies: Record<string, number> = Object.assign(Object.create(null), previous?.frequencies);
  let length = previous?.length ?? 0;
  const count = (items: Passage[], delta: 1 | -1) => {
    for (const p of items) {
      length += delta * p.length;
      for (const term of Object.keys(p.terms)) {
        const next = (frequencies[term] || 0) + delta;
        if (next) frequencies[term] = next;
        else delete frequencies[term];
      }
    }
  };
  const items = docs.flatMap(doc => {
    const signature = documentFingerprints[doc.doc] = documentFingerprint(doc);
    const reusable = remaining.get(doc.doc);
    if (reusable && previous?.documentFingerprints?.[doc.doc] === signature) {
      remaining.delete(doc.doc);
      return reusable;
    }
    const fresh = passages(doc);
    count(fresh, 1);
    return fresh;
  });
  for (const removed of remaining.values()) count(removed, -1);
  return { fingerprint, passages: items, frequencies, length, documentFingerprints };
}

export async function knowledgeIndex(store: ForemanStore, project: string, rebuild = false): Promise<Index> {
  await store.getProject(project);
  const path = await store.path('projects', project, 'knowledge.json');
  return withLock(path, async () => {
    const docs = await collectDocs(store, project);
    const fingerprint = createHash('sha256').update(indexVersion).update(JSON.stringify(docs)).digest('hex');
    let cache = parsedIndexes.get(store);
    if (!cache) parsedIndexes.set(store, cache = new Map());
    let previous = rebuild ? undefined : cache.get(project);
    if (!rebuild && !previous) {
      try {
        previous = JSON.parse(await readFile(path, 'utf8'));
      } catch (error) { if (!missing(error) && !(error instanceof SyntaxError)) throw error; }
    }
    if (previous?.fingerprint === fingerprint) {
      // Older saved indexes already match these documents but have no per-document fingerprints.
      previous.documentFingerprints ??= Object.fromEntries(docs.map(doc => [doc.doc, documentFingerprint(doc)]));
      cache.set(project, previous);
      return previous;
    }
    const index = updateIndex(docs, fingerprint, previous);
    await atomicWrite(path, JSON.stringify(index));
    cache.set(project, index);
    return index;
  });
}

export async function searchKnowledge(store: ForemanStore, { q, project, limit = 50, documents, includeStuck = false }: { q: string; project?: string; limit?: number; documents?: Set<string>; includeStuck?: boolean }) {
  const projects = project ? [project] : (await store.listProjects()).map(p => p.id);
  const queryWords = new Set(words(q));
  const terms = [...new Set(tokens(q))];
  const phrases = [...new Set([q, ...Array.from(q.matchAll(/"([^"]+)"/g), m => m[1])].map(normalized).filter(p => p.trim()))];
  const collections = await Promise.all(projects.map(async project => ({ project, index: await knowledgeIndex(store, project) })));
  const count = collections.reduce((sum, c) => sum + c.index.passages.length, 0);
  const average = collections.reduce((sum, c) => sum + c.index.length, 0) / count || 1;
  const weights = terms.map(term => {
    const df = collections.reduce((sum, c) => sum + (Object.hasOwn(c.index.frequencies, term) ? c.index.frequencies[term] : 0), 0);
    return Math.log(1 + (count - df + 0.5) / (df + 0.5));
  });
  const results = [];
  for (const { project, index } of collections) for (const p of index.passages) {
    if (!includeStuck && p.state === 'stuck') continue;
    if (documents && !documents.has(p.doc)) continue;
    let score = 0;
    terms.forEach((term, i) => {
      if (!Object.hasOwn(p.terms, term)) return;
      const tf = p.terms[term];
      score += weights[i] * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * p.length / average));
    });
    const body = normalized(p.text), heading = normalized(p.heading);
    const phrase = phrases.find(s => body.includes(s) || heading.includes(s));
    if (phrase) score += 4;
    if (!score) continue;
    if (tokens(p.heading).some(t => terms.includes(t))) score += 0.5;
    const hits = Array.from(p.text.matchAll(/[\p{L}\p{N}]+/gu));
    const offset = (phrase && p.text.toLowerCase().indexOf(phrase.trim()) >= 0)
      ? p.text.toLowerCase().indexOf(phrase.trim()) : hits.find(m => terms.includes(stem(m[0].toLowerCase())))?.index ?? 0;
    const start = Math.max(0, Math.min(offset - 60, p.text.length - 240));
    const snippet = (start ? '…' : '') + p.text.slice(start, start + 240) + (start + 240 < p.text.length ? '…' : '');
    const href = p.kind === 'task' ? '/t/' + p.doc.slice(5) : '/p/' + encodeURIComponent(project) + '/notes/' + encodeURIComponent(p.doc);
    const matches = Array.from(snippet.matchAll(/[\p{L}\p{N}]+/gu))
      .filter(match => terms.includes(stem(match[0].toLowerCase())) || queryWords.has(match[0].toLowerCase()))
      .map(match => [match.index, match.index + match[0].length]);
    results.push({ project, group: p.group || p.doc, kind: p.kind, doc: p.doc, title: p.title, state: p.state, heading: p.heading, snippet, matches, href, score });
  }
  results.sort((a, b) => b.score - a.score);
  if (!documents) return results.slice(0, limit);
  const seen = new Set<string>();
  return results.filter(result => {
    if (seen.has(result.doc)) return false;
    seen.add(result.doc);
    return true;
  }).slice(0, limit);
}
