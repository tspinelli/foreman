import assert from 'node:assert/strict';
import test from 'node:test';
import { sendBackNote, tryHtml } from '../src/ui/page-try.js';
import { webLinks } from '../src/ui/view-helpers.js';

test('Try it shows the full-build fallback when a fast launch has no confirmation', () => {
  const task = { id: 'birds-1', state: 'ready', check_steps: ['Open a bird', 'Read its name'],
    trying: { target: 'iPad', mode: 'fast', running: true, verification: 'failed' } };
  const html = tryHtml(task, { try: [{ name: 'iPad' }] }, { esc: String, webLinks: String, folderPath: String, pending: false });
  assert.match(html, /The app did not load this task’s code/);
  assert.match(html, /data-mode="full"[^>]*>Build and try/);
  assert.match(html, /data-try-stop/);
  assert.doesNotMatch(html, /The app loaded this task’s code/);
  assert.equal(sendBackNote('Please fix this', task.check_steps, new Set(['Open a bird'])), 'Please fix this\n\nChecks still to do\n- Read its name');
});

test('the web Try it card shows startup, the wait reason and the test copy link', () => {
  const task = { id: 'web-1', state: 'ready', trying: {
    target: 'Browser', mode: 'fast', running: true, testCopy: true, reason: 'Starting the test copy',
  } };
  const render = () => tryHtml(task, { try: [{ name: 'Browser' }] }, { esc: String, webLinks, folderPath: String, pending: false });
  assert.match(render(), /Starting the test copy/);
  assert.doesNotMatch(render(), /Checking availability|Install and launch|Load this task|Confirm the app/);
  Object.assign(task.trying, { queued: true, reason: 'The Mac is busy (critical memory pressure)' });
  assert.match(render(), /role="status">The Mac is busy \(critical memory pressure\)/);
  Object.assign(task.trying, { queued: false, output: 'Local: http://localhost:4501/' });
  assert.match(render(), /Open the test copy at <a href="http:\/\/localhost:4501\/"/);
});
