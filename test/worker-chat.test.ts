import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile, readFile, readdir, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { transition } from '../src/core/transitions.ts';
import { PLAN_VERSION } from '../src/worker/managed-paths.ts';
import { fixture, until } from './worker-fixture.ts';

test('chat steers a running task and the task still passes its gates', async t => {
  const f = await fixture(t, 'hang chat-steer', true); await f.start();
  await until(async () => (await f.store.readRunFiles(f.task.id, 1)).transcript.includes('hanging-session'));
  await f.store.sendChat('task', f.task.id, 'Please continue with 42. verify-continuation-image', [{ name: 'screen.png', base64: Buffer.from('chat image').toString('base64') }]);
  const ready = await f.state('ready');
  const messages = await f.store.readChat('task', ready.id);
  assert.ok(messages.some(m => m.role === 'agent' && /42/.test(m.text)));
  assert.equal(messages[0].state, 'answered');
  const runs = await f.store.readRuns(ready.id);
  assert.equal(runs.at(-1)!.step, 'chat'); assert.notEqual(runs.at(-1)!.session_id, 'hanging-session');
  assert.match((await f.store.readRunFiles(ready.id, runs.at(-1)!.run)).prompt, /The owner says: Please continue with 42/);
  assert.ok(ready.gates!.some((g: import('../src/core/types.ts').Gate) => g.status === 'passed'));
  assert.equal((await readdir(ready.worktree!)).some(name => name.startsWith('.foreman-chat')), false);
  assert.equal(execFileSync('git', ['-C', ready.worktree!, 'ls-files'], { encoding: 'utf8' }).includes('.foreman-chat'), false);
});

test('steering during checking continues coding and restarts gates without fix rounds', async t => {
  const f = await fixture(t, 'steer-checking review-needed', true);
  await f.store.updateTask(f.task.id, task => ({ ...task, requested_gates: ['review', 'security'] }));
  await f.start();
  const checking = await f.state('checking');
  await until(async () => (await readdir(checking.worktree!)).includes('.fake-review-started'));
  const text = 'Also export a constant TOKEN_SEPARATOR.';
  const { message } = await f.store.sendChat('task', f.task.id, text);
  assert.equal((await f.store.getTask(f.task.id)).owner_notes, text);
  const ready = await f.state('ready');
  assert.match(await readFile(join(ready.worktree!, 'answer.js'), 'utf8'), /export const TOKEN_SEPARATOR/);
  const runs = await f.store.readRuns(ready.id);
  assert.deepEqual(runs.map(r => [r.step, r.chat_step]), [['code', undefined], ['review', undefined], ['chat', 'code'], ['review', undefined], ['security', undefined]]);
  assert.equal(runs[2].agent, runs[0].agent);
  assert.notEqual(runs[2].session_id, runs[0].session_id);
  for (const run of runs.slice(2)) {
    const { prompt } = await f.store.readRunFiles(ready.id, run.run);
    assert.ok(prompt.includes(run.step === 'chat' ? `Owner notes:\n${text}` : `Owner's later instructions (given after the plan; where they differ from the request or the plan, these win. Judge the diff against them and never flag a change the owner asked for here):\n${text}`));
    if (run.step === 'chat') assert.ok(prompt.includes(`The owner says: ${text}`));
    else assert.doesNotMatch(prompt, /The owner says:/);
  }
  assert.ok(ready.gates!.every((g: import('../src/core/types.ts').Gate) => g.rounds === 0 && ['passed', 'skipped'].includes(g.status)));
  const messages = await f.store.readChat('task', ready.id);
  assert.equal(messages.find(m => m.reply_to === message.id)?.text, 'I will continue with 42.');
  const events = await f.store.readEvents(ready.id);
  const started = events.filter(e => e.type === 'gate-started').map(e => e.data.gate);
  assert.deepEqual([started.slice(0, 3).sort(), started.slice(3, 6).sort(), started.slice(6)], [['check-0', 'review', 'tests'], ['check-0', 'review', 'tests'], ['security']]);
  for (const expected of [`You: ${text}`, 'Passed your message to the agent.', 'Checking again after your message.']) assert.ok(events.some(e => e.text === expected));
  assert.equal(execFileSync('git', ['-C', ready.worktree!, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), '');
});

test('decision chat stores a read-only reply without changing state or files', async t => {
  const f = await fixture(t); await f.start(); const ready = await f.state('ready');
  const before = await readFile(await f.store.taskFile(ready.id), 'utf8');
  const shared = '.fake-check-input';
  await f.store.writeProject({ ...await f.store.getProject('trial'), share: [shared], share_agents: { [shared]: false } });
  await writeFile(join(f.repo, shared), 'scratch input');
  await writeFile(join(ready.worktree!, shared), 'in use by Try it');
  await mkdir(join(ready.worktree!, '.foreman-chat')); // Left behind by an interrupted turn.
  await f.store.sendChat('task', ready.id, 'Why did you use 42?');
  await until(async () => (await f.store.readChat('task', ready.id)).some(m => m.role === 'agent'));
  assert.equal(await readFile(await f.store.taskFile(ready.id), 'utf8'), before);
  assert.equal(await readFile(join(ready.worktree!, shared), 'utf8'), 'in use by Try it');
  assert.equal(await readFile(join(ready.worktree!, 'answer.js'), 'utf8'), 'export const answer = 42;\n');
  const run = (await f.store.readRuns(ready.id)).at(-1)!;
  assert.equal(run.step, 'chat');
  const { prompt } = await f.store.readRunFiles(ready.id, run.run);
  for (const label of ['Accept and land (owner only)', 'Ask for changes', 'Cancel and clean up']) assert.ok(prompt.includes(`\n- ${label}\n`));
  assert.doesNotMatch(prompt, /^- Try again/m);
  assert.ok(prompt.includes(await f.store.taskFile(ready.id)));
  assert.ok(prompt.includes(join(ready.worktree!, '.foreman-chat', 'changes.diff')));
  assert.ok(!(await readdir(ready.worktree!)).includes('.foreman-chat'));
  const sent = await f.store.sendChat('task', ready.id, 'Please change the answer.');
  assert.equal(sent.suggest_action, 'request-changes');
  await until(async () => (await f.store.readChat('task', ready.id)).some(m => /Ask for changes/.test(m.text)));
  assert.equal((await f.store.getTask(ready.id)).state, 'ready');
});

test('project chat offers a task for missing ignore rules and converts only the conversation', async t => {
  const f = await fixture(t);
  const git = (...args: string[]) => execFileSync('git', ['-C', f.repo, ...args]);
  git('rm', '.gitignore');
  await writeFile(join(f.repo, 'package-lock.json'), '{"lockfileVersion":3}');
  git('add', 'package-lock.json');
  git('commit', '-qm', 'Track a lockfile without ignore rules');
  await f.store.writeProject({ ...await f.store.getProject('trial'),
    prepare: { generated: ['.next'], install_command: 'mkdir -p node_modules .next' },
  });
  await f.start();
  const { message } = await f.store.sendChat('project', 'trial', 'Please update answer.js.');
  const failed = await until(async () => (await f.store.readChat('project', 'trial')).find(m => m.reply_to === message.id));
  const { projectChatTask } = await import('../src/worker/index.ts');
  const task = await projectChatTask(f.store, 'trial');
  assert.equal(task.title, message.text);
  assert.equal(task.request, `you: ${message.text}`);
  assert.equal(failed.state, 'failed');
  assert.match(failed.text, /This project has no \.gitignore, so Git could include node_modules\/ and \.next\/ in a commit/);
  assert.deepEqual(failed.suggestions, [{
    type: 'task', title: 'Add a .gitignore with node_modules/ and .next/',
    request: 'Add /node_modules/ and /.next/ to the repository root .gitignore, creating the file if needed. Preserve existing rules and verify Git ignores each folder.',
  }]);
  const { suggestedTasks } = await import('../src/server/suggested-tasks.ts');
  const selection = await suggestedTasks(f.store, 'project', 'trial', 'chat', failed.id, { indexes: [0] });
  assert.ok('tasks' in selection);
  const repair = selection.tasks[0];
  assert.deepEqual(repair.repair_ignored_output, ['node_modules/', '.next/']);
  await f.store.updateTask(repair.id, current => ({ ...current, state: 'queued', backlog: false,
    plan_version: PLAN_VERSION, size: 'small', plan: 'Add the two required ignore rules.' }));
  const prepared = await until(async () => {
    const current = await f.store.getTask(repair.id);
    assert.notEqual(current.state, 'stuck', JSON.stringify(current));
    return current.worktree && (await readdir(current.worktree).catch((): string[] => [])).includes('.next') && current;
  });
  assert.equal(await readFile(join(prepared.worktree!, '.gitignore'), 'utf8'), '/node_modules/\n/.next/\n');
  await assert.rejects(readFile(join(f.repo, '.gitignore')), { code: 'ENOENT' });
});

test('project chat edits its copy and hands it to a task through every gate', async t => {
  const f = await fixture(t, 'unused'); await f.store.transition(f.task.id, 'cancel');
  await f.store.writeProject({ ...await f.store.getProject('trial'), agent: 'claude' });
  await f.start(); await f.store.sendChat('project', 'trial', 'Fix answer.js to return 42.');
  await until(async () => (await f.store.readChat('project', 'trial')).some(m => m.role === 'agent'));
  const firstSession = (await f.store.readChatSession('trial'))!.session_id;
  await f.store.sendChat('project', 'trial', 'Explain the change.');
  const replies = await until(async () => {
    const replies = (await f.store.readChat('project', 'trial')).filter(m => m.role === 'agent');
    return replies.length === 2 && replies;
  });
  assert.equal(replies[1].text, 'I changed answer.js to return 42.');
  assert.notEqual((await f.store.readChatSession('trial'))!.session_id, firstSession);
  const { projectChatInfo, projectChatTask, endProjectChat } = await import('../src/worker/index.ts');
  assert.equal((await projectChatInfo(f.store, 'trial')).changes, true);
  const task = await projectChatTask(f.store, 'trial');
  assert.equal(task.state, 'checking'); assert.equal(task.agent, 'codex');
  assert.equal(task.plan_version, PLAN_VERSION);
  const ready = await until(async () => { const latest = await f.store.getTask(task.id); if (latest.state === 'stuck') throw new Error(JSON.stringify(latest)); return latest.state === 'ready' && latest; });
  assert.deepEqual(ready.check_steps, ['Open the answer screen. Expect 42.']);
  assert.deepEqual(ready.watch_for, ['Other answers still open.']);
  assert.ok(ready.gates.some((g: import('../src/core/types.ts').Gate) => g.key === 'review' && g.status === 'passed'));
  assert.ok((await f.store.readRuns(task.id)).filter(r => r.step === 'review').every(r => r.agent !== task.agent));
  assert.ok(ready.gates.some((g: import('../src/core/types.ts').Gate) => g.key === 'check-0' && g.status === 'passed'));
  assert.equal((await readFile(join(f.repo, 'answer.js'), 'utf8')).trim(), 'export const answer = 0;');
  assert.deepEqual(await f.store.readChat('project', 'trial'), []);
  assert.ok((await f.store.readUsage()).some(u => u.task === 'chat:trial' && u.step === 'chat'));
  const waiting: string[] = [];
  f.store.changes.on('change', change => { if (change.chat?.message.state === 'waiting') waiting.push(change.chat.message.waiting_reason); });
  // Ask for an edit so this turn creates a copy that ending the chat can remove.
  await f.store.sendChat('project', 'trial', 'Fix answer.js to return 42.\npause-chat');
  await until(async () => (await f.store.readChat('project', 'trial')).some(m => m.role === 'agent'));
  assert.ok(waiting.some(reason => /Continuing the conversation with Claude/.test(reason)));
  const chatTree = (await f.store.readChatSession('trial'))!.worktree;
  await endProjectChat(f.store, 'trial');
  await assert.rejects(readdir(chatTree), /ENOENT/);
  assert.deepEqual(await f.store.readChat('project', 'trial'), []);
});

test('chat image copies are readable during a turn, removed afterwards and suggestions are parsed', async t => {
  const f = await fixture(t);
  await f.start();
  await f.store.sendChat('project', 'trial', 'verify-chat-image', [{ name: 'screen.png', base64: Buffer.from('chat image').toString('base64') }]);
  const reply = await until(async () => (await f.store.readChat('project', 'trial')).find(m => m.role === 'agent'));
  assert.equal(reply.text, 'I can see the image.');
  assert.deepEqual(reply.suggestions, [{ type: 'research', title: 'Study image', request: 'Investigate this image.' }]);
  const session = (await f.store.readChatSession('trial'))!;
  assert.equal((await readdir(session.worktree)).includes('.foreman-chat'), false);
  await f.store.updateTask(f.task.id, task => ({ ...task, state: 'plan-ready' }));
  await f.store.sendChat('task', f.task.id, 'verify-chat-image', [{ name: 'screen.png', base64: Buffer.from('chat image').toString('base64') }]);
  const taskReply = await until(async () => (await f.store.readChat('task', f.task.id)).find(m => m.role === 'agent'));
  assert.equal(taskReply.text, 'I can see the image.');
  assert.equal(taskReply.suggestions[0].type, 'research');
  assert.equal(f.git('worktree', 'list', '--porcelain').includes('foreman-chat-read-'), false);
});
