import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { safePath } from '../core/files.ts';
import { testTexts } from './test-updates.ts';
import { assertions, legacyFindingText, waivedRisk, type Finding } from './test-weakening.ts';

const count = (text: string) => text.match(assertions)?.length ?? 0;
const testName = (f: Finding) => f.test ? '“' + f.test + '”' : 'near line ' + (f.lineNumber ?? '?');
const calls = (n: number) => n + ' assert call' + (n === 1 ? '' : 's');
export const testSource = (root: string, file: string) => safePath(root, file).then(path => readFile(path, 'utf8')).catch(() => undefined);

export function describeAssertionLoss(f: Finding) {
  const change = f.assertionChange;
  if (!change) return;
  const scope = change.changedLines ? ' in the changed lines' : '';
  return `${f.key} Fewer assertions: In ${f.file}, the test ${testName(f)} had ${calls(change.before)} and now has ${change.after}${scope}.`
    + ' Removed checks include ' + change.dropped.slice(0, 3).join(' | ');
}

export function detailAssertionLoss(f: Finding, source: string, oldTests: Map<string, string>, current?: string) {
  if (current === undefined) return;
  const old = oldTests.get(f.test ?? '');
  const next = testTexts(current).get(f.assertionTarget?.test ?? f.test ?? '');
  if (old === undefined || next === undefined) return;
  const before = count(old), after = count(next);
  const oldLines = old.split('\n').map(line => line.trim());
  if (before <= after || !oldLines.includes(f.line)) return;
  const remaining = next.split('\n').map(line => line.trim()).filter(line => count(line));
  const dropped = oldLines.filter(line => {
    if (!count(line)) return false;
    const match = remaining.indexOf(line);
    if (match === -1) return true;
    remaining.splice(match, 1);
    return false;
  });
  const fileVersion = (!f.assertionTarget || f.assertionTarget.file === f.file) && count(current) >= count(source)
    ? createHash('sha256').update(JSON.stringify([source, current])).digest('hex') : undefined;
  f.assertionChange = { before, after, dropped, ...(fileVersion ? { fileVersion } : {}) };
}

export function assertionFixInstructions(findings: Finding[], instructions: string) {
  return findings.flatMap(f => {
    const change = f.assertionChange;
    if (!change || !f.blocking || ![f.description, legacyFindingText(f)].some(text => text && instructions.includes(text))) return [];
    const repair = change.changedLines ? 'Count the full test first and restore at least the earlier total' : `Restore the test to at least ${calls(change.before)}`;
    return [`\nTo clear ${f.key} in ${f.file}, the test ${testName(f)} had ${calls(change.before)} and now has ${change.after}${change.changedLines ? ' in the changed lines' : ''}.`
      + ` ${repair} with meaningful checks, or move the dropped checks into a named test in the same file, keep the file's total assert count at least as high as before, and say which test covers them in test_updates.`];
  }).join('');
}

const eligible = (f: Finding, waived?: string[]) => f.kind === 'Fewer assertions' && f.assertionChange?.fileVersion && !f.excused && !waivedRisk(f, waived);
export const coverageNote = /^W-[0-9a-f]{6} coverage restored: .+$/;

export function assertionReviewInstructions(findings: Finding[], waived?: string[]) {
  const entries = findings.filter(f => eligible(f, waived));
  if (!entries.length) return '';
  return '\n\nThese tests lost assert calls and the file totals held steady or rose. Check whether each dropped check is still covered in the same file.'
    + ' Only when every dropped check for a code below is covered, add a note exactly like "W-xxxxxx coverage restored: <exact test name>" naming the test that covers them.\n'
    + entries.map(f => f.description + '\nDropped assertion lines:\n' + f.assertionChange!.dropped.join('\n')).join('\n\n');
}

export async function confirmAssertionCoverage(findings: Finding[], notes: string[], root: string, waived?: string[]) {
  const reviewed = notes.filter(note => coverageNote.test(note));
  if (!reviewed.length) return findings;
  const texts = new Map<string, Promise<Map<string, string>>>();
  const updated = await Promise.all(findings.map(async f => {
    const matches = reviewed.filter(note => note.startsWith(f.key + ' '));
    if (matches.length !== 1 || !eligible(f, waived) || findings.some(other => other.key === f.key && !eligible(other, waived))) return f;
    const name = matches[0].slice((f.key + ' coverage restored: ').length).trim();
    if (!texts.has(f.file)) texts.set(f.file, testSource(root, f.file).then(source => testTexts(source ?? '')));
    if (!(await texts.get(f.file)!).has(name)) return f;
    const reason = `The reviewer confirmed the dropped checks are covered by “${name}” in this file.`;
    return f.coverageRestored === reason ? f : { ...f, coverageRestored: reason, blocking: false };
  }));
  return updated.some((f, i) => f !== findings[i]) ? updated : findings;
}
