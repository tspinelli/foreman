import assert from 'node:assert/strict';
import test from 'node:test';
import { sendBackNote, tryHtml } from '../src/ui/page-try.js';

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
