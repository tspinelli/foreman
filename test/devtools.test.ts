import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { demoNetworkFlags, openBrowser } from '../src/worker/devtools.ts';
import { LAYOUT_SCRIPT, MASK_SCRIPT, UNMASK_SCRIPT } from '../src/worker/page-layout.ts';

const origin = 'http://127.0.0.1:4399';
const png = Buffer.from('screenshot');

test('Chrome exempts the demo host from resolver blocking and only the demo origin from proxying', () => {
  assert.deepEqual(demoNetworkFlags(origin), [
    '--proxy-server=127.0.0.1:9',
    '--proxy-bypass-list=<-loopback>;http://127.0.0.1:4399',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
  ]);
});

function fakeBrowser(ignore?: string, loadingFor = 0, loadingText = 'Loading…', loadingVisible = true) {
  const calls: { id: number; method: string; params?: any; sessionId?: string }[] = [];
  let launches = 0, stops = 0, loadingUntil = 0;
  const replies: Record<string, object> = {
    'Target.createTarget': { targetId: 'page' },
    'Target.closeTarget': { success: true },
    'Target.attachToTarget': { sessionId: 'session' },
    'Runtime.evaluate': { result: { value: true } },
    'Page.navigate': { loaderId: 'page-load' },
    'Page.captureScreenshot': { data: png.toString('base64') },
  };
  class Socket extends EventTarget {
    readonly readyState = WebSocket.OPEN;
    message(data: object) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })); }
    send(data: string) {
      const call = JSON.parse(data);
      calls.push(call);
      if (call.method === ignore) return;
      queueMicrotask(() => {
        if (call.method === 'Page.navigate') {
          loadingUntil = performance.now() + loadingFor;
          this.message({ sessionId: 'session', method: 'Page.lifecycleEvent', params: { name: 'load', loaderId: 'page-load' } });
        }
        const loading = performance.now() < loadingUntil;
        let result = replies[call.method] ?? {};
        if (call.params?.expression?.includes('#view p.empty')) {
          const document = { querySelectorAll: () => loading ? [{
            textContent: loadingText, getClientRects: () => [{}], checkVisibility: () => loadingVisible,
          }] : [] };
          result = { result: { value: runInNewContext(call.params.expression, { document }) } };
        }
        if (call.method === 'Page.captureScreenshot' && loading && loadingVisible) result = { data: Buffer.from('Loading…').toString('base64') };
        this.message({ id: call.id, result });
      });
    }
    close() { this.dispatchEvent(new Event('close')); }
  }
  const socket = new Socket();
  const deps = {
    async launch() { launches++; return { port: '9400', path: '/devtools/browser/test', async stop() { stops++; } }; },
    connect() { return socket; },
    callMs: ignore ? 50 : undefined,
  };
  return {
    socket, replies, count: () => ({ launches, stops }), calls: (method?: string) => calls.filter(call => !method || call.method === method),
    open: () => openBrowser('fake-chrome', origin, 'unused-profile', { cwd: '.', signal: new AbortController().signal }, deps),
  };
}

test('one DevTools session captures four variants and navigates once per page', async () => {
  const fake = fakeBrowser();
  const session = await fake.open();
  const variants = [[1280, 'light'], [1280, 'dark'], [390, 'light'], [390, 'dark'],
    [768, 'light'], [768, 'dark'], [1920, 'light'], [1920, 'dark']] as const;
  try {
    for (const [width, theme] of variants) assert.deepEqual(await session.capture('/a', width, theme), png);
    for (const path of ['/b', '/c', '/d', '/e', '/f']) await session.capture(path, 1280, 'light');
  } finally { await session.close(); }
  assert.deepEqual(fake.calls().map(call => call.method).filter(method =>
    ['Target.createTarget', 'Target.closeTarget', 'Page.navigate'].includes(method)),
    ['Target.createTarget', 'Page.navigate', ...Array.from({ length: 5 }, () =>
      ['Target.closeTarget', 'Target.createTarget', 'Page.navigate']).flat()]);
  assert.deepEqual(fake.calls('Page.navigate').map(call => call.params.url), ['a', 'b', 'c', 'd', 'e', 'f'].map(path => origin + '/' + path));
  const expected = [...variants, ...Array.from({ length: 5 }, () => variants[0])];
  const heights = { 390: 844, 768: 1024, 1280: 900, 1920: 1080 };
  assert.deepEqual(fake.calls('Emulation.setDeviceMetricsOverride').map(call => call.params), expected.map(([width]) =>
    ({ width, height: heights[width], screenWidth: width, screenHeight: heights[width], mobile: width === 390, deviceScaleFactor: 1 })));
  assert.deepEqual(fake.calls('Emulation.setEmulatedMedia').map(call => call.params.features), expected.map(([, theme]) =>
    [{ name: 'prefers-color-scheme', value: theme }, { name: 'prefers-reduced-motion', value: 'reduce' }]));
  assert.deepEqual(fake.calls('Emulation.setTimezoneOverride').map(call => call.params), Array.from({ length: 6 }, () => ({ timezoneId: 'UTC' })));
  assert.deepEqual(fake.calls('Emulation.setLocaleOverride').map(call => call.params), Array.from({ length: 6 }, () => ({ locale: 'en_US' })));
  assert.equal(fake.calls('Page.addScriptToEvaluateOnNewDocument').length, 6);
  const captureOrder = [LAYOUT_SCRIPT, MASK_SCRIPT, 'Page.captureScreenshot', UNMASK_SCRIPT];
  assert.deepEqual(fake.calls().map(call => call.params?.expression ?? call.method).filter(step => captureOrder.includes(step)),
    expected.flatMap(() => captureOrder));
  assert.equal(fake.calls('Browser.close').length, 1);
  assert.deepEqual(fake.count(), { launches: 1, stops: 1 });
});

test('DevTools continues demo requests and fails requests to other origins', async () => {
  const fake = fakeBrowser();
  const session = await fake.open();
  try {
    [origin, 'http://127.0.0.1:4400', 'http://localhost:4399', 'https://127.0.0.1:4399', 'http://example.com'].forEach((url, i) => {
      fake.socket.message({ sessionId: 'session', method: 'Fetch.requestPaused', params: { requestId: String(i), request: { url } } });
    });
    assert.deepEqual(fake.calls('Fetch.continueRequest').map(call => call.params), [{ requestId: '0' }]);
    assert.deepEqual(fake.calls('Fetch.failRequest').map(call => call.params),
      ['1', '2', '3', '4'].map(requestId => ({ requestId, errorReason: 'BlockedByClient' })));
    for (const method of ['Fetch.continueRequest', 'Fetch.failRequest']) {
      fake.socket.message({ id: fake.calls(method)[0].id, error: { message: 'Invalid InterceptionId' } });
    }
    assert.deepEqual(await session.capture('/a', 1280, 'light'), png);
  } finally { await session.close(); }
});

test('DevTools drains page errors, own-origin request failures and a missing heading', async () => {
  const fake = fakeBrowser();
  fake.replies['Runtime.evaluate'] = { result: { value: false } };
  const session = await fake.open();
  const emit = (method: string, params: object) => fake.socket.message({ sessionId: 'session', method, params });
  try {
    emit('Runtime.exceptionThrown', { exceptionDetails: { text: 'Uncaught', exception: { description: 'TypeError: missing method' } } });
    emit('Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'Bad row' }, { value: 2 }] });
    for (const url of [origin, 'http://example.com']) emit('Network.responseReceived', { response: { url: url + '/api/x', status: 404 } });
    emit('Network.requestWillBeSent', { requestId: '1', request: { url: origin + '/cancelled' } });
    emit('Network.loadingFailed', { requestId: '1', canceled: true, errorText: 'aborted' });
    emit('Log.entryAdded', { entry: { level: 'error', source: 'network', text: 'duplicate' } });
    await session.capture('/a', 1280, 'light');
    await session.capture('/a', 390, 'dark');
    assert.deepEqual(session.problems(), [
      { kind: 'exception', text: 'TypeError: missing method' }, { kind: 'console', text: 'Bad row 2' },
      { kind: 'request', text: '404 /api/x' }, { kind: 'heading', text: 'No page heading (h1) after loading' },
    ]);
    assert.deepEqual(session.problems(), []);
    emit('Log.entryAdded', { entry: { level: 'error', source: 'javascript', text: 'Script failed' } });
    emit('Network.requestWillBeSent', { requestId: '2', request: { url: origin + '/load' } });
    emit('Network.loadingFailed', { requestId: '2', errorText: 'net::ERR_FAILED' });
    assert.deepEqual(session.problems(), [{ kind: 'log', text: 'Script failed' }, { kind: 'request', text: 'net::ERR_FAILED /load' }]);
  } finally { await session.close(); }
});

test('a DevTools call timeout rejects capture and stops Chrome', async () => {
  const fake = fakeBrowser('Page.captureScreenshot');
  const session = await fake.open();
  try {
    await assert.rejects(session.capture('/a', 1280, 'light'), /Chrome did not answer Page\.captureScreenshot\./);
    assert.deepEqual(fake.count(), { launches: 1, stops: 1 });
  } finally { await session.close(); }
});

test('DevTools captures a page after its one-second loading message disappears', async () => {
  const session = await fakeBrowser(undefined, 1000, 'Loading project context…').open();
  try {
    assert.deepEqual(await session.capture('/t/slow', 1280, 'light'), png);
  } finally { await session.close(); }
});

test('DevTools reports persistent loading without taking a screenshot', async () => {
  const fake = fakeBrowser(undefined, Infinity);
  const session = await fake.open();
  try {
    await assert.rejects(session.capture('/t/stuck', 1280, 'light'), /still showed “Loading…” after 10 seconds/);
    assert.equal(fake.calls('Page.captureScreenshot').length, 0);
  } finally { await session.close(); }
});

test('DevTools captures a page with a loading message inside a closed section without polling', async () => {
  const fake = fakeBrowser(undefined, Infinity, 'Loading decisions…', false);
  const session = await fake.open();
  try {
    assert.deepEqual(await session.capture('/notes', 1280, 'light'), png);
    assert.equal(fake.calls('Runtime.evaluate').filter(call => call.params.expression.includes('#view p.empty')).length, 1);
  } finally { await session.close(); }
});
