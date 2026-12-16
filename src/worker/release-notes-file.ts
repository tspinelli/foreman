import { atomicWrite, safePath } from '../core/files.ts';
import type { notesEntry } from '../ui/release-notes-file.js';
import { git } from './git.ts';

type NotesEntry = ReturnType<typeof notesEntry>;

async function notesBlob(cwd: string, ref: string, path: string, signal: AbortSignal) {
  const object = `${ref}:./${path}`;
  // Batch mode keeps the entire blob and reports a missing path separately from a Git error.
  const output = await git(cwd, ['cat-file', '--batch', '-z'], signal, 20000, object + '\0');
  if (output === `${object} missing\n`) return undefined;
  const header = output.indexOf('\n');
  return /^[a-f0-9]+ blob \d+$/.test(output.slice(0, header)) ? output.slice(header + 1, -1) : '';
}

export async function readNotesFile(cwd: string, source: string, path: string, signal: AbortSignal): Promise<NotesEntry[]> {
  const text = await notesBlob(cwd, source, path, signal);
  if (text === undefined) return [];
  let entries;
  try { entries = JSON.parse(text); } catch { /* Invalid JSON uses the same message as an invalid list. */ }
  if (Array.isArray(entries) && entries.every(entry => entry && typeof entry.build === 'string' &&
    typeof entry.date === 'string' && Array.isArray(entry.notes) && entry.notes.every((note: unknown) => typeof note === 'string'))) return entries;
  throw new Error(`${path} in the project is not a list of release notes Foreman can add to, so it was left as it is and nothing was released. Fix or remove the file, then Cut again.`);
}

async function stageNotesFile(cwd: string, path: string, content: string, signal: AbortSignal) {
  await atomicWrite(await safePath(cwd, path), content);
  await git(cwd, ['add', '--', `:(literal)${path}`], signal);
}

export async function writeNotesFile(cwd: string, path: string, entries: NotesEntry[], entry: NotesEntry, signal: AbortSignal) {
  const content = JSON.stringify([entry, ...entries.filter(old => old.build !== entry.build)], null, 2) + '\n';
  await stageNotesFile(cwd, path, content, signal);
  return content;
}

export async function commitNotesFile(cwd: string, path: string, content: string, signal: AbortSignal) {
  if (await notesBlob(cwd, 'HEAD', path, signal) === content) return;
  await stageNotesFile(cwd, path, content, signal);
  await git(cwd, ['commit', '--amend', '--no-edit', '--no-verify', '--', `:(literal)${path}`], signal);
  if (await notesBlob(cwd, 'HEAD', path, signal) !== content) throw new Error(`The version commit did not contain the expected notes in ${path}.`);
}
