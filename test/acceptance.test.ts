import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { secretsStop } from '../src/core/stuck-reasons.ts';
import { transition } from '../src/core/transitions.ts';
import type { Task } from '../src/core/types.ts';
import { ownChange, sinceAccepted } from '../src/worker/acceptance.ts';

async function fixture(t: TestContext, text: string) {
  const repo = await mkdtemp(join(tmpdir(), 'foreman-acceptance-'));
  t.after(() => rm(repo, { recursive: true, force: true }).catch(error => {
    if (error.code !== 'EPERM' && error.code !== 'ENOTEMPTY') throw error;
  }));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Foreman Test', '-c', 'user.email=test@example.invalid',
    '-c', 'core.filemode=true', ...args], { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  const write = (file: string, content: string) => writeFile(join(repo, file), content);
  const commit = (parent?: string) => {
    git('add', '-A');
    const head = git('commit-tree', git('write-tree'), '-m', 'Fixture snapshot', ...(parent ? ['-p', parent] : []));
    git('update-ref', 'HEAD', head);
    return head;
  };
  await write('a.txt', text);
  await write('b.txt', text);
  const base = commit();
  const snapshot = (from = base) => ownChange(repo, from, AbortSignal.timeout(10_000));
  return { repo, write, commit, base, snapshot };
}

test('upstream lines shifting the same hunk keep the fingerprint', async t => {
  const text = 'heading\nfirst\nsecond\nthird\nold\nfifth\nsixth\nseventh\n';
  const f = await fixture(t, text);
  await f.write('a.txt', text.replace('old', 'new'));
  f.commit(f.base);
  const accepted = await f.snapshot();
  await f.write('a.txt', 'upstream addition\n' + text);
  const mergedBase = f.commit(f.base);
  await f.write('a.txt', 'upstream addition\n' + text.replace('old', 'new'));
  f.commit(mergedBase);
  const merged = await f.snapshot(mergedBase);
  assert.notEqual(merged.head, accepted.head);
  assert.equal(merged.id, accepted.id);
});

test('changing a task line changes the fingerprint and shows the changed hunk', async t => {
  const f = await fixture(t, 'old\n');
  await f.write('a.txt', 'accepted\n');
  f.commit(f.base);
  const accepted = await f.snapshot();
  await f.write('a.txt', 'revised\n');
  f.commit(f.base);
  const revised = await f.snapshot();
  assert.notEqual(revised.id, accepted.id);
  assert.deepEqual(sinceAccepted(accepted, revised), [{ file: 'a.txt', removed: ['-old', '+accepted'], added: ['-old', '+revised'] }]);
});

test('a changed hunk with the same edited lines shows a file note', async t => {
  const f = await fixture(t, 'heading\nold\n');
  await f.write('a.txt', 'heading\nnew\n');
  f.commit(f.base);
  const accepted = await f.snapshot();
  await f.write('a.txt', 'new heading\nold\n');
  const mergedBase = f.commit(f.base);
  await f.write('a.txt', 'new heading\nnew\n');
  f.commit(mergedBase);
  const merged = await f.snapshot(mergedBase);
  assert.notEqual(merged.id, accepted.id);
  assert.deepEqual(sinceAccepted(accepted, merged), [{
    file: 'a.txt', notes: ["The task's edited lines are the same. Their surrounding lines or location changed."], removed: [], added: [],
  }]);
});

test('the same edit in an identical block or another file has a different fingerprint', async t => {
  const block = 'first\nsecond\nthird\nold\nfifth\nsixth\nseventh\n';
  const edited = block.replace('old', 'new');
  const f = await fixture(t, block + block);
  await f.write('a.txt', edited + block);
  f.commit(f.base);
  const first = await f.snapshot();
  await f.write('a.txt', block + edited);
  f.commit(f.base);
  assert.notEqual((await f.snapshot()).id, first.id);
  await f.write('a.txt', block + block);
  await f.write('b.txt', edited + block);
  f.commit(f.base);
  assert.notEqual((await f.snapshot()).id, first.id);
});

test('a mode-only change shows a permissions note without lines', async t => {
  const f = await fixture(t, 'old\n');
  const accepted = await f.snapshot();
  await chmod(join(f.repo, 'a.txt'), 0o755);
  f.commit(f.base);
  const executable = await f.snapshot();
  assert.notEqual(executable.id, accepted.id);
  assert.deepEqual(sinceAccepted(accepted, executable), [{
    file: 'a.txt', notes: ['This file is newly changed by this task.', 'File permissions changed (now executable).'], removed: [], added: [],
  }]);
});

test('ready carries acceptance only after passed or skipped gates and before send-back', () => {
  const reviewed_change = { id: 'reviewed', head: 'head' };
  const ready: Task = {
    id: 'trial-0001', project: 'trial', title: 'Keep acceptance', state: 'ready', needs_you: true, needs_you_reason: '',
    source: 'direct', size: 'small', steps: ['code', 'check'], agent: 'codex', model: '', budget: { minutes: 1, tokens: 1 },
    created: '', updated: '', request: '', plan: '', result: '', owner_notes: '', attachments: [], reviewed_change, since_accepted: [],
  };
  const accepted = transition(ready, 'accept');
  assert.ok(accepted.ok);
  assert.deepEqual(accepted.task.accepted_change, reviewed_change);
  assert.equal(accepted.task.since_accepted, undefined);
  const checking: Task = { ...accepted.task, state: 'checking', carry_acceptance: true,
    gates: [{ key: 'tests', name: 'Tests', status: 'passed', detail: '', why: '', rounds: 0 }] };
  const carried = transition(checking, 'ready');
  assert.ok(carried.ok);
  assert.equal(carried.task.state, 'landing');
  assert.equal(carried.task.carry_acceptance, undefined);
  assert.equal(carried.event.type, 'acceptance-kept');
  assert.equal(carried.event.data.carried, true);
  assert.equal(transition({ ...checking, gates: [{ ...checking.gates![0], status: 'failed' }] }, 'ready').ok, false);
  const sentBack = transition({ ...checking, state: 'ready' }, 'request-changes', 'Try again.');
  assert.ok(sentBack.ok);
  assert.equal(sentBack.task.accepted_change, undefined);
  const checkedAgain = transition({ ...sentBack.task, state: 'checking', carry_acceptance: true }, 'ready');
  assert.ok(checkedAgain.ok);
  assert.equal(checkedAgain.task.state, 'ready');

  const decision: Task = { ...checking, state: 'decision', branch: 'trial-0001',
    decision: { report: 'The work can stop here.', choices: [{ label: 'Stop here', effect: 'Close the report', action: 'none' }] } };
  const unlanded: Task = { ...decision, state: 'done', unlanded: 1 };
  const flagged: Task = { ...checking, state: 'stuck', needs_you_reason: secretsStop,
    secrets: { found: [{ file: 'fixture.txt', line: 1, rule: 'example-rule' }] } };
  for (const [action, task, state, note] of [
    ['retry', flagged, 'queued', 'Remove the flagged value.'],
    ['stop-here', decision, 'queued'],
    ['choose', decision, 'queued', 'Stop here'],
    ['finish-unlanded', decision, 'done'],
    ['land', unlanded, 'queued'],
  ] as const) {
    const result = transition(task, action, note);
    assert.ok(result.ok, action);
    assert.equal(result.task.state, state, action);
    assert.equal(result.task.accepted_change, undefined, action);
    assert.equal(result.task.carry_acceptance, undefined, action);
    if (state === 'queued') {
      const rechecked = transition({ ...result.task, state: 'checking' }, 'ready');
      assert.ok(rechecked.ok, action);
      assert.equal(rechecked.task.state, 'ready', action);
    }
  }
});
