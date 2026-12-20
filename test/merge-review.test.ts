import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import * as stopActions from '../src/ui/stop-actions.js';
import { planRiskActions } from '../src/ui/page-plan-approval.js';
import { mergeReviewHtml, mountMergeReview, syncMergeReview } from '../src/ui/page-merge-review.js';

const task = { id: 'demo-0002', title: 'Add a retry button', merge_review: { incoming: 'first', checks: { passed: ['Type check', 'Related tests'] } }, state: 'stuck', needs_you: true };
const conflict = '<<<<<<< HEAD\nRetry <soon>\n||||||| base\nTry again\n=======\nOpen saved guide\n>>>>>>> main';
const proposal = {
  files: [{ name: 'download.js', conflict, proposed: 'Open saved guide or retry soon' }],
  from: 'Keep the saved guide',
  newer: { id: 'demo-0001', landed: '2026-11-25T12:00:00Z' },
};

class Host {
  innerHTML = '';
  attributes = new Set<string>();
  focused = false;
  onclick?: (event: object) => void;
  replacement?: Host;
  toggleAttribute(name: string, on: boolean) { if (on) this.attributes.add(name); else this.attributes.delete(name); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  cloneNode() { const next = new Host(); next.attributes = new Set(this.attributes); return next; }
  replaceWith(next: Host) { this.replacement = next; }
  querySelector(selector: string) {
    return selector === 'h3' ? { focus: () => { this.focused = true; } } : null;
  }
  step(direction: number) {
    this.onclick?.({ target: { closest: () => ({ dataset: { mergeStep: String(direction) } }) } });
  }
}

test('one place shows all three versions, the landing attribution and the test status', async () => {
  const host = new Host();
  await mountMergeReview(host, { task, api: async () => proposal, mountDiff() {} });
  assert.match(host.innerHTML, /demo-0001, Keep the saved guide changed the same lines in 1 place/);
  assert.match(host.innerHTML, /Nothing lands until you approve/);
  assert.match(host.innerHTML, /This task.*demo-0002, Add a retry button.*Retry &lt;soon&gt;/);
  assert.match(host.innerHTML, /Newer work on main.*datetime="2026-11-25T12:00:00Z"/);
  assert.match(host.innerHTML, /Proposed result.*Open saved guide or retry soon/);
  assert.match(host.innerHTML, /Why this result.*Passed checks include Type check, Related tests/);
  assert.match(host.innerHTML, /See the whole file/);
  assert.ok(host.attributes.has('data-approval-ready'));

  const failed = { ...task, merge_review: { ...task.merge_review, checks: { passed: [], failed: [{ name: 'Type check', output: 'Cannot use <Event>' }] } } };
  await mountMergeReview(host, { task: failed, api: async () => proposal, mountDiff() {} });
  assert.match(host.innerHTML, /role="alert">This resolution fails Type check/);
  assert.match(host.innerHTML, /<pre>Cannot use &lt;Event&gt;<\/pre>/);
});

test('several places step in order, and a new proposal starts at the first place', async () => {
  const host = new Host();
  const files = [...proposal.files, { ...proposal.files[0], name: 'status.js' }];
  let requests = 0;
  const api = async () => { requests++; return { ...proposal, files }; };
  syncMergeReview(host, task, api, () => {});
  await Promise.resolve();
  assert.match(host.innerHTML, /2 places/);
  assert.match(host.innerHTML, /1 of 2, download.js/);
  assert.match(host.innerHTML, /Review the remaining places to approve the whole merge/);
  assert.ok(!host.attributes.has('data-approval-ready'));
  host.step(1);
  assert.match(host.innerHTML, /2 of 2, status.js/);
  assert.ok(host.focused);
  assert.ok(host.attributes.has('data-approval-ready'));
  assert.doesNotMatch(host.innerHTML, /Review the remaining places/);
  host.step(-1);
  assert.match(host.innerHTML, /1 of 2, download.js/);
  assert.ok(!host.attributes.has('data-approval-ready'));

  host.step(1);
  syncMergeReview(host, task, api, () => {});
  assert.equal(requests, 1);
  assert.deepEqual([host.replacement], [undefined]);
  syncMergeReview(host, { ...task, merge_review: { incoming: 'second' } }, api, () => {});
  assert.equal(requests, 2);
  const fresh = host.replacement;
  assert.ok(fresh);
  assert.ok(!fresh.attributes.has('data-approval-ready'));
  await Promise.resolve();
  assert.match(fresh.innerHTML, /1 of 2, download.js/);
});

test('the merge review offers manual resolution and the task then shows its folder controls', async () => {
  const source = await readFile(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  // folderPath lives in view-helpers.js since app.js was split by page.
  const helpers = await readFile(new URL('../src/ui/view-helpers.js', import.meta.url), 'utf8');
  const take = (from: string, to: string) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));
  const store = { pending: new Map(), drafts: new Map(), errors: new Map() };
  const { actionsFor, actionsHtml, folderPath } = runInNewContext(
    take('function actionsFor(', 'function tryHtml(') + take('function actionsHtml(', 'function agentNote(') +
    helpers.slice(helpers.indexOf('function folderPath('), helpers.indexOf('\nfunction ', helpers.indexOf('function folderPath(') + 1)) + '\n({ actionsFor, actionsHtml, folderPath })',
    { store, esc: String, current: {}, ...stopActions, planRiskActions },
  );
  const advice = 'Press Approve this result and land because the merge passed its checks and is ready for your review before landing.';
  const stopped = { ...task, stop_advice: advice };
  const review = mergeReviewHtml(stopped, actionsHtml);
  assert.ok(actionsHtml(stopped, { stagePart: 'main' }).includes(advice));
  assert.ok(!review.includes(advice));
  assert.match(review, /data-act="use-resolution"[^>]*>Approve this result and land/);
  assert.match(review, /data-act="resolve-myself"[^>]*>I'll resolve it myself/);
  assert.match(review, /data-act="retry-note"[^>]*>Ask for a different merge/);
  assert.doesNotMatch(actionsHtml(task, { stagePart: 'main' }), /data-act="use-resolution"/);
  assert.equal(actionsFor(task).find((action: { key: string }) => action.key === 'resolve-myself').action, 'resolve-myself');

  const failed = { ...task, merge_review: { ...task.merge_review, checks: { passed: [], failed: [{ name: 'Type check', output: 'Duplicate event' }] } } };
  const failedActions = actionsFor(failed);
  assert.equal(failedActions.find((action: { primary?: boolean }) => action.primary).key, 'retry-note');
  const warnings = mergeReviewHtml(failed, (task: typeof failed, options: object) => actionsHtml(task, { ...options, stop: { recommendation: { key: 'use-resolution' } } }));
  assert.match(warnings, /class="" data-act="use-resolution"[^>]*>Approve anyway \(fails its checks\)/);
  assert.match(warnings, /class="primary" data-act="retry-note"[^>]*>Ask for a different merge/);

  const manual = { ...task, merge_review: undefined, resolve_files: ['download.js'], worktree: '/tmp/demo-task' };
  const panel = mergeReviewHtml(manual, actionsHtml, { folderPath, conflictPanel: '<button id="mark-resolved">Mark resolved and try again</button>' });
  assert.doesNotMatch(panel, /data-act="use-resolution"/);
  assert.match(panel, /Resolve the merge yourself/);
  assert.match(panel, /data-copy-path="\/tmp\/demo-task"[^>]*>Copy path/);
  assert.match(panel, /data-terminal-path="\/tmp\/demo-task"[^>]*>Open in Terminal/);
  assert.match(panel, /id="mark-resolved"/);
});
