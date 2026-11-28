import test from 'node:test';
import assert from 'node:assert/strict';
import { openBrowser } from '../src/worker/devtools.ts';

const origin = 'http://127.0.0.1:4399';
const png = Buffer.from('screenshot');

function fakeBrowser(ignore?: string) {
  const calls: { id: number; method: string; params?: any; sessionId?: string }[] = [];
  let launches = 0, stops = 0;
  const replies: Record<string, object> = {
    'Target.createTarget': { targetId: 'page' },
    'Target.attachToTarget': { sessionId: 'session' },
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
        if (call.method === 'Page.navigate') this.message({
          sessionId: 'session', method: 'Page.lifecycleEvent', params: { name: 'load', loaderId: 'page-load' },
        });
        this.message({ id: call.id, result: replies[call.method] ?? {} });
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
    socket, count: () => ({ launches, stops }), calls: (method: string) => calls.filter(call => call.method === method),
    open: () => openBrowser('fake-chrome', origin, 'unused-profile', { cwd: '.', signal: new AbortController().signal }, deps),
  };
}

test('one DevTools session captures four variants and navigates once per page', async () => {
  const fake = fakeBrowser();
  const session = await fake.open();
  const variants = [[1280, 'light'], [1280, 'dark'], [390, 'light'], [390, 'dark']] as const;
  try {
    for (const [width, theme] of variants) assert.deepEqual(await session.capture('/a', width, theme), png);
    await session.capture('/b', 1280, 'light');
  } finally { await session.close(); }
  assert.equal(fake.calls('Target.createTarget').length, 1);
  assert.deepEqual(fake.calls('Page.navigate').map(call => call.params.url), [origin + '/a', origin + '/b']);
  const expected = [...variants, variants[0]];
  assert.deepEqual(fake.calls('Emulation.setDeviceMetricsOverride').map(call => call.params), expected.map(([width]) =>
    ({ width, height: width === 390 ? 844 : 900, mobile: width === 390, deviceScaleFactor: 1 })));
  assert.deepEqual(fake.calls('Emulation.setEmulatedMedia').map(call => call.params.features), expected.map(([, theme]) =>
    [{ name: 'prefers-color-scheme', value: theme }]));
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

test('a DevTools call timeout rejects capture and stops Chrome', async () => {
  const fake = fakeBrowser('Page.captureScreenshot');
  const session = await fake.open();
  try {
    await assert.rejects(session.capture('/a', 1280, 'light'), /Chrome did not answer Page\.captureScreenshot\./);
    assert.deepEqual(fake.count(), { launches: 1, stops: 1 });
  } finally { await session.close(); }
});
