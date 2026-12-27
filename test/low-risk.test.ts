import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { ForemanStore, type Gate, type Task } from '../src/core/index.ts';
import { lowRiskDigest, lowRiskRoutes, lowRiskStats } from '../src/server/low-risk.ts';
import { ownChange } from '../src/worker/acceptance.ts';
import { lowRiskCheck, readSwitch } from '../src/worker/low-risk.ts';

const source = 'server/answer.js';
const tests: Gate = { key: 'tests', name: 'Tests', status: 'passed', rounds: 0, detail: '', why: '' };
const settings = { on: true, folders: ['server'] };
const facts = { files: 1, lines: 2, fixed: false, why: 'All checks passed.' };

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'foreman-low-risk-'));
  const repo = join(root, 'repo');
  const store = await ForemanStore.open(join(root, 'data'), { watch: false, cache: join(root, 'cache') });
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true }).catch(error => {
      if (error.code !== 'EPERM' && error.code !== 'ENOTEMPTY') throw error;
    });
  });
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Foreman Test',
    '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8' }).trim();
  await mkdir(repo);
  git('init', '-qb', 'main');
  const write = async (file: string, text: string) => {
    const path = join(repo, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  };
  const commit = (parent?: string) => {
    git('add', '-A');
    const head = git('commit-tree', git('write-tree'), '-m', 'Low-risk fixture', ...(parent ? ['-p', parent] : []));
    git('update-ref', 'HEAD', head);
    return head;
  };
  await write(source, 'export const answer = 0;\nexport const other = 1;\n');
  await write('server/lib/deep/tools.js', 'export const tool = 1;\n');
  await write('somewhere/other.js', 'export const other = 1;\n');
  const base = commit();
  const projectInput = { id: 'trial', name: 'Trial', repo, base: 'main', subdir: '', setup: '', checks: [], agent: 'codex' as const, rules: '' };
  const project = await store.writeProject(projectInput);
  const task = await store.createTask(project.id, { title: 'Correct the answer', request: 'Use 42 for the answer.' }, current => ({
    ...current, state: 'checking', outcome: 'code', worktree: repo, base, gates: [tests],
  }));
  const check = async (overrides: Partial<Task> = {}, folders = settings) => {
    const signal = AbortSignal.timeout(10000);
    return lowRiskCheck(project, { ...task, ...overrides }, folders, await ownChange(repo, base, signal), signal);
  };
  return { store, project, task, repo, git, write, commit, base, check };
}

test('low-risk settings start off and only offer the first two folder levels', async t => {
  const f = await fixture(t);
  assert.deepEqual(await readSwitch(f.store, f.project.id), { on: false, folders: [] });
  async function request(method: string, value?: unknown) {
    const headers = value ? { 'content-type': 'application/json' } : {};
    const req = Object.assign(Readable.from(value ? [Buffer.from(JSON.stringify(value))] : []), { method, headers });
    let payload;
    const res = { writeHead() {}, end(json: string) { payload = JSON.parse(json); } };
    assert.ok(await lowRiskRoutes(f.store, req as IncomingMessage, res as unknown as ServerResponse, '/api/projects/trial/low-risk', new URLSearchParams()));
    return payload;
  }
  assert.deepEqual(await request('GET'), { on: false, folders: [], available: ['server', 'server/lib', 'somewhere'] });
  await assert.rejects(request('POST', { on: true, folders: ['server/lib/deep'] }), /choose folders/i);
  assert.deepEqual(await request('POST', settings), settings);
  assert.deepEqual(await readSwitch(f.store, f.project.id), settings);
});

test('low-risk eligibility requires a small code-only edit and clean gates', async t => {
  const f = await fixture(t);
  await f.write(source, 'export const answer = 42;\nexport const other = 1;\n');
  f.commit(f.base);
  const result = await f.check({ gates: [{ ...tests, rounds: 1 }] });
  assert.ok('fixed' in result && result.fixed);
  assert.equal(result.lines, 2);
  const quick = await f.check({ lane: 'fast', outcome: undefined });
  assert.ok('lines' in quick && quick.lines === 2, 'A quick change without a planned outcome should qualify.');

  const cases: [Partial<Task>, RegExp][] = [
    [{ kind: 'research' }, /ordinary code/],
    [{ outcome: 'staged' }, /ordinary code/],
    [{ request: "Use 42 for the answer.\n\nOwner's decision: Use a number" }, /ordinary code/],
    [{ gates: [{ ...tests, status: 'skipped' }] }, /skipped/],
    [{ gates: [] }, /passed Tests/],
    [{ gates: [tests, { ...tests, key: 'security' }] }, /security review/],
    [{ review_scope: { review: { waived: ['finding'] } } }, /waiver/],
    [{ test_weakening: [{ blocking: false } as NonNullable<Task['test_weakening']>[number]] }, /test scan/],
    [{ secrets: { allowed: [{ rule: 'sample', file: source }] } }, /secrets scan/],
    [{ screen_proof: { at: f.task.created } }, /screen check/],
    [{ request: 'Delete the export.' }, /remove a feature/],
  ];
  for (const [task, reason] of cases) {
    const stopped = await f.check(task);
    assert.match('stop' in stopped ? stopped.stop : '', reason);
  }
  assert.match((await f.check({}, { on: true, folders: [] }) as { stop: string }).stop, /Choose folders/);
  assert.match((await f.check({}, { on: true, folders: ['somewhere'] }) as { stop: string }).stop, /outside the folders/);
});

test('low risk stops on protected files, screen strings and removal hunks', async t => {
  const f = await fixture(t);
  const cases = [
    ['server/view/example.css', 'body{}\n', /screen file/],
    ['server/data/cache.sql', 'SELECT 1;\n', /data or migration/],
    ['server/native/Calc.swift', 'let n = 1\n', /native file/],
    ['server/tools/Gemfile', 'source "foo"\n', /protected file/],
    ['server/fastlane/Fastfile', 'lane :beta\n', /protected file/],
    [source, 'import React from "react";\nexport const answer = 42;\nexport const other = 1;\n', /screen framework/],
    [source, 'export const answer = "Forty two";\nexport const other = 1;\n', /user-facing string/],
    [source, 'export const result = 42;\nexport const other = 1;\n', /remove behaviour/],
    [source, 'export const other = 1;\n', /remove behaviour/],
    [source, 'export const answer = 42;\n' + '// line\n'.repeat(40), /changed lines exceed/],
  ] as const;
  for (const [file, text, reason] of cases) {
    f.git('reset', '--hard', f.base);
    await f.write(file, text);
    f.commit(f.base);
    const result = await f.check();
    assert.match('stop' in result ? result.stop : '', reason, file);
  }
});

test('the digest uses the local midnight boundary and retains the actual landing date', () => {
  const item = (id: string, date: Date, undone?: Task['undone']) => ({
    id, title: 'Correct the answer', state: 'done', landed_commit: 'commit', updated: new Date().toISOString(),
    low_risk: { ...facts, at: date.toISOString() }, undone,
    change_report: { plain_words: 'The answer is now 42. The previous value was zero.' },
  } as Task);
  const now = new Date(2026, 11, 12, 8);
  const digest = lowRiskDigest([
    item('today', new Date(2026, 11, 12)),
    item('yesterday', new Date(2026, 11, 11, 23, 59), { by: 'undo', commit: 'other' }),
    item('too-old', new Date(2026, 11, 10, 23, 59)),
  ], now);
  assert.deepEqual(digest.today.map(({ id, change }) => [id, change]), [['today', 'The answer is now 42.']]);
  assert.deepEqual(digest.yesterday.map(({ id, undone }) => [id, undone]), [['yesterday', 'undo']]);
});

test('Usage counts a later fix to an original line and excludes an unrelated edit and the undo', async t => {
  const f = await fixture(t);
  const start = new Date(2026, 10, 1, 12);
  const at = (days: number) => new Date(+start + days * 86400000).toISOString();
  const landing = (title: string, landed_commit: string, when: string, details: Partial<Task> = {}) =>
    f.store.createTask(f.project.id, { title, request: title }, task => ({
      ...task, state: 'done', landed_commit, created: when, updated: when, ...details,
    }));
  await f.write(source, 'export const answer = 42;\nexport const other = 1;\n');
  const commit = f.commit(f.base);
  const original = await landing('Correct the answer', commit, at(0), { low_risk: { ...facts, at: at(0) } });
  await f.write(source, 'export const answer = 42;\nexport const other = 2;\n');
  const unrelated = f.commit(commit);
  await landing('Change the other value', unrelated, at(1));
  await f.write(source, 'export const answer = 0;\nexport const other = 2;\n');
  const undo = await landing('Undo the answer', f.commit(unrelated), at(2), { reverts: { task: original.id, commit } });
  await f.store.updateTask(original.id, task => ({ ...task, undone: { by: undo.id, commit: undo.landed_commit! } }));
  const expected = { project: f.project.id, name: f.project.name, landings: 1, undone: 1, fixed_again: 0, unknown: 0 };
  assert.deepEqual(await lowRiskStats(f.store, f.project, +start, Date.parse(at(3))), expected);
  f.git('reset', '--hard', unrelated);
  await f.write(source, 'export const answer = 43;\nexport const other = 2;\n');
  await landing('Fix the answer again', f.commit(unrelated), at(3));
  assert.deepEqual(await lowRiskStats(f.store, f.project, +start, Date.parse(at(1))), { ...expected, fixed_again: 1 });
});
