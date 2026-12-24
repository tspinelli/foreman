import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { bindBaseTry } from '../src/ui/features.js';

function card() {
  const button: any = {}, message: any = {};
  const host = { isConnected: true, innerHTML: '', querySelector: (selector: string) =>
    selector === '[data-base-try]' ? button : selector === '[data-base-message]' ? message : {} };
  return { host, button, message };
}

const local = { targets: ['Phone'], branch: 'main', copy: { id: 'copy', running: true } };
const patch = (node: any, html: string) => { node.innerHTML = html; };

test('Project and Release first paint includes the usable local card before the remote answers', async () => {
  for (const name of ['project', 'release']) {
    const source = await readFile(new URL(`../src/ui/page-${name}.js`, import.meta.url), 'utf8');
    const methods = ['load', 'refresh'].map(method => {
      const start = source.indexOf('async ' + method + '(');
      return source.slice(start, source.indexOf('\n' + (name === 'project' ? '    ' : '  ') + '},', start) + (name === 'project' ? 6 : 4));
    });
    const { host, button } = card();
    const pending = Promise.withResolvers<typeof local>();
    const context: any = {
      view: {}, document: { getElementById: () => host }, store: { overview: { projects: [] } },
      featuresModule: { bindBaseTry, taskBranchOptions() {}, featureSection() {}, bindProjectFeatures() {} },
      api: async (url: string) => url.endsWith('?local=1') ? pending.promise :
        url.endsWith('/base-try') ? new Promise(() => {}) : { project: {}, tasks: [], waiting: [] },
      patch, go() {}, esc: String, projectName: String, pdot() {}, projectComposer() {}, rememberDependencies() {},
      URLSearchParams, location: { hash: '' }, trail() {}, mountAndroidRelease() {}, clearTimeout, showStatus() {}, runningStatus() {},
    };
    const page = context.current = runInNewContext('({' + methods.join(',') + '})', context);
    const paints: string[] = [];
    Object.assign(page, { edits: new Map(), wireComposer() {}, updateSecondOpinion() {}, updatePictures() {},
      paint() { paints.push(host.innerHTML); } });
    const loading = page.load({ p: name });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(paints.length, 0, name);
    pending.resolve(local);
    await loading;
    assert.match(paints[0], /Try main as it is now/);
    assert.match(paints[0], /The copy is running/);
    assert.equal(typeof button.onclick, 'function');
  }
});

test('Project preparation fetches for real and preserves the shared Release check for 60 seconds', async t => {
  let now = 1000, checks = 0;
  t.mock.method(Date, 'now', () => now);
  const remote = Promise.withResolvers<unknown>(), prepared = Promise.withResolvers<unknown>();
  const steps: string[] = [];
  const api = async (url: string, options?: any) => {
    if (options) {
      steps.push(options.body.step);
      return options.body.step === 'fetch' ? { commit: 'tip' } : prepared.promise;
    }
    if (url.endsWith('?local=1')) return local;
    checks++;
    return remote.promise;
  };
  const project = card(), release = card();
  const open = (page: ReturnType<typeof card>) => bindBaseTry(page.host, 'shared', api, () => {}, String, page === project, patch);
  await open(project);
  const click = project.button.onclick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(steps, ['fetch', 'prepare']);
  project.host.isConnected = false;
  await open(release);
  prepared.resolve({ task: { id: 'copy' } });
  await click;
  remote.resolve({ remote: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(release.message.innerHTML, /could not be reached/);
  now += 59999;
  await open(card());
  assert.equal(checks, 1);
  now++;
  await open(card());
  assert.equal(checks, 2);
});
