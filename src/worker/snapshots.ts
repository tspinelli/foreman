import { basename, isAbsolute, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { quoteCommand } from './build-errors.ts';

type Snapshot = { file: string; line: number; title: string; project?: string; reportedFile?: string; images?: string[]; nonImage?: boolean };
type Failures = { runner: 'playwright' | 'jest' | 'unknown'; snapshots: Snapshot[]; real: number; total: number };
const errorHeader = /^[ \t]*(?:[\w.]*Error|Exception|Fatal):/im;
const otherFailure = /^[ \t]*(?:● |FAIL\s|Test timeout of |Test was interrupted|Tearing down .+ exceeded|Timeout of \d+ms exceeded|\d+ (?:errors?\b|interrupted\b|flaky\b)|UnhandledPromiseRejection|A worker process has failed)/im;
const failedCheck = /^[ \t]*(?:not ok\b|[#ℹ][ \t]+fail[ \t]+[1-9]\d*\b|(?:Tests|Test Suites):[^\n]*\b[1-9]\d* failed\b|(?:[^\n]+?(?:\(\d+,\s*\d+\):|:\d+:\d+\s*[-:])\s*)?error TS\d+\b)/im;

function playwrightMismatch(body: string): Pick<Snapshot, 'images' | 'nonImage'> | undefined {
  if (otherFailure.test(body)) return;
  const errors = [...body.matchAll(new RegExp(errorHeader, 'gmi'))];
  if (!errors.length) return;
  const images = new Set<string>();
  let nonImage = false;
  for (const [index, error] of errors.entries()) {
    const diagnostic = body.slice(error.index, errors[index + 1]?.index).trimStart();
    const missing = /^Error: A snapshot doesn't exist at (.+?)(?:, writing actual\.|\.)$/m.exec(diagnostic);
    if (missing && !diagnostic.includes('matchers using ".not"')) {
      if (/\.png$/i.test(missing[1])) images.add(missing[1]);
      else nonImage = true;
      continue;
    }
    if (!/^Error: (?:(?:Timed out \d+ms waiting for )?expect\([^\n)]*\)\.(?:toHaveScreenshot|toMatchSnapshot)\([^\n)]*\)(?: failed)?|(?:Screenshot|Snapshot) comparison failed:)[ \t]*(?:\n|$)/.test(diagnostic)) return;
    // A capture timeout also prints the screenshot matcher and its call log. Only
    // accept evidence from the assertion message itself, before the log/source.
    const message = diagnostic.split(/\n[ \t]*(?:Call log:|attachment #|> *\d+ \||\d+ \||at )/)[0];
    const pixels = /\b\d+ pixels? (?:\(ratio [\d.]+ of all image pixels\) )?(?:are|is) different\b|Expected an image \d+px by \d+px, received \d+px by \d+px/i.test(message);
    const textDiff = /^[ \t]*- Expected\b/m.test(message) && /^[ \t]*\+ Received\b/m.test(message);
    if (!pixels && !textDiff) return;
    if (textDiff) nonImage = true;
    for (const field of message.matchAll(/^[ \t]*(?:(?:Snapshot|Screenshot)(?: name)?|Expected):[ \t]+(["']?)([^\r\n]+?\.png)\1[ \t]*$/gmi)) images.add(field[2]);
    for (const attachment of diagnostic.matchAll(/^[ \t]*attachment #\d+: [^\n]+-expected\.png \(image\/png\)[^\n]*\n[ \t]+([^\r\n]+?\.png)[ \t]*$/gmi)) images.add(attachment[1]);
    if (/^[^\n]*\.toHaveScreenshot\(/.test(diagnostic)) {
      for (const attachment of diagnostic.matchAll(/^[ \t]*attachment #\d+: [^\n]+ \(image\/png\)[^\n]*\n[ \t]+Expected:[ \t]+([^\r\n]+?\.png)[ \t]*$/gmi)) images.add(attachment[1]);
    }
  }
  return { ...(images.size ? { images: [...images] } : {}), ...(nonImage && { nonImage }) };
}

function playwright(output: string): Failures {
  const start = /^[ \t]*Running \d+ tests? using \d+ workers?\s*$/m.exec(output)?.index ?? 0;
  const earlier = output.slice(0, start);
  const text = output.slice(start);
  const headers = [...text.matchAll(/^[ \t]*(\d+)\)[ \t]+(.+)$/gm)];
  const summaries = [...text.matchAll(/^[ \t]*(\d+) failed[ \t]*$/gm)];
  const summary = summaries.at(-1);
  const snapshots: Snapshot[] = [];
  let real = 0;
  for (const [i, header] of headers.entries()) {
    const location = /^(?:\[([^\]]+)\] › )?(.+?):([1-9]\d*):\d+ › (.+?)(?:[ \t]+─+)?[ \t]*$/.exec(header[2]);
    const end = headers[i + 1]?.index ?? summary?.index;
    const mismatch = playwrightMismatch(text.slice(header.index + header[0].length, end));
    if (!location || Number(header[1]) !== i + 1 || !mismatch) {
      real++;
      continue;
    }
    const [, project, file, line, title] = location;
    snapshots.push({ file, line: Number(line), title, ...(project && { project }), ...mismatch });
  }
  // A truncated run, or a runner/teardown error outside the test blocks, cannot
  // establish that updating these baselines would account for the whole failure.
  if (summaries.length !== 1 || Number(summary?.[1]) !== headers.length) {
    real += Math.max(1, Number(summary?.[1] ?? 0) - headers.length);
  }
  // Ignore only the final just exit after the summary. Earlier recipes may have failed independently.
  const tail = summary ? text.slice(summary.index).replace(/\n[ \t]*error:[ \t]+recipe\b[^\n]*\b(?:failed|exited|exit code)\b[^\n]*\s*$/i, '') : '';
  const outside = text.slice(0, headers[0]?.index) + '\n' + tail;
  if (errorHeader.test(outside) || otherFailure.test(outside) || failedCheck.test(output)
    || /^[ \t]*(?:error:[ \t]+recipe\b|FAIL\s|\d+ failed[ \t]*$)/im.test(earlier)) real++;
  return { runner: 'playwright', snapshots, real, total: snapshots.length + real };
}

function jest(text: string): Failures {
  const headers = [...text.matchAll(/^[ \t]*● (.+)$/gm)];
  const snapshots: Snapshot[] = [];
  let real = 0;
  for (const [i, header] of headers.entries()) {
    const body = text.slice(header.index + header[0].length, headers[i + 1]?.index);
    const matchers = [...body.matchAll(/^[ \t]*(?:Error: )?expect\([^\n]*?\)\.(\w+)\(/gm)];
    const diff = /^[ \t]*- Snapshot\b/m.test(body) && /^[ \t]*\+ Received\b/m.test(body)
      || /^[ \t]*Snapshot: .+/m.test(body) && /^[ \t]*Received: .+/m.test(body);
    const snapshot = diff && matchers.length && matchers.every(m => /^(?:toMatchSnapshot|toMatchInlineSnapshot)$/.test(m[1]))
      && !errorHeader.test(body.replace(/^[ \t]*Error: expect\(/gm, 'expect('));
    if (!snapshot) { real++; continue; }
    const suite = [...text.slice(0, header.index).matchAll(/^[ \t]*FAIL[ \t]+(.+?\.[cm]?[jt]sx?)(?:[ \t]+\([^\n]*\))?[ \t]*$/gm)].at(-1)?.[1].trim();
    const frames = [...body.matchAll(/^[ \t]*at (?:[^\n]* \()?([^\s()]+\.[cm]?[jt]sx?):(\d+):\d+\)?[ \t]*$/gm)];
    const frame = suite ? frames.find(f => f[1] === suite || f[1].endsWith('/' + suite)) : frames[0];
    snapshots.push({ file: suite ?? frame?.[1] ?? '', line: Number(frame?.[2] ?? 0), title: header[1].trim() });
  }
  const summary = /^Tests:[ \t]+(\d+) failed\b/m.exec(text);
  if (summary && Number(summary[1]) !== headers.length) real += Math.max(1, Number(summary[1]) - headers.length);
  return { runner: 'jest', snapshots, real, total: snapshots.length + real };
}

export function sortFailures(output: string): Failures {
  const text = stripVTControlCharacters(output).replace(/\r\n?/g, '\n');
  if (/^[ \t]*\d+\) [^\n]* › /m.test(text)) return playwright(text);
  if (/^[ \t]*● .+/m.test(text)) return jest(text);
  return { runner: 'unknown', snapshots: [], real: 1, total: 1 };
}

// Paths from reporter output are untrusted and Playwright treats file filters as regular expressions.
const safeRelative = (path: string) => path.split('/').every(part => /^[a-zA-Z0-9_][\w. -]*$/.test(part));
const regexLiteral = (path: string) => path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function picturesOnly(failures: Failures) {
  return failures.runner === 'playwright' && !failures.real && failures.total > 0 &&
    failures.total === failures.snapshots.length && failures.snapshots.every(test => !test.nonImage);
}

export function updateCommands(command: string, failures: Failures, directory = process.cwd(), configured?: string) {
  if (!picturesOnly(failures)) return;
  if (configured?.trim()) return { update: configured.trim(), confirm: '' };
  const shape = /^(?:cd ([\w./-]+) && )?(?:(?:npx )?playwright test|(npm|pnpm|yarn) run [a-zA-Z0-9][\w:-]*)$/.exec(command);
  if (!shape || shape[0] !== command || shape[1] && !safeRelative(shape[1]) || !isAbsolute(directory)) return;
  const projects = new Map<string | undefined, { locations: Set<string>; titles: Set<string> }>();
  for (const { file, reportedFile = file, line, project, title } of failures.snapshots) {
    if (!safeRelative(file) || !Number.isSafeInteger(line) || line < 1) return;
    if (project !== undefined && !/^[\w][\w. -]*$/.test(project)) return;
    if (!projects.has(project)) projects.set(project, { locations: new Set(), titles: new Set() });
    const group = projects.get(project)!;
    // Parameterized tests can share their declaration line. Match the file and full title as well.
    group.titles.add(regexLiteral([reportedFile, ...title.split(' › ')].join(' ')));
    const path = regexLiteral(resolve(directory, shape[1] ?? '.', file));
    // Playwright gives slash-delimited regexes their explicit flags. Default file filters ignore case.
    group.locations.add(quoteCommand('/^' + path + '$/:' + line));
  }
  if (projects.size > 1 && projects.has(undefined)) return;
  // One invocation per project avoids combining one browser's failures with the others'.
  // npm consumes the separator. pnpm and Yarn forward options after the script name directly.
  const scoped = [...projects].map(([project, group]) => [command, ...(shape[2] === 'npm' ? ['--'] : []),
    ...(project ? [quoteCommand('--project=' + project)] : []), '--no-deps', quoteCommand('--grep=/(?:^| )(?:' + [...group.titles].join('|') + ')$/'), ...group.locations].join(' '));
  const chain = (commands: string[]) => commands.length === 1 ? commands[0] : commands.map(cmd => '(' + cmd + ')').join(' && ');
  // The update flag has an optional value. Place it last so it cannot consume a location.
  return { update: chain(scoped.map(cmd => cmd + ' --update-snapshots')), confirm: chain(scoped) };
}

export function uiFile(path: string) {
  if (/(?:^|\/)(?:__tests__|tests?|specs?|e2e|__snapshots__|[^/]+-snapshots)\/|\.(?:test|spec)\./i.test(path)) return false;
  return /\.(?:tsx|jsx|vue|svelte|css|scss|sass|less|html)$/i.test(path)
    || /(?:^|\/)(?:ui|views|screens|pages|components)\/.+\.[jt]s$/i.test(path)
    || /(?:^|\/)[A-Z][A-Za-z0-9]*\.[jt]s$/.test(path);
}

export function expectedByPlan(plan: string, title: string, path: string) {
  const words = (text: string) => text.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const planned = ' ' + words(plan) + ' ';
  const filename = basename(path).replace(/\.[^.]+$/, '');
  const screen = filename.replace(/(?:[-_.](?:chromium|webkit|firefox|darwin|linux|win32|windows|macos|android|ios|dark|light|\d+))+$/i, '');
  return [title.split('›').at(-1)!, screen].some(value => {
    const name = words(value);
    return !!name && planned.includes(' ' + name + ' ');
  });
}
