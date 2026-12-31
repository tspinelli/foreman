import { basename } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type { Gate } from '../core/index.ts';
import { checkSetupStop } from '../core/stuck-reasons.ts';
import { sortFailures } from './snapshots.ts';

function playwrightSummary(output: string, status: 'failed' | 'interrupted'): string[] {
  const section = new RegExp(`^[ \\t]*[1-9]\\d* ${status}[ \\t]*\\r?\\n((?:[ \\t]+[^\\r\\n]+:\\d+:\\d+ › [^\\r\\n]+(?:\\r?\\n|$))+)`, 'gm');
  const entries = [...output.matchAll(section)].at(-1)?.[1] ?? '';
  return [...new Set(entries.trim().split(/\r?\n/).filter(Boolean)
    .map(line => 'FAIL ' + line.trim().replace(/:\d+:\d+(?= › )/, '')))];
}
export function baseEnvironment(output: string, failing: number): string | undefined {
  if (failing < 5) return;
  const clean = stripVTControlCharacters(output);
  if (!playwrightSummary(clean, 'failed').length) return;
  const counts = new Map<string, number>();
  for (const [, proxy, connect] of clean.matchAll(/to (http:\/\/(?:localhost|127\.0\.0\.1):\d+)\/[^\r\n]*? \[ECONNREFUSED\]|connect ECONNREFUSED (127\.0\.0\.1:\d+)\b/g)) {
    const address = proxy ?? 'http://' + connect;
    counts.set(address, (counts.get(address) ?? 0) + 1);
  }
  const address = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (address) return `${checkSetupStop} the suite could not reach ${address} (${failing} tests). The project's check needs its API server started.`;
  if (/^.*(?:timed? out|error|failed|could not).*config\.webServer\b|^.*config\.webServer\b.*(?:timed? out|error|failed|could not)/im.test(clean)) {
    return `${checkSetupStop} the suite's web server did not start (${failing} tests). The project's check needs its web server started.`;
  }
}

export const testFailure = /^(?:FAIL(?: |$)|--- FAIL:|FAILED\b|test .* \.\.\. FAILED$)| FAILED$/;
export function problemLines(output: string, roots: string[]): string[] {
  let clean = stripVTControlCharacters(output);
  for (const root of [...roots].sort((a, b) => b.length - a.length)) clean = clean.replaceAll(root + '/', '');
  const playwright = playwrightSummary(clean, 'failed');
  if (playwright.length) {
    const outsideTests = /^[ \t]*[1-9]\d* (?:error was|errors were) not a part of any test\b/m.test(clean);
    return [...new Set([...playwright, ...playwrightSummary(clean, 'interrupted'), ...(outsideTests ? ['FAIL errors were not a part of any test'] : [])])];
  }
  // Jest prints one FAIL heading per suite even when several independent tests in it failed.
  let suite = '';
  clean = clean.replace(/^(?:[ \t]*FAIL[ \t]+([^\n]+)|[ \t]*● (.+))$/gm, (heading, file, title) => {
    if (file) { suite = file.trim(); return heading; }
    if (title.trim() === 'Console') return '';
    return 'FAIL ' + [suite, title].filter(Boolean).join(' › ');
  });
  clean = clean.replace(/^[ \t]*Foreman (?:stopped|force-killed) .+ \(process \d+\)\.[ \t]*\r?$/gm, '');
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

export function confirmRepeatedProblems(first: string[], added: string[], problems: string[], baseline: string[]) {
  const testName = (line: string) => {
    if (!testFailure.test(line) || line === 'FAIL' || line === 'FAIL errors were not a part of any test' ||
        /^FAIL \S+\.[cm]?[jt]sx?(?: \[\s*[^\]]+\s*\])?$/.test(line) ||
        /^FAIL (?:.* › )?Test suite failed to run$/.test(line)) return;
    return /^FAILED \S+\.py::/.test(line) ? line.split(' - ', 1)[0] : line;
  };
  const suiteHeaders = (lines: string[]) => new Set(lines.filter(line => /^FAIL \S+$/.test(line) &&
    lines.some(test => test.startsWith(line + ' › '))));
  const firstHeaders = suiteHeaders(first), retryHeaders = suiteHeaders(problems);
  const names = (lines: string[], headers: Set<string>) =>
    new Set(lines.filter(line => !headers.has(line)).map(testName).filter(name => name !== undefined));
  const firstTests = names(first, firstHeaders), retryTests = names(problems, retryHeaders);
  const compareTests = firstTests.size > 0 && retryTests.size > 0;
  const repeats = (line: string) => {
    const name = testName(line);
    return name === undefined || firstTests.has(name);
  };
  const confirmed = problems.filter(line => {
    if (baseline.includes(line)) return false;
    if (!compareTests) return true;
    if (retryHeaders.has(line))
      return problems.some(test => test.startsWith(line + ' › ') && repeats(test) && !baseline.includes(test));
    return repeats(line);
  });
  const flaky = added.filter(line => {
    if (problems.includes(line)) return false;
    if (!compareTests) return true;
    const name = testName(line);
    return !firstHeaders.has(line) && (name === undefined || !retryTests.has(name));
  });
  return { confirmed, flaky };
}
function failureMessages(clean: string): string[] {
  const failures: string[] = [];
  for (const block of clean.split(/(?=^[ \t]*(?:● |(?:not )?ok \d+\b|(?:PASS|FAIL) |(?:Test Suites|Tests):|# tests ))/m)) {
    const [heading, ...body] = block.trim().split(/\r?\n/);
    const jest = /^● (.+)$/.exec(heading)?.[1].trim();
    const node = /^not ok \d+[ \t]+- (.+)$/.exec(heading)?.[1].trim();
    if (jest && jest !== 'Console') {
      const error = body.find(line => line.trim())?.trim();
      if (error) failures.push(`${jest}: ${error}`);
    } else if (node) {
      const [, value, continuation] = /^[ \t]*error:[ \t]*([^\r\n]+)(?:\r?\n[ \t]+([^\r\n]+))?/m.exec(body.join('\n')) ?? [];
      const error = value && (/^[|>][-+]?$/.test(value.trim()) ? continuation : value);
      if (error?.trim()) failures.push(`${node}: ${error.trim()}`);
    }
  }
  return failures;
}
export function failureHeadline(output: string): string | undefined {
  const clean = stripVTControlCharacters(output);
  const failures = failureMessages(clean);
  return failures.length ? failures.slice(0, 3).join('; ') + (failures.length > 3 ? `; and ${failures.length - 3} more` : '')
    : /^[ \t]*FAIL[ \t]+[^\r\n]+/m.exec(clean)?.[0].trim();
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
        ceilingFailures.add(`${file} is ${Number(actual) - Number(limit)} ${unit} over its ceiling (${actual} ${unit}, limit ${limit}).`);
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
    ...(landing ? failureMessages(clean) : []),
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
export const sandboxOptOutWarning = 'Warning: macOS check protection is off for this project (gates.sandbox is false).\n';

export function checkLogOutput(log: string): string {
  return log.split(/(?<=\n)/).filter(line => line !== sandboxOptOutWarning).join('');
}

export function cannotRun(output: string): boolean {
  const clean = stripVTControlCharacters(output);
  if (/^Foreman could not start macOS check protection[.:]/m.test(clean)) return true;
  // Test output can contain diagnostics logged by the tests themselves.
  if (/^[ \t]*(?:(?:Test Suites|Tests):|(?:PASS|FAIL)[ \t]+[^\r\n]+\.[cm]?[jt]sx?(?=\s|$)|[✕✓][ \t]+|# tests [1-9]\d*\b|(?:not )?ok \d+\b)/m.test(clean)) return false;
  if (/^The Mac was still busy after 10 minutes \([^\n]+\)\. The tests did not start\.\s*$/.test(clean)) return true;
  if (/^[ \t]*●[ \t]+(?:Validation Error\b|Multiple configurations found\b)/m.test(clean)) return true;
  if (/^[ \t]*●[ \t]+(?!Console[ \t]*\r?$)\S/m.test(clean)) return false;
  // Titles of tests that passed are not evidence: a test named after a failure it covers must not look like that failure.
  return /database is locked|leftover build|CoreSimulatorService|No space left on device|ENOTCACHED|(?:configuration|validation|config|startup)\s*error|error (?:while|when) (?:loading|parsing).*config|failed to (?:load|parse|read).*config|cannot (?:find|load).*?(?:preset|jest|vitest)|preset .*not found|command not found|(?:sh|bash|zsh): .*not found|could not (?:find|resolve).*(?:config|preset)|ERR_MODULE_NOT_FOUND.*(?:jest|vitest)/i.test(clean.replace(/^\s*(?:✔|ok \d|# Subtest:).*$/gm, ''));
}
export function fullSuitePassed(result: { exit: number; output: string; load_related?: Gate['load_related'] }) {
  return result.exit === 0 && !result.load_related && !cannotRun(result.output) &&
    !/^\s*(?:not ok \d+|FAIL(?:ED)?\s|✖\s|No tests found)/m.test(stripVTControlCharacters(result.output));
}
