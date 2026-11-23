import { createHash } from 'node:crypto';

export type Finding = { key: string; file: string; kind: string; line: string };
type Row = { file: string; line: string; block: string; hunk: number; added: boolean; fromHeader: boolean };
export const testFile = /(?:^|\/)(?:tests?|__tests__|\w*Tests)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|Tests?\.swift$/i;
const declaration = (line: string) => line.match(/(?:^|\)\s+)\s*(?:await\s+)?(?:it|test|describe)(?:\.(?:skip|only|todo))?\s*\(\s*(['"`])(.+?)\1/)?.[2]
  ?? line.match(/^\s*@Test\b[\s\S]*?\bfunc\s+(\w+)\s*\(/)?.[1]
  ?? line.match(/\bfunc\s+(test\w*)\s*\(/)?.[1] ?? line.match(/^\s*(@Test\b.*)/)?.[1];
const assertions = /\bassert(?:\.\w+)?\s*\(|\bexpect\s*\(|\bXCTAssert\w*\s*\(|#require\s*\(/g;
const strong = /\b(?:strictEqual|deepStrictEqual|deepEqual|equal|toBe|toEqual|toStrictEqual|XCTAssertEqual)\s*\(|#expect\(.*==/;
const weak = /\b(?:ok|assert|toBeTruthy|toBeDefined|match|toContain|XCTAssertNotNil|XCTAssertTrue)\s*\(/;
const numberLiteral = /\b\d(?:_?\d)*(?:\.\d(?:_?\d)*)?\b/g;

export function weakenedTests(patch: string): Finding[] {
  const findings = new Map<string, Finding>();
  const flag = (row: Pick<Row, 'file' | 'line'>, kind: string) => {
    const { file, line } = row;
    const key = 'W-' + createHash('sha1').update(file + kind + line).digest('hex').slice(0, 6);
    findings.set(key, { key, file, kind, line });
  };
  const blocks = new Map<string, Row[]>(), scripts = new Map<string, Row[]>();
  const declared: Row[] = [], markers: Row[] = [], testRows: Row[] = [];
  let oldFile = '', file = '', oldBlock = '', newBlock = '', hunk = 0, active = false, disabledIndent = -1;
  let newBlockFromHeader = false;
  const lines = patch.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (raw.startsWith('diff --git ')) { active = false; oldFile = ''; continue; }
    if (!active && raw.startsWith('rename from ')) oldFile = raw.slice(12);
    if (!active && raw.startsWith('rename to ') && testFile.test(oldFile) && !testFile.test(raw.slice(10))) {
      flag({ file: oldFile, line: raw }, 'Test file renamed out of test paths');
    }
    if (!active && raw.startsWith('--- ')) { oldFile = raw.slice(4).split('\t')[0].replace(/^a\//, ''); continue; }
    if (!active && raw.startsWith('+++ ')) { file = raw.slice(4).split('\t')[0].replace(/^b\//, ''); continue; }
    if (raw.startsWith('@@')) {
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
    const row = { file: added ? file : oldFile, line, block: added ? newBlock : oldBlock, hunk, added, fromHeader: added && newBlockFromHeader };
    if (added && /(?:\/\/|\/\*|\*|#)\s*(?:eslint-disable|@ts-(?:ignore|expect-error|nocheck)|swiftlint:disable|biome-ignore)\b/.test(line)) flag(row, 'Inline rule disabled');
    if (added && /(?:^|\/)(?:\.?eslint(?:rc|\.config)|tsconfig|biome|\.swiftlint\.ya?ml)/i.test(file)
      && (/:\s*(?:\[\s*)?(?:["']off["']|0\b)/.test(line) || /["']?(?:strict|no\w+)["']?\s*:\s*false\b/.test(line) || disabledIndent >= 0 && /^-\s+\w/.test(line))) flag(row, 'Configuration rule disabled');
    const script = /^"((?:test|lint|check|typecheck|types)(?:[:_-][\w:-]+)?)"\s*:\s*"/.exec(line);
    if (/(^|\/)package\.json$/.test(row.file) && script) {
      const key = row.file + '\n' + script[1];
      if (!scripts.has(key)) scripts.set(key, []);
      scripts.get(key)!.push(row);
    }
    if (!testFile.test(row.file)) continue;
    if (name) declared.push(row);
    if (/\.(?:skip|only|todo|disabled)\s*\(|\b(?:xit|xdescribe|XCTSkip\w*)\s*\(|\{\s*(?:skip|todo)\b/.test(line)) markers.push(row);
    testRows.push(row);
  }
  // A delete/add move can carry an existing skip to another test file.
  const oldMarkers = new Map<string, number>();
  for (const row of markers.filter(r => !r.added)) oldMarkers.set(row.line, (oldMarkers.get(row.line) ?? 0) + 1);
  for (const row of markers.filter(r => r.added)) {
    const matching = oldMarkers.get(row.line) ?? 0;
    if (matching) oldMarkers.set(row.line, matching - 1);
    else flag(row, 'Test skipped or restricted');
  }
  const addedNames = declared.filter(r => r.added), removedNames = declared.filter(r => !r.added);
  const blockKey = (row: Row) => row.file + '\n' + row.block;
  const destinations = new Map<Row, Row>();
  const available = new Set(addedNames);
  // Reserve unchanged names before pairing the remaining declarations as renames.
  for (const matches of [
    (old: Row, next: Row) => old.file === next.file && old.block === next.block,
    (old: Row, next: Row) => old.block === next.block,
    (old: Row, next: Row) => old.file === next.file && old.hunk === next.hunk,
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
    else flag(old, 'Test removed');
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
    // A deleted test already has a finding for its declaration.
    if (!added.length && removed.some(r => declaration(r.line))) continue;
    const count = (items: Row[]) => items.reduce((n, r) => n + (r.line.match(assertions)?.length ?? 0), 0);
    if (count(removed) > count(added)) flag(removed.find(r => r.line.match(assertions))!, 'Fewer assertions');
    if (removed.filter(r => strong.test(r.line)).length > added.filter(r => strong.test(r.line)).length) {
      const replacement = added.find(r => weak.test(r.line) && !strong.test(r.line));
      if (replacement) flag(replacement, 'Weaker assertion');
    }
    for (const next of added.filter(r => /timeout|setTimeout|waitFor|LessThan|GreaterThan|CloseTo|accuracy|within/i.test(r.line))) {
      const before = removed.find(r => r.hunk === next.hunk && r.line.replace(numberLiteral, '#') === next.line.replace(numberLiteral, '#'));
      if (!before) continue;
      const values = (line: string) => (line.match(numberLiteral) ?? []).map(n => Number(n.replaceAll('_', '')));
      const old = values(before.line);
      if (values(next.line).some((v,i) => /GreaterThan|CloseTo/.test(next.line) || /within/.test(next.line) && i === 0 ? v < old[i] : v > old[i])) flag(next, 'Limit widened');
    }
  }
  for (const rows of scripts.values()) {
    const before = rows.find(r => !r.added), after = rows.find(r => r.added);
    if (!before) continue;
    if (!after) flag(before, 'Check script removed');
    else if (after.line.split(/&&|;/).length < before.line.split(/&&|;/).length || /:\s*"\s*(?:true|exit\s+0|echo\b[^"]*|:)?\s*"[,]?$/.test(after.line)) flag(after, 'Check script weakened');
  }
  return [...findings.values()];
}
