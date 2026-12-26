import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

async function releasePage() {
  const source = await readFile(new URL('../src/ui/page-release.js', import.meta.url), 'utf8');
  const helpers = await readFile(new URL('../src/ui/release-status.js', import.meta.url), 'utf8');
  const moves: string[] = [];
  const context: any = {
    clearTimeout, patch() {}, pollWhenVisible() {}, URLSearchParams, projectName: String, trail: String, view: {}, location: { search: '', hash: '' },
    featuresModule: { releaseFields() {}, bindBaseTry() {} }, mountAndroidRelease() {}, api: () => ({ waiting: [], feature_state: { running: true } }), go() {}, esc: String,
    document: { getElementById: (id: string) => ({
      focus: () => moves.push(id), scrollIntoView: ({ behavior }: { behavior: string }) => moves.push(behavior),
    }) },
    history: { replaceState: (_state: unknown, _title: string, hash: string) => moves.push(hash) }, matchMedia: () => ({ matches: true }),
  };
  const page = context.current = runInNewContext(helpers.replaceAll('export function', 'function') +
    '\n' + source.replace(/^import [^;]+;$/gm, '').replace('export const release', 'const release') + '\nrelease', context);
  page.paint = () => {};

  return { page, context, moves, source };
}

test('accepted Cut targets the focusable status heading and refused Cut stays in place', async () => {
  const { page, moves, context, source } = await releasePage();
  assert.match(source, /<h2 id="release-status" tabindex="-1">/);
  page.paint = (immediate: boolean) => { if (immediate) moves.push("paint"); };
  const started = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<unknown>();
  context.api = (_url: string, options?: { method: string }) => {
    if (options?.method === 'POST') return {};
    started.resolve();
    return pending.promise;
  };
  const cut = page.act(false, false);
  await started.promise;
  const running = { waiting: [], state: { running: true } };
  context.api = () => running;
  await page.refresh();
  pending.resolve(running);
  await cut;
  assert.deepEqual(moves.splice(0), ['paint', '#release-status', 'release-status', 'instant']);
  context.api = () => { throw new Error('Check failed'); };
  await page.act(false, false);
  assert.equal(page.error, 'Check failed');
  assert.deepEqual(moves, ['paint']);
});

test('opening Release while a feature build runs lands on its status', async () => {
  const { page, moves } = await releasePage();
  await page.load({ p: 'demo' });
  assert.deepEqual(moves, ['#feature-release-status', 'feature-release-status', 'instant']);
});

test('project and board release links target the running build and drop the anchor when idle', async () => {
  const { context } = await releasePage();
  Object.assign(context, { compactStageRail: () => '', clock: String });
  async function renderer(file: string, name: string) {
    const source = await readFile(new URL('../src/ui/' + file, import.meta.url), 'utf8');
    const body = source.slice(source.indexOf('function ' + name + '('));
    return runInNewContext('(' + body.slice(0, body.indexOf('\n}') + 2) + ')', context);
  }
  const project = await renderer('page-project.js', 'projectRelease');
  const board = await renderer('page-board.js', 'landedToday');
  for (const [field, anchor] of [['state', 'release-status'], ['feature_state', 'feature-release-status'], ['android_state', 'android-release-status'], ['state', '']]) {
    const href = '/p/demo/release';
    const link = 'href="' + href + (anchor && '#' + anchor) + '"';
    assert.ok(project(href, { [field]: { running: !!anchor } }, 0).includes(link));
    assert.ok(board({ landed_releases: [{ project: 'demo', anchor }] }, String).includes(link));
  }
});
