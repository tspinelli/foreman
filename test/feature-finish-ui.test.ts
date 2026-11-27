import assert from 'node:assert/strict';
import test from 'node:test';
import { featureFinishHtml } from '../src/ui/page-feature-finish.js';

const story = { id: 'trial-0001', title: 'Offline maps', state: 'done', accepted: true };
const review = { name: 'Offline mode', current: true, base: 'main', state: 'open', stories: [story] };
const task = { state: 'ready', title: 'Finish Offline mode', request: story.id + ' ' + story.title,
  feature_work: { reviewed_base: 'checked', checks: [{ name: 'Full test suite', passed: true }] } };
const project = { project: 'trial', projectName: 'Trial', dot: '' };

test('feature finish shows the combined evidence and offers one landing action when ready', () => {
  const html = featureFinishHtml(review, { ...project, task, nextBuild: '42' });
  assert.match(html, /Offline mode is ready to land as one commit/);
  assert.match(html, /1 of 1 stories accepted\. 1 of 1 checks passed\. Up to date with main/);
  assert.match(html, /Full test suite — Passed/);
  assert.match(html, /Expected in build 42/);
  assert.match(html, /value="land">Land on main/);
  assert.match(html, /textarea id="feature-message"/);
  assert.match(html, /data-tab="changes">View combined changes/);
  assert.equal((html.match(/<span aria-hidden="true" title=/g) ?? []).length, 5);
});

test('unfinished stories are named and block the landing action', () => {
  const html = featureFinishHtml({ ...review, stories: [story, {
    id: 'trial-0002', title: 'Download history', state: 'ready', accepted: false,
  }] }, project);
  assert.match(html, /Download history still needs to be accepted or closed/);
  assert.match(html, /value="story">Open story/);
  assert.doesNotMatch(html, /value="(?:land|finish)"/);
});

test('a base move after checks offers an update and requires another review', () => {
  const html = featureFinishHtml({ ...review, current: false }, { ...project, task });
  assert.match(html, /The base, main, moved/);
  assert.match(html, /value="recheck">Update and check again/);
  assert.doesNotMatch(html, /value="land"|Up to date with main/);
});

test('a checked feature can land when the base head is unavailable', () => {
  const html = featureFinishHtml({ ...review, current: undefined }, { ...project, task });
  assert.match(html, /value="land">Land on main/);
  assert.doesNotMatch(html, /value="recheck"|Up to date with main/);
});
