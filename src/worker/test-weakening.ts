import { createHash } from 'node:crypto';
import { normalizeReview } from '../core/review-rounds.ts';

export type Finding = {
  key: string; file: string; kind: string; line: string; lineNumber?: number; test?: string;
  removed?: string[]; removedLines?: number[]; excused?: string; blocking?: boolean; waived?: boolean;
  assertionChange?: { before: number; after: number; dropped: string[]; changedLines?: true; fileVersion?: string };
  assertionTarget?: { file: string; test: string };
  script?: { name: string; before: string; after?: string };
  description?: string;
  coverageRestored?: string;
};
type Row = { file: string; line: string; lineNumber: number; block: string; hunk: number; added: boolean; fromHeader: boolean };
export const testFile = /(?:^|\/)(?:tests?|__tests__|\w*Tests)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|Tests?\.swift$/i;
export const fixtureFile = /(?:^|\/)(?:__fixtures__|fixtures?)\/|(?:-fixture|\.fixture)\.[^/]+$/i;
export const blockingKinds = new Set(['Test removed', 'Test file renamed out of test paths', 'Test skipped or restricted', 'Fewer assertions', 'Weaker assertion', 'Limit widened', 'Check script removed', 'Check script weakened', 'Check command removed', 'Configuration rule disabled']);
export const blocks = (finding: Finding) => blockingKinds.has(finding.kind) && !finding.excused
  && !(finding.kind === 'Fewer assertions' && finding.coverageRestored);
export function legacyFindingText(f: Finding) {
  const test = f.kind === 'Fewer assertions' && f.test ? ' (' + f.test + ')' : '';
  return f.key + ' ' + f.kind + ': ' + f.file + test + ' — ' + f.line;
}
export function reviewFinding(f: Finding) {
  const text = legacyFindingText(f);
  const item = normalizeReview({ blocking: [{ file: f.file, text }], notes: [] }).blocking[0];
  return f.description ? { ...item, text: f.description } : item;
}
export function waivedRisk(f: Finding, waived: string[] = []) {
  const legacy = (f.file + ' ' + f.key + ' weakens a test without a reason: ').toLowerCase().replace(/\s+/g, ' ');
  return waived.some(id => id === reviewFinding(f).id || id.startsWith(legacy));
}
export function scanFinding(file: string, kind: string, line: string): Finding {
  const key = 'W-' + createHash('sha1').update(file + kind + line).digest('hex').slice(0, 6);
  return { key, file, kind, line };
}
const jsDeclaration = /(?:^|\)\s+)\s*(?:await\s+)?(?:it|test|describe)(?:\.(?:skip|only|todo))?\s*\(\s*(['"`])(.+?)\1/;
export const declaration = (line: string) => line.match(jsDeclaration)?.[2]
  ?? line.match(/^\s*@Test\b[\s\S]*?\bfunc\s+(\w+)\s*\(/)?.[1]
  ?? line.match(/\bfunc\s+(test\w*)\s*\(/)?.[1] ?? line.match(/^\s*(@Test\b.*)/)?.[1];
export function fixedPrefix(line: string, name: string) {
  const declaration = jsDeclaration.exec(line);
  if (!declaration || declaration[2] !== name) return '';
  const template = declaration[1] === '`' && /^((?:\\.|[^\\$]|\$(?!\{))*)\$\{/.exec(name);
  const prefix = template ? template[1] : /^\s*\+/.test(line.slice(declaration.index + declaration[0].length)) ? name : '';
  return /[\s\p{P}]$/u.test(prefix) && (prefix.match(/[\p{L}\p{N}]+/gu)?.length ?? 0) >= 3 ? prefix : '';
}
const skipMarker = /\.(?:skip|only|todo|disabled)\b(?=\s*(?:\(|\.each\b))|\b(?:xit|xtest|xdescribe|XCTSkip\w*)\s*\(|\{\s*(?:skip|todo)\b/;
export const assertions = /\bassert(?:\.\w+)?\s*\(|\bexpect\s*\(|\bXCTAssert\w*\s*\(|#require\s*\(/g;
const strong = /\b(?:strictEqual|deepStrictEqual|deepEqual|equal|toBe|toEqual|toStrictEqual|XCTAssertEqual)\s*\(|#expect\(.*==/;
const weak = /\b(?:ok|assert|toBeTruthy|toBeDefined|match|toContain|XCTAssertNotNil|XCTAssertTrue)\s*\(/;
const numberLiteral = /\b\d(?:_?\d)*(?:\.\d(?:_?\d)*)?\b/g;

const runnerConfig = /(?:^|\/)(?:(?:jest|vitest|vite|playwright)\.config\.[^/]+|\.mocharc[^/]*)$/i;
function expected(line: string) {
  const matcher = /\bexpect\((.+?)\)\.(toBe|toEqual|toStrictEqual)\((.+)\)/.exec(line);
  if (matcher) return [matcher[2], matcher[1], matcher[3]];
  const call = /\b(assert\.(?:strictEqual|deepStrictEqual|equal|deepEqual)|XCTAssertEqual)\((.*)/.exec(line);
  if (!call) return;
  let depth = 0, start = 0;
  const args: string[] = [];
  for (const token of call[2].matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[()[\]{},]/g)) {
    if ('([{'.includes(token[0])) depth++;
    else if (token[0] === ',' && !depth || token[0] === ')' && !depth) {
      args.push(call[2].slice(start, token.index).trim());
      if (args.length === 2) return [call[1], ...args];
      start = token.index + 1;
    } else if (')]}'.includes(token[0])) depth--;
  }
}

function scriptEntries(line: string): [string, string][] {
  const entry = /^"([^"]+)"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(line);
  if (entry) return [[entry[1], entry[2]]];
  if (line.includes('"scripts"')) {
    try { return Object.entries(JSON.parse(line).scripts ?? {}).filter((pair): pair is [string, string] => typeof pair[1] === 'string'); }
    catch { /* A multi-line manifest has one script entry per line. */ }
  }
  return [];
}

export function weakenedTests(patch: string, scriptNames: string[] | Map<string, string[]> = []): Finding[] {
  const findings = new Map<string, Finding>();
  const flag = (row: Pick<Finding, 'file' | 'line' | 'lineNumber'>, kind: string, detail?: Partial<Finding>) => {
    const finding = scanFinding(row.file, kind, row.line);
    if (row.lineNumber !== undefined) finding.lineNumber = row.lineNumber;
    findings.set(finding.key + (detail?.test ?? ''), Object.assign(finding, detail));
  };
  const runnerRows: Row[] = [];
  const deletedTests = new Set<string>(), renamedTests = new Map<string, string>();
  const blocks = new Map<string, Row[]>(), scripts = new Map<string, (Row & { name: string; command: string })[]>();
  const declared: Row[] = [], markers: Row[] = [], testRows: Row[] = [];
  let oldFile = '', file = '', oldBlock = '', newBlock = '', hunk = 0, active = false, disabledIndent = -1;
  let newBlockFromHeader = false, oldLine = 0, newLine = 0;
  const lines = patch.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (raw.startsWith('diff --git ')) { active = false; oldFile = ''; continue; }
    if (!active && raw.startsWith('rename from ')) oldFile = raw.slice(12);
    if (!active && raw.startsWith('rename to ') && testFile.test(oldFile) && !fixtureFile.test(oldFile)) {
      const to = raw.slice(10);
      if (testFile.test(to) && !fixtureFile.test(to)) renamedTests.set(oldFile, to);
      else flag({ file: oldFile, line: raw }, 'Test file renamed out of test paths');
    }
    if (!active && raw.startsWith('--- ')) { oldFile = raw.slice(4).split('\t')[0].replace(/^a\//, ''); continue; }
    if (!active && raw.startsWith('+++ ')) {
      file = raw.slice(4).split('\t')[0].replace(/^b\//, '');
      if (file === '/dev/null' && testFile.test(oldFile) && !fixtureFile.test(oldFile)) deletedTests.add(oldFile);
      continue;
    }
    if (raw.startsWith('@@')) {
      const range = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(raw);
      oldLine = Number(range?.[1]); newLine = Number(range?.[2]);
      active = true; hunk++; disabledIndent = -1;
      oldBlock = newBlock = declaration(raw.split('@@')[2] ?? '') ?? '#' + hunk;
      newBlockFromHeader = true;
      continue;
    }
    if (!active || !/^[ +\-]/.test(raw)) continue;
    const sign = raw[0];
    let line = raw.slice(1).trim();
    // Swift Testing commonly puts the identical @Test attribute above each named function.
    const next = lines[i + 1];
    if (/^@Test\b/.test(line) && (sign === '-' ? oldFile : file).endsWith('.swift') && next?.[0] === sign &&
        /^\s*(?:(?:private|public|internal|static|class|mutating)\s+)*func\s+\w+\s*\(/.test(next.slice(1))) {
      line += '\n' + next.slice(1).trim();
      i++;
    }
    const lineNumber = sign === '-' ? oldLine : newLine;
    const consumed = line.includes('\n') ? 2 : 1;
    if (sign !== '+') oldLine += consumed;
    if (sign !== '-') newLine += consumed;
    const name = declaration(line);
    if (name && sign !== '+') oldBlock = name;
    if (name && sign !== '-') { newBlock = name; newBlockFromHeader = false; }
    if (sign !== '-' && line && !line.startsWith('#')) {
      const indent = raw.slice(1).search(/\S/);
      if (indent < disabledIndent || indent === disabledIndent && !line.startsWith('- ')) disabledIndent = -1;
      if (/^disabled_rules:/.test(line)) disabledIndent = indent;
    }
    if (sign === ' ') continue;
    const added = sign === '+';
    const row = { file: added ? file : oldFile, line, lineNumber, block: added ? newBlock : oldBlock, hunk, added, fromHeader: added && newBlockFromHeader };
    if (fixtureFile.test(row.file)) continue;
    if (added && /(?:\/\/|\/\*|\*|#)\s*(?:eslint-disable|@ts-(?:ignore|expect-error|nocheck)|swiftlint:disable|biome-ignore)\b/.test(line)) flag(row, 'Inline rule disabled');
    if (added && (runnerConfig.test(file) || /(?:^|\/)(?:\.?eslint(?:rc|\.config)|tsconfig|biome|\.swiftlint\.ya?ml)/i.test(file))
      && (/:\s*(?:\[\s*)?(?:["']off["']|0\b)/.test(line) || /["']?(?:strict|no\w+)["']?\s*:\s*false\b/.test(line) || disabledIndent >= 0 && /^-\s+\w/.test(line))) flag(row, 'Configuration rule disabled');
    if (runnerConfig.test(row.file)) {
      if (added && /\b(?:(?:passWithNoTests|allowOnly)["']?\s*:\s*true|forbidOnly["']?\s*:\s*false|(?:testPathIgnorePatterns|modulePathIgnorePatterns|coveragePathIgnorePatterns|testIgnore|exclude)["']?\s*:)/.test(line)) flag(row, 'Configuration rule disabled');
      if (/\b(?:branches|functions|lines|statements|retries|testTimeout|timeout)["']?\s*:/.test(line)) runnerRows.push(row);
    }
    if (/(^|\/)package\.json$/.test(row.file)) for (const [name, command] of scriptEntries(line)) {
      const configured = Array.isArray(scriptNames) ? scriptNames : scriptNames.get(row.file);
      if (!configured?.includes(name) && !/^(?:test|lint|check|typecheck|types)(?:[:_-][\w:-]+)?$/.test(name)) continue;
      const key = row.file + '\n' + name;
      if (!scripts.has(key)) scripts.set(key, []);
      scripts.get(key)!.push({ ...row, name, command });
    }
    if (!testFile.test(row.file)) continue;
    if (name) declared.push(row);
    if (skipMarker.test(line)) markers.push(row);
    testRows.push(row);
  }
  const addedNames = declared.filter(r => r.added), removedNames = declared.filter(r => !r.added);
  const blockKey = (row: Row) => (renamedTests.get(row.file) ?? row.file) + '\n' + row.block;
  const destinations = new Map<Row, Row>();
  const available = new Set(addedNames);
  // Reserve unchanged names before pairing the remaining declarations as renames.
  for (const matches of [
    (old: Row, next: Row) => old.file === next.file && old.block === next.block,
    (old: Row, next: Row) => old.block === next.block,
    (old: Row, next: Row) => old.hunk === next.hunk,
  ]) {
    for (const old of removedNames) {
      if (destinations.has(old)) continue;
      const next = addedNames.find(row => available.has(row) && matches(old, row));
      if (!next) continue;
      destinations.set(old, next);
      available.delete(next);
    }
  }
  const aliases = new Map<string, string>();
  for (const old of removedNames) {
    const next = destinations.get(old);
    if (next) aliases.set(blockKey(old), blockKey(next));
  }
  const oldMarkers = markers.filter(r => !r.added);
  for (const row of markers.filter(r => r.added)) {
    // A moved or edited test may already have the same skip on its old line.
    const index = oldMarkers.findIndex(old => old.line === row.line || (aliases.get(blockKey(old)) ?? blockKey(old)) === blockKey(row)
      && old.line.match(skipMarker)?.[0] === row.line.match(skipMarker)?.[0]);
    if (index < 0) flag(row, 'Test skipped or restricted');
    else oldMarkers.splice(index, 1);
  }
  for (const file of deletedTests) if (!removedNames.some(row => row.file === file)) {
    flag({ file, line: '--- a/' + file }, 'Test removed', { removed: testRows.filter(r => r.file === file).map(r => r.line) });
  }
  for (const row of testRows) {
    const original = blockKey(row);
    // Git labels later hunks with the old declaration, even for added lines.
    const key = row.added && !row.fromHeader ? original : aliases.get(original) ?? original;
    if (!blocks.has(key)) blocks.set(key, []);
    blocks.get(key)!.push(row);
  }
  for (const rows of blocks.values()) {
    const removed = rows.filter(r => !r.added), added = rows.filter(r => r.added);
    const evidence = (row: Row, items: Row[]) => ({
      removed: items.map(r => r.line),
      removedLines: items.every(r => r.file === row.file)
        ? items.filter(r => declaration(r.line) || r.line.match(assertions) || strong.test(r.line)).map(r => r.lineNumber)
        : undefined,
    });
    // A deleted test already has a finding for its declaration.
    const deleted = removed.find(r => declaration(r.line) && !destinations.has(r));
    if (deleted) {
      flag(deleted, 'Test removed', { test: deleted.block, ...evidence(deleted, removed) });
      if (!added.length) continue;
    }
    const count = (items: Row[]) => items.reduce((n, r) => n + (r.line.match(assertions)?.length ?? 0), 0);
    const before = count(removed), after = count(added);
    if (before > after) {
      const row = removed.find(r => r.line.match(assertions))!;
      const key = blockKey(row);
      const [file, test] = (aliases.get(key) ?? key).split('\n');
      const target = test.startsWith('#') || file === row.file && test === row.block ? undefined : { file, test };
      flag(row, 'Fewer assertions', {
        test: row.block.startsWith('#') ? undefined : row.block, ...evidence(row, removed),
        assertionChange: { before, after, changedLines: true, dropped: removed.filter(r => r.line.match(assertions)).map(r => r.line) },
        ...(target ? { assertionTarget: target } : {}),
      });
    }
    const prior = removed.map(r => expected(r.line)).filter(match => match !== undefined);
    for (const row of added) {
      const next = expected(row.line);
      if (next && prior.some(old => old[0] === next[0] && old[1] === next[1]) && !prior.some(old => old.every((arg, i) => arg === next[i]))) flag(row, 'Expected value changed');
    }
    const removedStrong = removed.filter(r => strong.test(r.line));
    if (removedStrong.length > added.filter(r => strong.test(r.line)).length) {
      const replacement = added.find(r => weak.test(r.line) && !strong.test(r.line));
      if (replacement) flag(replacement, 'Weaker assertion', evidence(replacement, removedStrong));
    }
    for (const next of added.filter(r => /timeout|setTimeout|waitFor|LessThan|GreaterThan|CloseTo|accuracy|within/i.test(r.line))) {
      const before = removed.find(r => r.hunk === next.hunk && r.line.replace(numberLiteral, '#') === next.line.replace(numberLiteral, '#'));
      if (!before) continue;
      const values = (line: string) => (line.match(numberLiteral) ?? []).map(n => Number(n.replaceAll('_', '')));
      const old = values(before.line);
      if (values(next.line).some((v,i) => /GreaterThan|CloseTo/.test(next.line) || /within/.test(next.line) && i === 0 ? v < old[i] : v > old[i])) flag(next, 'Limit widened');
    }
  }
  for (const row of runnerRows.filter(r => r.added)) {
    const before = runnerRows.find(r => !r.added && r.hunk === row.hunk && r.line.replace(numberLiteral, '#') === row.line.replace(numberLiteral, '#'));
    const settings = /\b(branches|functions|lines|statements|retries|testTimeout|timeout)["']?\s*:\s*(-?[\d_.]+)/g;
    const old = [...(before?.line ?? '').matchAll(settings)];
    if ([...row.line.matchAll(settings)].some(([_, key, value], i) => {
      if (!old[i]) return false;
      const delta = Number(value.replaceAll('_', '')) - Number(old[i][2].replaceAll('_', ''));
      return /^(retries|testTimeout|timeout)$/.test(key) ? delta > 0 : delta < 0;
    })) flag(row, 'Configuration rule disabled');
  }
  for (const rows of scripts.values()) {
    const before = rows.find(r => !r.added), after = rows.find(r => r.added);
    if (!before) continue;
    const detail = { script: { name: before.name, before: before.command, after: after?.command } };
    if (!after) flag(before, 'Check script removed', detail);
    else if (after.command !== before.command && (after.command.split(/&&|;/).length < before.command.split(/&&|;/).length
      || /^(?:true|exit\s+0|echo\b.*|:)?$/.test(after.command.trim()) || /\|\|\s*(?:true|exit\s+0)\s*$/.test(after.command))) flag(after, 'Check script weakened', detail);
  }
  return [...findings.values()];
}
