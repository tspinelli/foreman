import { basename } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { Gate } from '../core/index.ts';
import { sortFailures } from './snapshots.ts';

export const testFailure = /^(?:FAIL(?: |$)|--- FAIL:|FAILED\b|test .* \.\.\. FAILED$)| FAILED$/;
export function problemLines(output: string, roots: string[]): string[] {
  let clean = stripVTControlCharacters(output);
  for (const root of [...roots].sort((a, b) => b.length - a.length)) clean = clean.replaceAll(root + '/', '');
  // Jest prints one FAIL heading per suite even when several independent tests in it failed.
  let suite = '';
  clean = clean.replace(/^(?:[ \t]*FAIL[ \t]+([^\n]+)|[ \t]*● (.+))$/gm, (heading, file, title) => {
    if (file) { suite = file.trim(); return heading; }
    return 'FAIL ' + [suite, title].filter(Boolean).join(' › ');
  });
  const lines = clean.split(/\r?\n/).map(line => line.trim()
    .replace(/^\s*\d+:\d+\s*/, '')
    .replace(/^(?:>\s*)?\d+\s*[|│]\s*/, '')
    .replace(/\(\d+,\s*\d+\)|:\d+(?::\d+)?/g, '')
    .replace(/(?<![\w./-])(?:[A-Za-z]:[\\/]|\/)[^\s'"<>()[\]]+/g, path => basename(path))
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec(?:onds?)?|minutes?)\b/gi, '').replace(/\(\s*\)/g, '')
    .replace(/^\s*not ok \d+\s*-?\s*/, 'FAIL ')
    .replace(/^\s*[×✖❯]\s*/, 'FAIL ').replace(/\s+/g, ' ').trim())
    .filter(line => line && !/(?: PASSED|^test .* \.\.\. ok)$/.test(line) && !/^(?:[✔✓√▶]|PASS(?: |$)|--- PASS|=== RUN|at |ℹ |TAP version |ok(?:\s|$)|1\.\.\d+|Found \d+ errors?|Test (?:Suites|Files):?|Tests\s|Tests:|Snapshots:|Time:|Duration|# (?:tests|suites|pass|fail|cancelled|skipped|todo|duration|Foreman serial test group)|\d+ (?:failed|passed|errors?|warnings?|problems?)\b|FAIL (?:failing tests:|\d+ problems?)|npm (?:ERR!|error) (?:code|path|command|A complete log))/i.test(line));
  const failures = lines.filter(line => testFailure.test(line));
  // Unknown runners still keep diagnostic continuation lines, including assertion diffs.
  return [...new Set(failures.length ? failures : lines)];
}
export function unknownBaseline(count: number, reason: string) {
  return `${count} problem${count === 1 ? '' : 's'}. Foreman could not tell which are new, because the check on the original code couldn't run: ${reason}`;
}
export function sortedFix(output: string, failure: string, known: string[], landing = false) {
  const snapshots = sortFailures(output).snapshots.filter(f => !known.some(line => line.includes(f.title)));
  const remaining = failure.split('\n').filter(line => !snapshots.some(f => line.includes(f.title)));
  const clean = stripVTControlCharacters(output);
  const ceilingFailures = new Set<string>();
  if (landing) {
    for (const [, file, actual, unit, limit] of clean.matchAll(/([\w./-]+) has (\d+) (lines|bytes) \(limit (\d+)\)/g)) {
      const namesFile = (line: string) => line.split(/[^\w./-]+/).includes(file);
      if (remaining.some(namesFile) && !known.some(namesFile)) {
        ceilingFailures.add(`${file} is ${Number(actual) - Number(limit)} ${unit} over its ceiling (${actual} ${unit}, limit ${limit}). Move code into a smaller module. Never raise the ceiling.`);
      }
    }
  }
  return [
    'Sort each failing test using the approved plan, the actual diff and the failure output.',
    '(a) Expected changes. Update only tests that assert behaviour or a look the plan changed, such as old labels, layout, selectors, snapshots or a sandbox missing a newly used helper. Likely snapshot changes:',
    ...new Set(snapshots.length ? snapshots.map(f => [f.file, f.title].filter(Boolean).join(' › ')) : ['None identified.']),
    '(b) Possible bugs to sort. Fix production code for regressions. Never change the test to hide a bug. Classify the remaining failures:',
    ...(remaining.length ? remaining : ['None identified.']),
    ...ceilingFailures,
    '(c) Unrelated or already failing. Leave these alone:',
    ...(known.length ? known : ['None identified.']),
    'Failure details from the check:',
    ...clean.split(/\r?\n/).filter(line =>
      /^\s*(?:\d+\) .* › |● |not ok \d+|(?:[\w.]*Error|error|message|expected|actual):)/i.test(line)).slice(0, 400),
    'For each test you update, include test_updates in your result: [{"file":"repo-relative path","test":"test name","reason":"the plan changed X; the test expected the old X"}]. Keep every unaffected assertion.',
  ].join('\n');
}
export function failingTestNames(output: string): string[] {
  return [...stripVTControlCharacters(output).matchAll(/^\s*not ok \d+\s*-\s*(.+)$/gm)].map(match => match[1].trim());
}
export function retryLegacyCheck(command: string, output: string) {
  const names = failingTestNames(output);
  if (!names.length || !/^(?:\S*\/)?node\s+--test\b/.test(command)) return command;
  const pattern = names.map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  return command.replace(/--test\b/, '--test --test-name-pattern=' + "'" + pattern.replaceAll("'", "'\\''") + "'");
}
export function cannotRun(output: string): boolean {
  // Titles of tests that passed are not evidence: a test named after a failure it covers must not look like that failure.
  return /database is locked|leftover build|CoreSimulatorService|No space left on device|ENOTCACHED|(?:configuration|validation|config|startup)\s*error|error (?:while|when) (?:loading|parsing).*config|failed to (?:load|parse|read).*config|cannot (?:find|load).*?(?:preset|jest|vitest)|preset .*not found|command not found|(?:sh|bash|zsh): .*not found|could not (?:find|resolve).*(?:config|preset)|ERR_MODULE_NOT_FOUND.*(?:jest|vitest)/i.test(stripVTControlCharacters(output).replace(/^\s*(?:✔|ok \d|# Subtest:).*$/gm, ''));
}
export function fullSuitePassed(result: { exit: number; output: string; load_related?: Gate['load_related'] }) {
  return result.exit === 0 && !result.load_related && !cannotRun(result.output) &&
    !/^\s*(?:not ok \d+|FAIL(?:ED)?\s|✖\s|No tests found)/m.test(stripVTControlCharacters(result.output));
}
