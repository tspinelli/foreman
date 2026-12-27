import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { scanCommits, secretsStopText } from '../src/worker/secret-scan.ts';

const finding = { rule: 'example-rule', file: 'keys.txt', line: 2 };
const report = JSON.stringify([{
  RuleID: finding.rule, File: finding.file, StartLine: finding.line,
  Secret: 'not-a-real-secret', Match: 'not-a-real-match',
}]);

async function fixture(t: TestContext) {
  const temp = await mkdtemp(join(tmpdir(), 'foreman-secret-scan-'));
  const root = join(temp, 'repo'), cache = join(temp, 'cache'), executable = join(temp, 'fake-gitleaks');
  const previous = process.env.FOREMAN_GITLEAKS;
  t.after(async () => {
    if (previous === undefined) delete process.env.FOREMAN_GITLEAKS;
    else process.env.FOREMAN_GITLEAKS = previous;
    await rm(temp, { recursive: true, force: true }).catch(error => { if (error.code !== 'EPERM') throw error; });
  });
  process.env.FOREMAN_GITLEAKS = executable;
  await mkdir(root);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Foreman Test');
  git('config', 'user.email', 'test@example.invalid');
  git('commit', '-qm', 'Base', '--allow-empty', '--no-gpg-sign');
  const base = git('rev-parse', 'HEAD');
  const fake = (body = `printf '%s\\n' '${report}' > "$report"`) => writeFile(executable, `#!/bin/sh
printf '%s\\n' "$@" > "$0.args"
source="$2"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --report-path) report="$2"; shift ;;
    --config) config="$2"; shift ;;
    --gitleaks-ignore-path) ignore="$2"; shift ;;
    --log-opts=*) range="$(printf '%s' "$1" | cut -d ' ' -f 2-)" ;;
  esac
  shift
done
${body}
`, { mode: 0o700 });
  const scan = (range = base + '..HEAD', allowed: { rule: string; file: string }[] = []) =>
    scanCommits(root, range.slice(0, range.indexOf('..')), range, allowed, new AbortController().signal, cache);
  return { root, cache, base, executable, fake, git, scan };
}

test('the secrets scan keeps only finding locations and rules', async t => {
  const f = await fixture(t);
  await f.fake();
  const filesLeft = async () => (await readdir(f.cache, { recursive: true, withFileTypes: true })).filter(entry => !entry.isDirectory());
  const result = await f.scan();
  assert.deepEqual(result, { findings: [finding] });
  assert.equal(secretsStopText(result.findings!),
    'Secrets found before landing: keys.txt line 2 (example-rule). Choose Ask for changes to remove it, or allow it once if it is not a secret.');
  assert.deepEqual(await filesLeft(), []);
  for (const exit of [0, 3]) {
    await f.fake(`echo not-a-real-secret >&2\nexit ${exit}`);
    await assert.rejects(f.scan(), {
      message: `The secrets scan couldn't run (${exit ? 'gitleaks exited with status 3' : 'gitleaks reported an error with exit status 0'}). Try again.`,
    });
    assert.deepEqual(await filesLeft(), []);
  }
});

test('the secrets scan asks Git for the task commit range with redaction', async t => {
  const f = await fixture(t);
  const { git, base } = f;
  const empty = git('write-tree');
  await writeFile(join(f.root, 'keys.txt'), '\nnot-a-real-secret\n');
  git('add', 'keys.txt');
  const added = git('commit-tree', git('write-tree'), '-p', base, '-m', 'Add placeholder');
  const tip = git('commit-tree', empty, '-p', added, '-m', 'Remove placeholder');
  const range = `${base}..${tip}`;
  await f.fake(`for commit in $(git -C "$source" rev-list $range); do
  if [ "$commit" = "${added}" ]; then
    printf '%s\\n' '${report}' > "$report"
    exit 0
  fi
done
printf '[]\\n' > "$report"`);
  assert.deepEqual(await f.scan(range), { findings: [finding] });
  const args = (await readFile(f.executable + '.args', 'utf8')).split('\n');
  assert.equal(args[0], 'git');
  assert.deepEqual(args.slice(2, 4), ['--log-opts=--diff-merges=remerge ' + range, '--redact']);
  assert.deepEqual(await f.scan(range + ' ^' + added), { findings: [] });
});

test('the secrets scan only uses settings from the base commit', async t => {
  const f = await fixture(t);
  const toml = join(f.root, '.gitleaks.toml'), ignore = join(f.root, '.gitleaksignore');
  await writeFile(toml, 'title = "base rules"\n');
  await writeFile(ignore, '# base ignores\n');
  f.git('add', '.gitleaks.toml', '.gitleaksignore');
  f.git('commit', '-qm', 'Base scanner settings', '--no-gpg-sign');
  const base = f.git('rev-parse', 'HEAD');
  await writeFile(toml, 'title = "task rules"\n');
  await writeFile(ignore, '# task ignores\n');
  f.git('commit', '-qam', 'Task scanner settings', '--no-gpg-sign');
  await writeFile(ignore, '# uncommitted ignores\n');
  const scanWith = async (expected: string, range?: string) => {
    await f.fake(`set -eu
test ! -e "$source/.gitleaksignore"
test ! -e "$source/.gitleaks.toml"
test . -ef "$source"
${expected}
printf '%s\\n' '${report}' > "$report"`);
    assert.deepEqual(await f.scan(range), { findings: [finding] });
  };
  await scanWith(`test "$(cat "$config")" = 'title = "base rules"'
test "$(cat "$ignore")" = '# base ignores'`, base + '..HEAD');
  await scanWith(`grep -q 'useDefault = true' "$config"
test ! -s "$ignore"`);
});

test('a secrets waiver matches both the rule and the file', async t => {
  const f = await fixture(t);
  await f.fake();
  assert.deepEqual(await f.scan(undefined, [{ rule: finding.rule, file: 'other.txt' }]), { findings: [finding] });
  assert.deepEqual(await f.scan(undefined, [{ rule: 'other-rule', file: finding.file }]), { findings: [finding] });
  assert.deepEqual(await f.scan(undefined, [{ rule: finding.rule, file: finding.file }]), { findings: [] });
});

test('the secrets scan skips CocoaPods checksums and reports other Podfile.lock findings', async t => {
  const f = await fixture(t);
  const file = 'ios/Podfile.lock';
  const digest = '0123456789abcdef0123456789abcdef01234567';
  await mkdir(join(f.root, 'ios'));
  await writeFile(join(f.root, file), [
    'SPEC CHECKSUMS:',
    `  React-cxxstableapi: ${digest}`,
    '',
    `PODFILE CHECKSUM: ${digest}`,
    '',
    'OTHER:',
    `  API_KEY: ${digest}`,
    '',
  ].join('\n'));
  f.git('add', file);
  const commit = f.git('commit-tree', f.git('write-tree'), '-p', f.base, '-m', 'Add Podfile.lock');
  const rule = 'generic-api-key';
  const entries = [2, 4, 7].map(line => ({
    RuleID: rule, File: file, StartLine: line, EndLine: line, Commit: commit,
  }));
  await f.fake(`printf '%s\\n' '${JSON.stringify(entries)}' > "$report"`);
  assert.deepEqual(await f.scan(`${f.base}..${commit}`), { findings: [{ rule, file, line: 7 }] });
});

test('a missing gitleaks executable skips the scan', async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.scan(), { skipped: true });
});
