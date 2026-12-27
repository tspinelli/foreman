import assert from 'node:assert/strict';
import test from 'node:test';
import { bindFeatureFinish, featureFinishHtml } from '../src/ui/page-feature-finish.js';

const story = { id: 'trial-0001', title: 'Offline maps', state: 'done', accepted: true };
const review = { branch: 'feature/offline-mode', name: 'Offline mode', current: true, base: 'main', state: 'open', stories: [story] };
const task = { state: 'ready', title: 'Finish Offline mode', request: story.id + ' ' + story.title,
  feature_work: { reviewed_base: 'checked', checks: [{ name: 'Full test suite', passed: true }] } };
const project = { project: 'trial', projectName: 'Trial', dot: '' };

test('feature finish shows the combined evidence and offers one landing action when ready', () => {
  const html = featureFinishHtml(review, { ...project, task, nextBuild: '42' });
  assert.match(html, /Offline mode is ready to land as one commit/);
  assert.match(html, /1 of 1 stories accepted\. 1 of 1 checks passed\. Up to date with main/);
  assert.match(html, /Full test suite: Passed/);
  assert.match(html, /Expected in build 42/);
  assert.match(html, /value="land">Accept and land/);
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
  assert.match(html, /value="land">Accept and land/);
  assert.doesNotMatch(html, /value="recheck"|Up to date with main/);
});

const suggestion = 'Offline mode: keep downloaded maps available\n\n- Maps: restore saved regions';
const render = (work = {}, stories = [story]) => featureFinishHtml({ ...review, stories }, {
  ...project, nextBuild: undefined, task: { ...task, request: stories.map(s => s.title).join('\n'), feature_work: { ...task.feature_work, ...work } },
});
const box = (html: string) => html.match(/<textarea id="feature-message"[^>]*>([^]*?)<\/textarea>/)?.[1];

test('a long finish request starts with a short one-line message and keeps the story list', () => {
  const title = 'Download and restore offline maps '.repeat(4);
  const html = render({}, Array.from({ length: 60 }, (_, i) => ({ ...story, title: title + i })));
  const value = box(html)!;
  assert.ok(value.length <= 4000 && !value.includes('\n'));
  assert.match(value, /Offline mode.*60 accepted stories/);
  assert.ok(html.includes(title + 59));
  assert.match(html, /No suggestion was ready/);
});

test('the suggested message is editable and a saved owner message takes precedence', () => {
  assert.equal(box(render({ suggested_message: suggestion })), suggestion);
  assert.equal(box(render({ suggested_message: suggestion, commit_message: 'Owner wording' })), 'Owner wording');
});

test('an oversized saved message stays available to copy outside the editable box', () => {
  const saved = 'x'.repeat(5000);
  const html = render({ suggested_message: suggestion, commit_message: saved });
  assert.equal(box(html), suggestion);
  assert.match(html, /<details class="adv[^"]*"[^>]*><summary>Saved message, 5000 characters/);
  assert.ok(html.includes(saved));
  assert.match(html, /saved message is longer than 4,000 characters/i);
});

function finishForm() {
  const error = { textContent: '' }, counter = { textContent: '' };
  let field = { value: '', focus() {}, oninput() {} };
  const form = { querySelector: () => error, elements: { namedItem: (name: string) => name === 'land_first' ? { checked: false } : null },
    onsubmit(_event: object) {} };
  const root = { querySelector: (selector: string) => ({
    '#feature-finish-form': form, '#feature-message': field, '#feature-message-count': counter,
  })[selector] };
  const paint = (kept?: string) => {
    field = { ...field, value: kept ?? box(render())! };
    bindFeatureFinish(root, { ...project, review, task: { ...task, id: 'trial-0002' }, go() {}, refresh() {} });
    return field;
  };
  const land = () => form.onsubmit({ preventDefault() {}, submitter: { value: 'land' } });
  return { paint, land, error, counter };
}

test('an oversized restored draft shows its length and Land sends nothing', t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => Response.json({}));
  const ui = finishForm();
  ui.paint('x'.repeat(4001));
  assert.match(ui.counter.textContent, /too long \(4001 of 4000 characters\)/);
  ui.land();
  assert.equal(ui.error.textContent, 'The message is too long (4001 of 4000 characters).');
  assert.equal(fetch.mock.callCount(), 0);
});

test('after a repaint Land sends the text in the current box', t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => Response.json({}));
  const ui = finishForm();
  ui.paint();
  const field = ui.paint();
  field.value = 'Latest edit';
  field.oninput();
  ui.land();
  assert.equal(fetch.mock.callCount(), 1);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, '/api/tasks/trial-0002/actions/accept');
  assert.equal(JSON.parse(String(options?.body)).feature_message, 'Latest edit');
  assert.equal(ui.counter.textContent, '11 of 4000 characters');
});

test('feature landing keeps neutral progress through edits and repaints and blocks Cancel review', async t => {
  const reply = Promise.withResolvers<Response>();
  const fetch = t.mock.method(globalThis, 'fetch', () => reply.promise);
  const landingTask = { ...task, id: 'trial-0003' };
  const paint = () => {
    const status = { hidden: true, textContent: '' }, error = { textContent: '' };
    const field = { value: 'Land offline maps', oninput() {} };
    const land = { value: 'land', disabled: false }, cancel = { async onclick() {} };
    const form = {
      querySelector: (selector: string) => ({ '[role="status"]': status, '[role="alert"]': error, 'button[value="land"]': land })[selector],
      elements: { namedItem: () => ({ checked: false }) }, onsubmit(_event: object) {},
    };
    const root = { querySelector: (selector: string) => ({
      '#feature-finish-form': form, '#feature-message': field, '#feature-message-count': {}, '[data-feature-cancel]': cancel,
    })[selector] };
    bindFeatureFinish(root, { ...project, review, task: { ...landingTask }, go() {}, refresh() {} });
    return { status, error, field, cancel, land, submit: () => form.onsubmit({ preventDefault() {}, submitter: land }) };
  };
  const first = paint();
  first.submit();
  first.field.value = 'Edited while waiting';
  first.field.oninput();
  assert.equal(first.status.textContent, 'Starting to land…');
  assert.equal(first.error.textContent, '');
  const html = featureFinishHtml(review, { ...project, task: landingTask });
  assert.match(html, /class="hint" role="status">Starting to land…<\/p>/);
  const current = paint();
  assert.equal(current.land.disabled, true);
  assert.equal(current.status.hidden, false);
  assert.equal(current.status.textContent, 'Starting to land…');
  await current.cancel.onclick();
  assert.match(current.status.textContent, /Starting to land… Wait for it to finish/);
  assert.equal(current.error.textContent, '');
  assert.equal(fetch.mock.callCount(), 1);
  reply.resolve(Response.json({ error: 'The base moved.' }, { status: 409 }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(current.status.hidden, true);
  assert.equal(current.error.textContent, 'The base moved.');
  assert.equal(current.land.disabled, false);
  assert.doesNotMatch(featureFinishHtml(review, { ...project, task: landingTask }), /Starting to land/);
});

test('research reports and cancelled tasks are explained outside both story counts', () => {
  const html = featureFinishHtml({ ...review, stories: [story, { ...story, kind: 'research', accepted: false },
    { ...story, state: 'cancelled', accepted: false }] }, { ...project, task, nextBuild: undefined });
  assert.match(html, /1 of 1 stories accepted/);
  assert.match(html, /Stories accepted<\/dt><dd>1 of 1/);
  assert.match(html, /2 research reports and cancelled tasks are not counted/i);
});

test('preparation explains waiting and Ready puts the editor inside the form above Land', () => {
  const preparing = featureFinishHtml(review, { ...project, nextBuild: undefined, task: { ...task, state: 'landing', feature_work: {} } });
  assert.match(preparing, /Nothing to do\. Foreman is checking the combined result and will then ask you to land it on main/);
  assert.match(preparing, /Cancel[^]*?project[^]*?checks keep running/i);
  assert.match(render(), /Offline mode lands as ONE commit on main\. The separate story commits stay on the feature branch/);
  assert.match(render(), /<form [^>]+>(?:(?!<\/form>|<details)[^])*<textarea id="feature-message"[^]*?<button [^>]+value="land"/);
});
