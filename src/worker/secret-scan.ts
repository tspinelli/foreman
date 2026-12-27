import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { secretsStop } from '../core/stuck-reasons.ts';
import type { Gate, Task } from '../core/types.ts';
import { runProcess, subscriptionEnvironment } from './runner.ts';

type Findings = NonNullable<NonNullable<Task['secrets']>['found']>;
type Waivers = NonNullable<NonNullable<Task['secrets']>['allowed']>;
export class SecretScanError extends Error {}

export async function findGitleaks(env: NodeJS.ProcessEnv) {
  const paths = env.FOREMAN_GITLEAKS !== undefined
    ? [env.FOREMAN_GITLEAKS]
    : [...(env.PATH ?? '').split(delimiter).filter(Boolean), '/opt/homebrew/bin', '/usr/local/bin'].map(dir => join(dir, 'gitleaks'));
  for (const path of paths) {
    if (!path) continue;
    try {
      await access(path, constants.X_OK);
      if ((await stat(path)).isFile()) return resolve(path);
    } catch {}
  }
}

export async function scanCommits(cwd: string, base: string, range: string, allowed: Waivers, signal: AbortSignal, cache: string):
  Promise<{ skipped: true; findings?: undefined } | { skipped?: undefined; findings: Findings }> {
  const env = subscriptionEnvironment();
  const command = await findGitleaks(env);
  signal.throwIfAborted();
  if (!command) return { skipped: true };

  const gitEnv = { ...env, GIT_NO_REPLACE_OBJECTS: '1' };
  const git = (args: string[]) => promisify(execFile)('git', args, { cwd, env: gitEnv, signal, encoding: 'buffer' })
    .then(({ stdout }) => stdout);
  let scratch: { folder: string; config: string; ignore: string; report: string } | undefined;
  let problem = 'Foreman could not prepare the scan from the task base';
  try {
    await mkdir(cache, { recursive: true, mode: 0o700 });
    const folder = await mkdtemp(join(cache, 'scan-'));
    const report = join(folder, 'report.json');
    const config = join(folder, 'rules.toml');
    const ignore = join(folder, 'ignore');
    scratch = { folder, config, ignore, report };
    const gitDir = (await git(['rev-parse', '--absolute-git-dir'])).toString().trimEnd();
    const files = (await git(['ls-tree', '-z', '--name-only', base, '--', '.gitleaks.toml', '.gitleaksignore'])).toString().split('\0');
    const save = async (name: string, path: string, fallback: string) => {
      const contents = files.includes(name) ? await git(['show', `${base}:${name}`]) : fallback;
      await writeFile(path, contents, { flag: 'wx', mode: 0o600 });
    };
    await save('.gitleaks.toml', config, '[extend]\nuseDefault = true\n');
    await save('.gitleaksignore', ignore, '');

    problem = 'gitleaks did not complete the scan';
    let diagnostic = false;
    // Gitleaks also loads .gitleaksignore from the scan source, even with an explicit ignore file.
    const { exit } = await runProcess(command, [
      // Include edits made during conflict resolution without scanning both sides of a merge.
      'git', folder, '--log-opts=--diff-merges=remerge ' + range, '--redact', '--report-format', 'json',
      '--config', config, '--gitleaks-ignore-path', ignore,
      '--report-path', report, '--exit-code', '0', '--no-banner', '--log-level', 'error',
    ], { cwd: folder, signal, env: { ...gitEnv, GIT_DIR: gitDir }, stderr: chunk => { diagnostic ||= Boolean(chunk.trim()); } });
    signal.throwIfAborted();
    if (exit || diagnostic) {
      // Gitleaks 8.30.1 can report a Git error on stderr and still exit zero.
      problem = exit ? `gitleaks exited with status ${exit}` : 'gitleaks reported an error with exit status 0';
      throw new Error();
    }
    problem = 'gitleaks did not return a readable report';
    const entries = JSON.parse(await readFile(report, 'utf8'));
    if (!Array.isArray(entries)) throw new Error();
    const findings: Findings = [];
    for (const { RuleID: rule, File: file, StartLine: line, EndLine: end, Commit: commit } of entries) {
      if (typeof rule !== 'string' || !rule || typeof file !== 'string' || !file || !Number.isSafeInteger(line) || line < 1) throw new Error();
      if (allowed.some(entry => entry.rule === rule && entry.file === file)) continue;
      if (/(^|\/)Podfile\.lock$/.test(file) && end === line && typeof commit === 'string' && /^[a-f0-9]{40}$/.test(commit)) {
        const contents = await git(['show', `${commit}:${file}`]).catch(() => undefined);
        const lines = contents?.toString().split(/\r?\n/);
        const checksum = lines?.[line - 1] ?? '';
        if (/^PODFILE CHECKSUM: [a-f0-9]{40}$/i.test(checksum)) continue;
        if (lines && /^ {2}[\w./+-]+: [a-f0-9]{40}$/i.test(checksum)) {
          const header = lines.slice(0, line - 1).findLast(text => /^\S/.test(text));
          if (header === 'SPEC CHECKSUMS:') continue;
        }
      }
      findings.push({ rule, file, line });
    }
    signal.throwIfAborted();
    return { findings };
  } catch {
    signal.throwIfAborted();
    throw new SecretScanError(`The secrets scan couldn't run (${problem}). Try again.`);
  } finally {
    if (scratch) {
      const { folder, config, ignore, report } = scratch;
      await Promise.all([config, ignore, report].map(file => unlink(file).catch(() => {})));
      await rmdir(folder).catch(() => {});
    }
  }
}

export const secretsFindingText = (findings: Findings) => findings.map(({ file, line, rule }) => `${file} line ${line} (${rule})`).join(', ');
export const secretsStopText = (findings: Findings) =>
  `${secretsStop} ${secretsFindingText(findings)}. Choose Ask for changes to remove it, or allow it once if it is not a secret.`;
export const secretsSkipped = 'gitleaks is not installed';
export const secretsPassed = "Secrets check passed: gitleaks found nothing in this task's commits.";
export const secretsGate = (status: Gate['status'], detail: string): Gate =>
  ({ key: 'secrets', name: 'Secrets', why: "Scans this task's commits for keys and passwords before landing.", status, detail, rounds: 0 });
export const withSecretsGate = (gates: Gate[] | undefined, gate: Gate) => [...(gates ?? []).filter(g => g.key !== 'secrets'), gate];
