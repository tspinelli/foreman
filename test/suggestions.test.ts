import assert from 'node:assert/strict';
import test from 'node:test';
import type { Proposal } from '../src/core/proposals.ts';
import { checkRequirements } from '../src/core/requirements.ts';
import { detectAgentsUsed } from '../src/core/skill-usage.ts';
import type { ForemanStore } from '../src/core/store.ts';
import { checkSuggestion, flaggedRemoval, flaggedRemovals, measureSuggestion, suggestionHistory, type TaskSummary } from '../src/core/suggestions.ts';
import type { RunReceipt, Task, TaskEvent } from '../src/core/types.ts';
import { protectRuleLines } from '../src/core/rules.ts';

const file = 'src/cache/downloads.ts';
const old = '2026-11-01T00:00:00.000Z', adoption = '2026-11-10T00:00:00.000Z', recent = '2026-11-20T00:00:00.000Z';
const defect = 'Interrupted downloads discard the saved guide.';
const row = (id: string, changes: Partial<TaskSummary> = {}): TaskSummary => ({
  id, title: id, category: 'logic', files: [file], finished: old, fix_rounds: 1, send_backs: 0, reopened: 0,
  signals: [{ kind: 'review', text: defect }], ...changes,
});
const history = [row('one'), row('two'), row('three')];
const front = (name: string, body: string) => `---\nname: ${name}\ndescription: Checks the process when downloads change.\n---\n${body}`;
const brief = `You are the Offline Download Reviewer.\n${defect}\nInspect ${file}.\n- Verify the saved guide persists until a replacement is complete.\n- Check that cancelled downloads leave the saved guide readable.`;
const base = { title: 'Protect saved guides', why: 'Repeated download failures', expected: 'Fewer completed guides disappear.', tasks: history.map(t => t.id) };
const agent = { ...base, kind: 'agent-new' as const, name: 'download-reviewer', after: front('download-reviewer', brief), defect_class: defect, look_at: [file] };
const rule = { ...base, kind: 'rule-add' as const, after: 'Always keep the saved guide available during interrupted downloads.' };
const skill = { ...base, kind: 'skill-new' as const, name: 'verify-downloads', procedure: 'Verify saved downloads',
  after: front('verify-downloads', '1. Run `npm test`.\n2. Interrupt the replacement download.\n3. Reopen the saved guide.') };
const adopted: Proposal = { id: 'suggestion', project: 'sample', kind: 'skill-new', path: '.claude/skills/verify-downloads/SKILL.md',
  title: skill.title, why: skill.why, before: null, after: skill.after, status: 'approved', task: 'apply', created: old,
  key: skill.procedure, match: [{ category: 'logic', paths: [file] }] };

test('new rules need two distinct supporting corrections and preserve existing lines', () => {
  assert.equal(checkSuggestion({ ...rule, tasks: ['one', 'one'] }, history, [], '', 'AGENTS.md'), undefined);
  assert.equal(checkSuggestion(rule, history.slice(0, 2), [], '', 'AGENTS.md'), undefined);
  assert.equal(checkSuggestion(rule, history, [], 'Existing rule', 'AGENTS.md'), undefined);
  assert.equal(checkSuggestion({ ...rule, after: 'Use concise messaging.' }, history, [], '', 'AGENTS.md'), undefined);
  const saved = checkSuggestion(rule, history, [], '', 'AGENTS.md');
  assert.deepEqual(saved?.evidence, ['one', 'two', 'three']);
  assert.equal(saved?.evidence_tasks[0].count, 1);
  assert.deepEqual(saved?.match, adopted.match);
  assert.ok(saved?.prompt_tokens.listed);
  const other = 'Always validate migration backups before replacing the database.';
  const copied = { ...rule, after: rule.after + '\n' + other };
  assert.equal(checkSuggestion(copied, history, [], '', 'AGENTS.md', rule.after), undefined);
  assert.deepEqual(checkSuggestion(copied, history, [], '', 'AGENTS.md', other), saved);
  assert.equal(saved?.after, rule.after);
  const typos = history.map(task => ({ ...task, signals: [{ kind: 'send-back' as const, text: 'Fix the comment typo.' }] }));
  assert.equal(checkSuggestion({ ...rule, after: `In ${file}, ${rule.after}` }, typos, [], '', 'AGENTS.md'), undefined);
});

test('an adopted rule is flagged only after enough matching tasks show no drop in rework', () => {
  const proposal: Proposal = { ...adopted, kind: 'rule-add', path: 'AGENTS.md', key: rule.after };
  const before = Array.from({ length: 8 }, (_, i) => row(`before-${i}`));
  const after = Array.from({ length: 20 }, (_, i) => row(`after-${i}`, { finished: recent }));
  const assess = (baseline: TaskSummary[], later: TaskSummary[], days = 20) => {
    const result = measureSuggestion(proposal, adoption, [...baseline, ...later], () => [], {}, Date.parse(adoption) + days * 86400000);
    return { waiting: result.waiting, flagged: flaggedRemovals([proposal], [result]).length };
  };
  assert.deepEqual(assess(before.slice(1), after), { waiting: true, flagged: 0 });
  assert.deepEqual(assess(before, after.slice(1)), { waiting: true, flagged: 0 });
  assert.deepEqual(assess(before, after), { waiting: false, flagged: 1 });
  assert.deepEqual(assess(before, after.slice(0, 7), 31), { waiting: true, flagged: 0 });
  assert.deepEqual(assess(before, after.slice(0, 8), 30), { waiting: false, flagged: 1 });
  assert.deepEqual(assess(before, after.map(task => ({ ...task, fix_rounds: 0, send_backs: 2 }))), { waiting: false, flagged: 0 });
  const noRework = (tasks: TaskSummary[]) => tasks.map(task => ({ ...task, fix_rounds: 0 }));
  assert.deepEqual(assess(noRework(before), noRework(after)), { waiting: false, flagged: 0 });
  assert.deepEqual(assess(noRework(before), after), { waiting: false, flagged: 1 });

  const impact = measureSuggestion(proposal, adoption, [...before, ...after], () => [], {});
  const earlier: Proposal = { ...proposal, id: 'remove', kind: 'rule-remove',
    before: rule.after + '\nAn older unrelated rule.', after: 'An older unrelated rule.' };
  for (const status of ['open', 'applying', 'rejected'] as const) {
    assert.deepEqual(flaggedRemovals([proposal, { ...earlier, status }], [impact]), []);
  }
  assert.equal(flaggedRemovals([proposal, { ...earlier, status: 'closed' }], [impact]).length, 1);
  assert.equal(flaggedRemovals([proposal, { ...earlier, status: 'rejected', path: 'other/AGENTS.md' }], [impact]).length, 1);
});

test('review proposals never remove or reword safety, secrets, signing or data rules', () => {
  const protectedLines = [
    'Keep the safety gate enabled.', 'Never read credentials.', 'Keep signing enabled.', 'Use temporary data.',
    'Do **not** read it. Do **not** delete it.', 'Only then delete the now-redundant files.',
    'Only delete files whose content was successfully read and parsed in the current pass.',
    'Never erase the local library.', 'Do not wipe cached drafts.', 'Never overwrite the saved copy.',
    'Use the original keychain entry.', 'Never replace the keystore.', 'Keep the distribution certificate.',
    'Never replace the provisioning profile.', 'Avoid corruption of the library.',
  ];
  for (const key of protectedLines) {
    const proposal: Proposal = { ...adopted, kind: 'rule-add', path: 'AGENTS.md', key };
    assert.deepEqual(flaggedRemovals([proposal], [{ id: proposal.id, state: 'adopted', no_benefit: true }]), []);
    assert.throws(() => protectRuleLines(key + '\nKeep fixtures together.', 'Keep fixtures together.'), /intact/);
    assert.throws(() => protectRuleLines(key, key.replace(/\.$/, ' when possible.')), /intact/);
  }
  assert.doesNotThrow(() => protectRuleLines(protectedLines.join('\n') + '\nKeep fixtures together.', protectedLines.join('\n')));
});

test('personas and role-only content fail even when the cited tasks are relevant', () => {
  for (const item of [agent, skill]) {
    assert.equal(checkSuggestion({ ...item, after: front(item.name, 'You are a Swift developer.') }, history, [], '', item.name), undefined);
  }
  assert.equal(checkSuggestion({ ...agent, after: front(agent.name, brief + '\nYou are an expert in Swift.') }, history, [], '', agent.name), undefined);
  assert.equal(checkSuggestion({ ...rule, after: 'You are the Offline Download Reviewer.' }, history, [], '', 'AGENTS.md'), undefined);
  assert.ok(checkSuggestion(agent, history, [], '', agent.name));
});

test('skills need three exact steps and task text about the procedure or a command', () => {
  const procedure = (text: string) => ({ kind: 'procedure' as const, text });
  const matching = history.map(task => ({ ...task, signals: ['Verify saved downloads.', 'Plan to verify saved downloads.', 'Verified saved downloads.'].map(procedure) }));
  assert.equal(checkSuggestion({ ...skill, after: front(skill.name, 'Run npm test and check the saved guide.') }, matching, [], '', skill.name), undefined);
  const unrelated = history.map(task => ({ ...task, signals: [], files: ['src/scroll.ts'] }));
  assert.equal(checkSuggestion(skill, unrelated, [], '', skill.name), undefined);
  const singleWord = unrelated.map(task => ({ ...task, signals: [{ kind: 'procedure' as const, text: 'Test how downloads affect scrolling.' }] }));
  assert.equal(checkSuggestion(skill, singleWord, [], '', skill.name), undefined);
  assert.equal(checkSuggestion({ ...skill, after: front(skill.name, '1. Start.\n2. Read.\n3. Finish.') }, matching, [], '', skill.name), undefined);
  const prose = { ...skill, after: front(skill.name, '1. Read the saved downloads.\n2. Please make sure the guide opens, e.g. while offline.\n3. Finish.') };
  assert.equal(checkSuggestion(prose, history, [], '', skill.name), undefined);
  assert.deepEqual(checkSuggestion(skill, matching, [], '', skill.name)?.evidence_tasks.map(t => t.count), [1, 1, 1]);
  const generic = unrelated.map(task => ({ ...task, signals: [procedure('Run npm test.'), procedure('Ran npm test.')] }));
  assert.equal(checkSuggestion(skill, generic, [], '', skill.name), undefined);
  const script = { ...skill, after: front(skill.name, '1. Run npm run seed:demo.\n2. Run npm test.\n3. Close the guide.') };
  assert.equal(checkSuggestion(script, generic, [], '', skill.name), undefined);
  const seedOnly = unrelated.map(task => ({ ...task, signals: [procedure('Ran npm run seed:demo.')] }));
  assert.equal(checkSuggestion({ ...script, procedure: 'Seed demo database' }, seedOnly, [], '', skill.name), undefined);
  const scriptRuns = generic.map(task => ({ ...task, signals: [...task.signals, procedure('Ran npm run seed:demo.')] }));
  assert.equal(checkSuggestion(script, scriptRuns, [], '', skill.name)?.evidence.length, 3);
});

test('a command with a file argument counts as one skill reference', () => {
  for (const command of ['node --test test/file-size.test.ts', 'node --check answer.js']) {
    const proposal = { ...skill, after: front(skill.name, `1. Run \`${command}\`.\n2. Run npm test.\n3. Close the guide.`) };
    const singleCheck = ['one', 'two'].map(id => row(id, { files: [], signals: [{ kind: 'procedure', text: `Ran ${command}.` }] }));
    assert.equal(checkSuggestion(proposal, singleCheck, [], '', skill.name), undefined);
  }
});

test('reviewers need three tasks about their defect or review location and a concrete brief', () => {
  const unrelated = history.map(task => ({ ...task, files: ['src/scroll.ts'], signals: [{ kind: 'review' as const, text: 'Scrolling skips range labels.' }] }));
  assert.equal(checkSuggestion(agent, unrelated, [], '', agent.name), undefined);
  const touched = unrelated.map(task => ({ ...task, files: [file] }));
  assert.equal(checkSuggestion(agent, touched, [], '', agent.name), undefined);
  assert.equal(checkSuggestion({ ...agent, look_at: ['src'] }, touched, [], '', agent.name), undefined);
  const located = touched.map(task => ({ ...task, signals: [{ kind: 'review' as const, text: `${file}: Replacement loses data.` }] }));
  assert.ok(checkSuggestion(agent, located, [], '', agent.name));
  const genericLocation = { ...agent, look_at: ['test'], after: front(agent.name, brief + '\nInspect the test.') };
  const unrelatedTests = unrelated.map(task => ({ ...task, signals: [{ kind: 'review' as const, text: 'The scrolling test skips range labels.' }] }));
  assert.equal(checkSuggestion(genericLocation, unrelatedTests, [], '', agent.name), undefined);
  assert.equal(checkSuggestion(agent, history.slice(0, 2), [], '', agent.name), undefined);
  assert.equal(checkSuggestion({ ...agent, after: front(agent.name, `${defect}\nLook at ${file}.`) }, history, [], '', agent.name), undefined);
  assert.deepEqual(checkSuggestion(agent, history, [], '', agent.name)?.evidence_tasks.map(t => t.signals), [['review'], ['review'], ['review']]);
});

test('renaming or rewording a rejection requires a newer task that actually supports it', () => {
  const rejected: Proposal = { ...adopted, kind: 'agent-new', status: 'rejected', decided: adoption, path: '.claude/agents/old-reviewer.md', key: 'Saved guides disappear after interrupted downloads.' };
  const wrong = row('three', { finished: recent, files: [], signals: [{ kind: 'review', text: 'The map legend clips.' }] });
  assert.equal(checkSuggestion(agent, history, [rejected], '', agent.name), undefined);
  assert.equal(checkSuggestion(agent, [...history.slice(0, 2), wrong], [rejected], '', agent.name), undefined);
  const updated = [...history.slice(0, 2), row('three', { finished: recent })];
  assert.ok(checkSuggestion(agent, updated, [rejected], '', agent.name));
  assert.equal(checkSuggestion(agent, history, [{ ...rejected, key: undefined, decided: undefined, path: `.claude/agents/${agent.name}.md` }], '', agent.name), undefined);
  const dismissedRule: Proposal = { ...rejected, kind: 'rule-add', path: 'AGENTS.md', key: 'Write migration backups to the archive directory.' };
  assert.ok(checkSuggestion(rule, history, [dismissedRule], '', 'AGENTS.md'));
  assert.equal(checkSuggestion(rule, history, [{ ...dismissedRule, key: 'Keep saved downloads readable during interrupted updates.' }], '', 'AGENTS.md'), undefined);
});

test('impact starts at the apply task finish and flags eight unhelpful or ten unused matching tasks', () => {
  const work = [row('one'), row('apply', { finished: '2026-11-12T00:00:00.000Z', fix_rounds: 20 }),
    row('other-category', { finished: recent, category: 'ui' }), row('other-path', { finished: recent, files: ['src/other.ts'] })];
  const later = Array.from({ length: 10 }, (_, i) => row(`later-${i}`, { finished: recent }));
  const run: RunReceipt = { run: 1, agent: 'claude', model: '', step: 'code', started: recent, ended: recent,
    exit: 0, tokens: { input: 0, cached: 0, output: 0 }, commits: [], session_id: '', skills_used: [] };
  const assess = (n: number, runs = (_: string) => [run]) => measureSuggestion(adopted, adoption, [...work, ...later.slice(0, n)], runs, {});
  assert.deepEqual(measureSuggestion(adopted, undefined, work, () => [], {}), { id: adopted.id, state: 'unknown' });
  assert.equal(measureSuggestion({ ...adopted, status: 'applying' }, adoption, work, () => [], {}).state, 'applying');
  assert.deepEqual(assess(8).after, { tasks: 8, fix_rounds: 1, send_backs: 0, reopened: 0 });
  assert.equal(assess(8).before?.tasks, 1);
  assert.equal(assess(7).no_benefit, false);
  assert.equal(assess(8).no_benefit, true);
  const cleanBaseline = [row('clean', { fix_rounds: 0 }), ...later];
  assert.equal(measureSuggestion(adopted, adoption, cleanBaseline, () => [], {}).no_benefit, true);
  assert.equal(measureSuggestion(adopted, adoption, cleanBaseline.map(task => ({ ...task, fix_rounds: 0 })), () => [], {}).no_benefit, false);
  assert.equal(assess(9).unused, false);
  assert.equal(assess(10).unused, true);
  assert.equal(assess(10, id => [{ ...run, skills_used: id === 'later-9' ? [skill.name] : [] }]).used, 1);
  assert.equal(assess(10, id => [{ ...run, skills_used: id === 'later-9' ? [skill.name] : [] }]).unused, false);
  const reviewer: Proposal = { ...adopted, kind: 'agent-new', path: `.claude/agents/${agent.name}.md` };
  const claudeTranscript = [
    { type: 'assistant', message: { content: [
      { type: 'tool_use', name: 'Read', id: 'read', input: { file_path: '/tmp/project/' + reviewer.path } },
      { type: 'tool_use', name: 'Read', id: 'failed', input: { file_path: '.claude/agents/missing.md' } },
    ] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'failed', is_error: true }] } },
  ].map(event => JSON.stringify(event)).join('\n');
  const codexTranscript = [
    { type: 'item.completed', item: { type: 'command_execution', command: `/bin/zsh -lc 'sed -n "1,80p" ${reviewer.path}'`, exit_code: 0 } },
    { type: 'item.completed', item: { type: 'command_execution', command: 'echo .claude/agents/echoed.md', exit_code: 0 } },
    { type: 'item.completed', item: { type: 'command_execution', command: 'cat .claude/agents/missing.md', exit_code: 1 } },
  ].map(event => JSON.stringify(event)).join('\n');
  assert.deepEqual(detectAgentsUsed(claudeTranscript), [agent.name]);
  assert.deepEqual(detectAgentsUsed(codexTranscript), [agent.name]);
  const cache = Object.fromEntries(later.map((t, i) => [
    `${t.id}:1:${recent}`, i === 0 ? detectAgentsUsed(claudeTranscript) : i === 9 ? detectAgentsUsed(codexTranscript) : [],
  ]));
  const reviewerImpact = measureSuggestion(reviewer, adoption, later, id => id === 'later-9' ? [{ ...run, agent: 'codex' }] : [run], cache);
  assert.equal(reviewerImpact.used, 2);
  assert.equal(reviewerImpact.unused, false);
  const flagged = flaggedRemovals([adopted], [assess(10)]);
  assert.equal(flaggedRemoval({ ...skill, kind: 'skill-remove', after: null }, '', flagged)?.name, skill.name);
  assert.equal(flaggedRemoval({ ...skill, kind: 'skill-remove', name: 'other', after: null }, '', flagged), undefined);
});

test('project history uses finish events and associates Fix again notes with the original task', async () => {
  const task = (id: string, input: Partial<Task> = {}) => ({ id, title: 'Guide download', state: 'done', category: 'logic', created: old, updated: recent,
    files: [file], request: '', plan: '', result: '', ...input } as Task);
  const source = [task('one'), task('apply', { proposal_ids: [adopted.id] }), task('research', { kind: 'research' }),
    task('reopened', { title: 'Fix again: Guide download', created: recent, request: `${defect}\n\nThis came back after one ("Guide download") was done.`, state: 'inbox' })];
  const event = (t: string, type: string, data: TaskEvent['data'] = {}): TaskEvent => ({ t, type, text: type, data });
  const store = { listTasks: async () => source, readUsage: async () => [], readReviews: async () => [],
    readEvents: async (id: string) => id === 'apply' ? [event(adoption, 'done')] : [event(old, 'queued', { from: 'ready', to: 'queued', note: defect }), event(old, 'done')],
  } as unknown as ForemanStore;
  const result = await suggestionHistory(store, 'sample', [], [adopted], Date.parse(recent));
  assert.deepEqual(result.summary.map(task => task.id), ['one']);
  assert.equal(result.finishes.get('apply'), adoption);
  assert.deepEqual(result.summary[0].signals, [{ kind: 'send-back', text: defect }, { kind: 'Fix again', text: defect }]);
});

test('project history prefers uncorrected review findings to standard checklist lines', async () => {
  const { blocking } = checkRequirements([{ note: 0, text: 'The approved plan covers the change (including retries)' }],
    [{ id: 1, kind: 'behaviour', verdict: 'not met', evidence: 'The change is missing.' }]);
  assert.equal(blocking.length, 2);
  const findings = [...blocking, defect].map(text => ({ text }));
  const detail = findings.map(f => f.text).join('; ');
  const review = { gate: 'review', result: 'failed', findings, classified: { blocking: [...findings.slice(0, -1), { text: defect, file }] } };
  const reviewWithCorrection = { ...review, findings: [...findings.slice(0, -1), { text: defect, correction: { kind: 'wrong' } }] };
  const failedReview = { key: 'review', status: 'failed', rounds: 1, detail };
  const source = ['mixed', 'checklist-only', 'legacy'].map(id => ({ id, title: id, state: 'done', category: 'logic',
    request: '', plan: '', result: '', gates: [failedReview] }));
  const store = { listTasks: async () => source, readUsage: async () => [],
    readReviews: async (id: string) => id === 'legacy' ? [] : id === 'mixed' ? [review, review] : [reviewWithCorrection],
    readEvents: async (id: string): Promise<TaskEvent[]> => [
      { t: old, type: 'done', text: 'Done', data: {} },
      ...(id === 'legacy' ? [{ t: old, type: 'gate-finished', text: detail, data: { gate: 'review', status: 'failed', findings } }] : []),
      ...(id === 'checklist-only' ? [{ t: old, type: 'check-failed', text: detail, data: { gate: 'review' } }] : []),
    ],
  } as unknown as ForemanStore;

  const { summary } = await suggestionHistory(store, 'sample', [], [], Date.parse(recent));
  const signals = Object.fromEntries(summary.map(task => [task.id, task.signals]));
  assert.deepEqual(signals, {
    mixed: [{ kind: 'review', text: `${file}: ${defect}`, count: 2 }],
    'checklist-only': blocking.map(text => ({ kind: 'review', text })),
    legacy: [{ kind: 'review', text: defect }],
  });
});
