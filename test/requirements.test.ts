import { reviewRequirements } from '../src/worker/reviews.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { classify, normalizeReview } from '../src/core/review-rounds.ts';
import type { Task } from '../src/core/types.ts';
import { checkRequirements, checklist, refineRequirements, updateRequirements } from '../src/core/requirements.ts';

test('foreman-0621 lists only the six whole Done when bullets', async () => {
  const request = await readFile(new URL('fixtures/foreman-0621.txt', import.meta.url), 'utf8');
  const criteria = [
    'Run changed tests on the base. Exclude source changes.',
    'At least one test fails on the base; otherwise send the fix back.',
    'Attach the real evidence and report the outcome.',
    'Reuse the base worktree and cache.',
    'Explain skipped checks.',
    'Show proof on the task.',
  ];
  const task = { request, plan: '## Done when\n- ' + criteria.join('\n- '), owner_notes: '' } as Task;
  updateRequirements(task);
  assert.deepEqual(task.requirements!.map(item => item.text), criteria);
});

test('quick changes keep five coder items, restore missing points and fall back to whole paragraphs', () => {
  const points = ['Show arrows.', 'Save locally; remember the colour.', 'Align boxes.', 'Hide labels.', 'Add tests.'];
  const request = 'Old layout. It jumped.\n\n' + points.map((text, i) => (i < 3 ? (i + 1) + '. ' : '- ') + text).join('\n');
  const task = { request, plan: 'Quick change: no separate plan.', owner_notes: '' } as Task;
  updateRequirements(task);
  assert.match(checklist(task, false), /"requirements"/);
  const supplied = points.map(text => 'In edit mode, ' + text);
  supplied[1] = 'Save locally and remember the colour.';
  const list = (result?: string[]) => refineRequirements({ ...task }, [], result).requirements!.map(item => item.text);
  assert.deepEqual(list(supplied), supplied);
  const separate = [supplied[0], 'Save locally.', 'Remember the colour.', ...supplied.slice(2)];
  assert.deepEqual(list(separate), separate);
  assert.deepEqual(list(supplied.slice(0, 4)), [...supplied.slice(0, 4), points[4]]);
  assert.deepEqual(list(), ['Old layout. It jumped.', ...points]);
});

test('notes keep whole lines and join lowercase continuations within a long paragraph', () => {
  const task = { plan: '## Done when\nShow proof', owner_notes:
    'Save it. Keep it.\n- Show evidence; include logs, and screenshots.\nthe arrows look too loud\nthe page jumped.\n\n' +
    'Describe the evidence. and the outcome. Show a reason for skipping. or when the tests cannot compile against the base.' } as Task;
  updateRequirements(task);
  assert.deepEqual(task.requirements!.map(item => item.text), ['Show proof', 'Save it. Keep it.',
    'Show evidence; include logs, and screenshots.', 'the arrows look too loud', 'the page jumped.',
    'Describe the evidence. and the outcome.',
    'Show a reason for skipping. or when the tests cannot compile against the base.']);
});

test('later owner instructions can replace a contradiction without removing or renumbering requirements', () => {
  const task = { plan: '## Done when\n1. Show arrows\n2. Save the setting', owner_notes: '' } as Task;
  updateRequirements(task);
  const next = { ...structuredClone(task), owner_notes: 'Hide arrows and align boxes' };
  updateRequirements(next, task);
  refineRequirements(next, [
    { id: 1, replaces: 2, reason: 'Not a later note' },
    { id: 3, parts: ['Hide', 'arrows and align boxes'] },
    { id: 3, replaces: 1, reason: 'Hide instead of show' },
  ]);
  assert.match(checklist(next, false), /1\. Show arrows \[replaced by #3\]\n2\. Save the setting\n3\. Hide arrows and align boxes/);
  const answers = [
    { id: 2, verdict: 'met', kind: 'behaviour', evidence: 'settings.ts:12', test: 'none' },
    { id: 3, verdict: 'cannot tell', kind: 'visual', evidence: 'No picture of the boxes' },
  ];
  const checks = checkRequirements(next.requirements!, answers);
  assert.deepEqual(checks.visual, [next.owner_notes]);
  assert.equal(checks.blocking.length, 1);
  assert.match(checks.blocking[0], /#2 .*covering test/);
  answers[0].test = 'restores saved settings';
  assert.deepEqual(checkRequirements(next.requirements!, answers).blocking, []);
  answers[1].evidence = ' ';
  assert.deepEqual(checkRequirements(next.requirements!, answers).missing.map(item => item.id), [3]);
});

test('missing coverage does not block a project without a test command', () => {
  const items = [{ text: 'Save locally', note: 0 }];
  const answers = [{ id: 1, kind: 'behaviour', verdict: 'met', evidence: 'save.js:1' }];
  assert.deepEqual(checkRequirements(items, answers, { project: { checks: ['npm run lint'] } }).blocking, []);
  assert.match(checkRequirements(items, answers, { project: { checks: ['node --test'] } }).blocking[0], /covering test/);
});

test('ibird-0088 owner limits excuse missing coverage but never an unmet requirement', () => {
  const project = { checks: [], gates: { tests: 'npm test' } };
  const items = [{ text: 'Save locally', note: 0 }, { text: 'Sync later', note: 0 }];
  const answers = [
    { id: 1, kind: 'behaviour', verdict: 'not met', evidence: 'save.js:1', test: 'owner ruled out' },
    { id: 2, kind: 'behaviour', verdict: 'met', evidence: 'sync.js:1' },
  ];
  assert.match(checklist({ requirements: items } as Task, true), /"test":"owner ruled out"/);
  assert.deepEqual(checkRequirements(items, answers, { project }).blocking, [
    'Requirement #1 (Save locally) is not met.',
    'Requirement #2 (Sync later) needs a covering test. Add one and name it.',
  ]);
});

test('a revised plan retires old criteria and preserves owner answers without importing review or attachment instructions', () => {
  const task = { plan: '## Done when\nShow arrows\nSave locally', owner_notes: [
    'Question: Which colour?\nAnswer: Blue. Keep it dark.',
    'Line comments:\n- view.js:1: Hide arrows. align boxes.\nSee the attached images: a.png, b.png',
    'That worked when `.main-content` was the scrolling element.',
    'Foreman owns builds. Do not build or launch the app. Finish with Needs a device check and exact owner steps.',
    'For the adversarial review only: Fix only the P1s',
  ].join('\n\n') } as Task;
  updateRequirements(task);
  assert.deepEqual(task.requirements!.map(i => i.text), ['Show arrows', 'Save locally',
    'Question: Which colour? Answer: Blue. Keep it dark.', 'view.js:1: Hide arrows. align boxes.']);
  refineRequirements(task, [{ id: 4, replaces: 1, reason: 'Hide arrows' }]);
  const plan = '## Done when\nShow arrows\nSave online';
  const plan_problem = { reason: 'Local storage unavailable', corrected_plan: plan };
  const next = { ...structuredClone(task), plan, plan_problem, auto_plan: true };
  updateRequirements(next, task);
  assert.deepEqual(next.requirements!.map(i => i.replacedBy), [4, 'plan', undefined, undefined, undefined]);
  assert.equal(next.requirements!.at(-1)!.text, 'Save online');
  assert.equal(checkRequirements(next.requirements!, []).missing.length, 3);
  const prior = { plan: task.plan, size: 'small' as const, files: ['local.js', 'view.js'] };
  const refreshed = { ...structuredClone(task), plan, replan: { ...prior, refresh: true, same_scope: true }, files: ['view.js'] };
  updateRequirements(refreshed, task);
  assert.deepEqual(refreshed.requirements, next.requirements);

  // Request changes records the prior plan. Change the plan goes straight to planning.
  for (const replan of [prior, undefined]) {
    const revised = { ...structuredClone(task), replan, plan_problem, plan: '## Done when\nAlign boxes in replace mode' };
    updateRequirements(revised, task);
    assert.match(checklist(revised, false), /2\. Save locally\n/);
    assert.equal(revised.requirements!.at(-1)!.text, 'Align boxes in replace mode');
    assert.equal(checkRequirements(revised.requirements!, []).missing[0].id, 2);
  }
});

test('retry findings stay out of owner instructions and the reviewer can explain db-0076 background', () => {
  const background = ['The file shrank from 52 KB to 36 KB because…', 'Cause to confirm: client/src/App.css pads…',
    "With this task's layout the toolbar is fixed… so the padding now sits outside the scroller…"];
  const task = { plan: '## Done when\nFixed flush bar with no gaps', owner_notes: [
    'Fix these:\n[P2] Requirement #3 (Align boxes) is not met.\nKeep whole pixels.\n[P1] view.js:1 — Broken layout.',
    'Leave these for a follow-up:\n[P3] view.js:2 — Quieter arrows.\nNo blank band above My Bar.',
    background.join('\n'),
  ].join('\n\n') } as Task;
  updateRequirements(task);
  const items = task.requirements!;
  assert.deepEqual(items.map(i => i.text), ['Fixed flush bar with no gaps', 'Keep whole pixels.', 'No blank band above My Bar.', ...background]);
  assert.match(checklist(task, true), /verdict "context"/);
  const answers = items.map((_, i) => i < 3 ? { id: i + 1, kind: 'visual', verdict: 'met', evidence: 'bar.png' }
    : { id: i + 1, kind: 'other', verdict: 'context', evidence: 'Explains the previous layout.' });
  assert.deepEqual(checkRequirements(items, answers), { blocking: [], visual: [], missing: [], covering: [] });
  assert.equal(items[3].review?.verdict, 'context');
  answers[0] = { ...answers[3], id: 1 };
  answers[4].evidence = '';
  assert.deepEqual(checkRequirements(items, answers).missing.map(item => item.id), [1, 5]);
});

test('no paragraph of a multi-line finding in the retry draft becomes a requirement', async () => {
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function act(');
  const text = 'Findings leak.\n1. Join the lines.\n2. Add a test.\n\nThis closing paragraph explains why.\n\nLeave these for a follow-up:\nQuieter arrows.';
  const finding = { id: 'f', line: '[P2] view.js:1 — ' + text };
  const task = { id: 't', gates: [{ key: 'review', status: 'failed' }] };
  const store = { drafts: new Map(), errors: new Map(), pending: new Set() };
  const act = runInNewContext(source.slice(start, source.indexOf('\n}\n', start) + 2) + '\nact', {
    store, knownTasks: new Map([['t', task]]), actionsFor: () => [{ key: 'retry-note', note: 'What to change' }], reviewOmissions: new Map(),
    current: { data: { task, review_rounds: { review: [{ findings: [finding], notes: [finding] }] } }, paint() {} },
    document: { getElementById: () => null },
  });
  await act('t', 'retry-note');
  const next = { plan: '## Done when\nFixed flush bar', owner_notes: store.drafts.get('t').text } as Task;
  updateRequirements(next);
  assert.deepEqual(next.requirements!.map(i => i.text), ['Fixed flush bar']);
});

test('a requirement stays waived or outside P1 scope when the reviewer changes evidence', () => {
  const findings = (evidence: string) => normalizeReview({ notes: [], ...checkRequirements([{ text: 'Align boxes', note: 1 }],
    [{ id: 1, kind: 'visual', verdict: 'not met', evidence }]) }).blocking;
  const first = findings('before.png'), next = findings('after.png');
  assert.equal(next[0].id, first[0].id);
  assert.equal(classify(next, first, new Map(), true, [first[0].id]).notes.length, 1);
  assert.equal(classify(next, first, new Map(), true, [], 'P1').notes.length, 1);
});

test('quick checklist items stay on one line and within the count and length limits', () => {
  const task = { request: 'Show dates', plan: 'Quick change:' } as Task;
  const supplied = Array.from({ length: 31 }, (_, i) => 'Show\n  ' + i + '\t' + 'x'.repeat(310));
  const items = refineRequirements(task, [], supplied).requirements!;
  assert.equal(items.length, 30);
  assert.equal(items[0].text, 'Show 0 ' + 'x'.repeat(293));
});

test('a quick checklist item about the date does not cover the cost', () => {
  const date = 'Show the date on the task page', cost = 'Show the cost on the task page';
  const task = { request: '1. ' + date + '\n2. ' + cost, plan: 'Quick change:' } as Task;
  assert.deepEqual(refineRequirements(task, [], [date]).requirements!.map(item => item.text), [date, cost]);
});

test('foreman-0630 keeps every send-back request and leaves approval, acceptance and framing lines off the list', async () => {
  const fixture = await readFile(new URL('fixtures/foreman-0630.txt', import.meta.url), 'utf8');
  const [plan, notes] = fixture.trim().split('\n\n## Owner notes\n\n');
  const [feedback, approvals] = notes.split('\n\nApproved.\n\n');
  const quick = { state: 'ready', plan: 'Quick change:', owner_notes: '', requirements: [{ text: 'Check dependency routing', note: 0 }] } as Task;
  const sent = { ...quick, state: 'queued', owner_notes: feedback, replan: { plan: quick.plan, size: 'small' } } as Task;
  updateRequirements(sent, quick);
  assert.equal(sent.requirements!.length, 6);
  const revised = { ...structuredClone(sent), state: 'planning', plan } as Task;
  updateRequirements(revised, sent);
  const approved = { ...revised, state: 'queued', owner_notes: feedback + '\n\nApproved.' } as Task;
  updateRequirements(approved, { ...revised, state: 'plan-ready' });
  const accepted = { ...approved, state: 'landing', owner_notes: approved.owner_notes + '\n\n' + approvals } as Task;
  updateRequirements(accepted, { ...approved, state: 'ready' });
  const active = accepted.requirements!.filter(item => !item.replacedBy).map(item => item.text);
  assert.ok(!active.some(text => /^(?:Approved|Risk condition)|safety point/.test(text)));
  const requests = feedback.split('\n').slice(1).filter(Boolean).map(line => line.replace(/^\d\. /, ''));
  assert.equal(requests.length, 5);
  assert.deepEqual(requests.filter(text => !active.includes(text)), []);
});

const checklistEvidence = async () => {
  const [request, report] = (await readFile(new URL('fixtures/foreman-0647.txt', import.meta.url), 'utf8')).trim().split('\n\n');
  const finding = report.replace(/^From foreman-0647: /, '');
  const nightly = finding.match(/^Requirement #2 \((.*)\) is not met\.$/)![1];
  return { request, finding, nightly };
};

test('foreman-0647 retires requirements owned by named sibling tasks across review rounds', async () => {
  const { request, nightly } = await checklistEvidence();
  const task = { id: 'foreman-0647', project: 'foreman', request, requirements: [
    { text: nightly, note: 0 }, { text: 'Snooze for suggestions.', note: 0 },
  ] } as Task;
  const tasks = [
    { id: 'foreman-0649', project: 'foreman', state: 'done' },
    { id: 'foreman-0646', project: 'foreman', state: 'cancelled' },
    { id: task.id, project: 'foreman' },
    { id: 'foreman-0650', project: 'foreman' },
    { id: 'example-0001', project: 'example' },
  ];
  const answer = (id: number, owner: string) => ({ id, kind: 'behaviour', verdict: 'other task', evidence: 'Owned by ' + owner, task: owner });
  const options = { task: { ...task, plan: 'Also named: foreman-06500, foreman-0700, example-0001.' }, tasks };
  for (const owner of ['foreman-0700', task.id, 'foreman-0650', 'example-0001']) {
    const checks = checkRequirements(task.requirements!, [answer(1, owner), answer(2, owner)], options);
    assert.deepEqual(checks.blocking, []);
    assert.deepEqual(checks.missing.map(item => item.id), [1, 2]);
  }
  assert.deepEqual(checkRequirements(task.requirements!, [answer(1, 'foreman-0649'), answer(2, 'foreman-0646')], options).blocking, []);
  assert.deepEqual(checkRequirements(task.requirements!, [], options).blocking, []);
  assert.deepEqual(task.requirements!.map(({ review }) => review?.verdict === 'other task' && review.task), ['foreman-0649', 'foreman-0646']);
  assert.match(checklist(task, true), /\[belongs to foreman-0649\]/);
  assert.match(checklist(task, false), /\[belongs to foreman-0646\]/);
});

test('foreman-0647 keeps the located Requirement #2 finding and suppresses only its checklist duplicate', async () => {
  const { finding, nightly } = await checklistEvidence();
  const items = ['Review follow-ups', nightly, 'A separate check in suite-check.ts', 'An unlocated check'].map(text => ({ text, note: 0 }));
  const answers = items.map((_, i) => ({ id: i + 1, verdict: i ? 'not met' : 'met', kind: 'behaviour',
    evidence: 'src/worker/suite-check.ts:88', test: 'nightly suite check' }));
  const file = 'src/worker/suite-check.ts:88';
  const { blocking: findings } = normalizeReview({ notes: [], blocking: [
    { file, text: finding }, { file, text: 'Requirement 30 is not met.' }, { text: 'checklist item 4 is not met.' },
  ] });
  const { blocking, covering } = checkRequirements(items, answers, { findings });
  assert.deepEqual(blocking, [
    'Requirement #3 (A separate check in suite-check.ts) is not met.',
    'Requirement #4 (An unlocated check) is not met.',
  ]);
  assert.deepEqual(covering, [findings[0]]);

  // Exercise the review handoff with the same finding waived into notes.
  const source = await readFile(new URL('../src/worker/reviews.ts', import.meta.url), 'utf8');
  const start = source.indexOf("      if (gate === 'review' && task.requirements?.length && !reused) {");
  const waived = [findings[0].id];
  const classified = classify([findings[0]], [], new Map(), true, waived);
  const task = { id: 'foreman-0647', project: 'foreman', requirements: items };
  await runInNewContext('(async () => {\n' + source.slice(start, source.indexOf('\n      record.classified = classified;', start)) + '\n})()', {
    gate: 'review', task, project: { checks: ['npm test'] }, reused: false, review: { requirements: answers }, host: { store: { listTasks: async () => [] } },
    classified, reviewRequirements, verdictNotes: [], normalizeReview, classify, open: [], lines: new Map(), waived, scope: undefined,
  });
  assert.equal(classified.notes[0]?.id, findings[0].id);
  assert.deepEqual(classified.blocking.map(f => f.text), ['Requirement #2 (' + nightly + ') is not met.', ...blocking]);
});

test('missing verdicts go to the same reviewer and then the alternate, with unresolved items left for Tony', async () => {
  const calls: boolean[] = [];
  const result = await reviewRequirements([{ text: 'Save locally', note: 0 }, { text: 'Show dates', note: 0 }],
    [], undefined, async (prompt, sameReviewer) => {
      calls.push(sameReviewer);
      assert.match(prompt, /Requirement #2 \(Show dates\)/);
      if (sameReviewer) {
        assert.match(prompt, /Requirement #1 \(Save locally\)/);
        return [{ id: 1, kind: 'behaviour', verdict: 'met', evidence: 'save.js:1', test: 'saves locally' }];
      }
      assert.doesNotMatch(prompt, /Requirement #1/);
      return [{ id: 1, kind: 'behaviour', verdict: 'not met', evidence: 'save.js:1' }];
    });
  assert.deepEqual(calls, [true, false]);
  assert.deepEqual(result.blocking, []);
  assert.equal(result.notes.length, 1);
  assert.match(result.notes[0], /Tony.*Requirement #2.*Show dates.*Check/);
});
