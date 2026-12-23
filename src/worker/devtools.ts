import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SPEED_SCRIPT, type Timing } from './page-speed.ts';
import type { PageProblem } from './page-problems.ts';
import { LAYOUT_SCRIPT, MASK_SCRIPT, UNMASK_SCRIPT, pageStartup, type LayoutIssue } from './page-layout.ts';
import { runProcess } from './runner.ts';

type RunOptions = Parameters<typeof runProcess>[2];
type BrowserSocket = EventTarget & Pick<WebSocket, 'readyState' | 'send' | 'close'>;
type BrowserDeps = {
  launch(browser: string, origin: string, profile: string, options: RunOptions): Promise<{ port: string; path: string; stop(): Promise<void> }>;
  connect(url: string): BrowserSocket;
  callMs?: number;
};

export function demoNetworkFlags(origin: string) {
  return [
    '--proxy-server=127.0.0.1:9',
    '--proxy-bypass-list=<-loopback>;' + origin,
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE ' + new URL(origin).hostname,
  ];
}

const realDeps: BrowserDeps = {
  async launch(browser, origin, profile, options) {
    const controller = new AbortController();
    const signal = AbortSignal.any([options.signal, controller.signal]);
    const exited = new AbortController();
    const done = runProcess(browser, ['--headless', '--disable-gpu', '--no-first-run', '--use-mock-keychain', '--password-store=basic', '--disable-background-networking',
      ...demoNetworkFlags(origin),
      '--user-data-dir=' + profile, '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', 'about:blank'],
      { ...options, background: true, signal }).then(() => exited.abort(), () => exited.abort());
    const stop = async () => { controller.abort(); await done; };
    const ready = AbortSignal.any([signal, exited.signal, AbortSignal.timeout(10000)]);
    try {
      while (!ready.aborted) {
        const [port, path] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).trim().split(/\r?\n/);
        if (/^\d{1,5}$/.test(port) && +port > 0 && +port <= 65535 && /^\/devtools\/browser\/[\da-f-]+$/i.test(path)) {
          ready.throwIfAborted();
          return { port, path, stop };
        }
        await delay(50, undefined, { signal: ready });
      }
    } catch { /* Startup failed or was cancelled. */ }
    await stop();
    throw new Error('Chrome did not open its DevTools connection.');
  },
  connect: url => new WebSocket(url),
};

function allowedRequest(url: string, origin: string) {
  const parsed = URL.parse(url);
  return parsed?.protocol === 'http:' && parsed.origin === origin;
}

export class PageStillLoading extends Error {}

const loadingText = `[...document.querySelectorAll('#view p.empty, #view [role="status"]')].some(
  element => /^Loading(?: [^\\r\\n]+?)?(?:…|\\.\\.\\.)$/.test(element.textContent.trim()) && element.checkVisibility({ visibilityProperty: true }))`;

export async function openBrowser(browser: string, origin: string, profile: string, options: RunOptions, deps = realDeps, fixedNow = Math.floor(Date.now() / 60_000) * 60_000) {
  const chrome = await deps.launch(browser, origin, profile, options);
  const controller = new AbortController();
  const pending = new Map<number, { resolve(result: any): void; reject(error: Error): void }>();
  const inFlight = new Map<string, string>();
  const problems: PageProblem[] = [];
  let layout: LayoutIssue[] | undefined;
  function requestProblem(url: string | undefined, reason: string) {
    const parsed = url && URL.parse(url);
    if (parsed && parsed.origin === origin) problems.push({ kind: 'request', text: reason + ' ' + parsed.pathname });
  }
  const loaded = new Set<string>();
  let idleSince = performance.now();
  let socket: BrowserSocket | undefined, stopped: Promise<void> | undefined;
  let id = 0, sessionId: string | undefined, targetId: string, currentPath: string | undefined;
  const callMs = deps.callMs ?? 15000;
  const closed = new Error('Chrome closed its DevTools connection.');
  const cancel = () => shutdown(new Error('The page check was cancelled.'));
  function shutdown(error: Error) {
    if (stopped) return;
    stopped = chrome.stop();
    options.signal.removeEventListener('abort', cancel);
    controller.abort(error);
    for (const call of pending.values()) call.reject(error);
    socket?.close();
  }
  function call(method: string, params?: object, session?: string): Promise<any> {
    return new Promise((resolve, reject) => {
      controller.signal.throwIfAborted();
      const callId = ++id;
      const timeout = setTimeout(() => shutdown(new Error('Chrome did not answer ' + method + '.')), callMs);
      pending.set(callId, {
        resolve: result => { clearTimeout(timeout); pending.delete(callId); resolve(result); },
        reject: error => { clearTimeout(timeout); pending.delete(callId); reject(error); },
      });
      try { socket!.send(JSON.stringify({ id: callId, method, params, sessionId: session })); }
      catch { shutdown(new Error('Chrome could not receive ' + method + '.')); }
    });
  }
  const page = (method: string, params?: object) => call(method, params, sessionId);

  try {
    options.signal.throwIfAborted();
    options.signal.addEventListener('abort', cancel, { once: true });
    socket = deps.connect('ws://127.0.0.1:' + chrome.port + chrome.path);
    socket.addEventListener('close', () => shutdown(closed));
    socket.addEventListener('error', () => shutdown(new Error('The Chrome DevTools connection failed.')));
    socket.addEventListener('message', event => {
      try {
        const message = JSON.parse((event as MessageEvent & { data: string }).data);
        const reply = pending.get(message.id);
        if (reply) {
          if (message.error) reply.reject(new Error('Chrome DevTools rejected a command: ' + message.error.message));
          else reply.resolve(message.result);
        }
        if (!sessionId || message.sessionId !== sessionId) return;
        const { method, params } = message;
        if (method === 'Fetch.requestPaused') {
          const { requestId, request } = params;
          const respond = allowedRequest(request.url, origin)
            ? page('Fetch.continueRequest', { requestId })
            : page('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' });
          // Chrome can cancel a paused request before it receives our answer.
          void respond.catch(() => {});
        } else if (method === 'Runtime.exceptionThrown') {
          const { exception, text } = params.exceptionDetails;
          problems.push({ kind: 'exception', text: String(exception?.description ?? exception?.value ?? text).split('\n')[0] });
        } else if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
          problems.push({ kind: 'console', text: params.args.map((arg: any) => String(arg.value ?? arg.unserializableValue ?? arg.description ?? arg.subtype ?? arg.type)).join(' ') });
        } else if (method === 'Log.entryAdded' && params.entry.level === 'error' && params.entry.source !== 'network') {
          problems.push({ kind: 'log', text: params.entry.text });
        } else if (method === 'Network.responseReceived' && params.response.status >= 400) {
          requestProblem(params.response.url, String(params.response.status));
        } else if (method === 'Page.lifecycleEvent' && params.name === 'load') {
          loaded.add(params.loaderId);
        } else if (method === 'Network.requestWillBeSent') {
          inFlight.set(params.requestId, params.request.url);
        } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
          if (method === 'Network.loadingFailed' && !params.canceled) requestProblem(inFlight.get(params.requestId), params.errorText);
          if (inFlight.delete(params.requestId) && !inFlight.size) idleSince = performance.now();
        }
      } catch { shutdown(new Error('Chrome sent an invalid DevTools message.')); }
    });
    const connectBy = performance.now() + callMs;
    while (socket.readyState === WebSocket.CONNECTING) {
      if (performance.now() >= connectBy) throw new Error('Chrome did not connect to DevTools.');
      await pause(20);
    }
    if (socket.readyState !== WebSocket.OPEN) throw closed;
    await openTarget();
  } catch (error) {
    shutdown(error as Error);
    await stopped;
    throw error;
  }

  async function openTarget() {
    ({ targetId } = await call('Target.createTarget', { url: 'about:blank' }));
    ({ sessionId } = await call('Target.attachToTarget', { targetId, flatten: true }));
    await page('Runtime.enable');
    await page('Log.enable');
    await page('Page.enable');
    await page('Emulation.setTimezoneOverride', { timezoneId: 'UTC' });
    await page('Emulation.setLocaleOverride', { locale: 'en_US' });
    await page('Page.addScriptToEvaluateOnNewDocument', { source: pageStartup(fixedNow) });
    await page('Page.setLifecycleEventsEnabled', { enabled: true });
    await page('Network.enable');
    await page('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  }

  async function pause(ms: number) {
    try { await delay(ms, undefined, { signal: controller.signal }); }
    catch (error) { throw controller.signal.reason ?? error; }
  }

  return {
    async capture(path: string, width: number, theme: 'light' | 'dark') {
      const url = new URL(path, origin).href;
      if (!allowedRequest(url, origin)) throw new Error('Choose a page on the local demo site.');
      const navigating = path !== currentPath;
      if (navigating && currentPath !== undefined) {
        // Destroy the old document and its streams before the next route can open connections.
        currentPath = undefined;
        sessionId = undefined;
        await call('Target.closeTarget', { targetId });
        inFlight.clear();
        await openTarget();
      }
      layout = undefined;
      const height = ({ 390: 844, 768: 1024, 1920: 1080 } as Record<number, number>)[width] ?? 900;
      await page('Emulation.setDeviceMetricsOverride', { width, height, screenWidth: width, screenHeight: height, mobile: width === 390, deviceScaleFactor: 1 });
      await page('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }, { name: 'prefers-reduced-motion', value: 'reduce' }] });
      if (navigating) {
        loaded.clear();
        currentPath = path;
        const { loaderId, errorText } = await page('Page.navigate', { url });
        if (errorText) throw new Error('Chrome could not open ' + path + '.');
        idleSince = performance.now();
        const until = idleSince + 5000;
        while (performance.now() < until && ((loaderId && !loaded.has(loaderId)) || inFlight.size || performance.now() - idleSince < 500)) {
          await pause(50);
        }
        if (loaderId && !loaded.has(loaderId)) throw new Error('Chrome did not finish loading ' + path + '.');
      }
      const loadingUntil = performance.now() + 10000;
      while (true) {
        const loading = await page('Runtime.evaluate', { expression: loadingText });
        if (loading.exceptionDetails) throw new Error('Chrome could not check whether the page was still loading.');
        if (loading.result.value !== true) break;
        const remaining = loadingUntil - performance.now();
        if (remaining <= 0) throw new PageStillLoading('The page still showed “Loading…” after 10 seconds.');
        await pause(Math.min(100, remaining));
      }
      const painted = await page('Runtime.evaluate', { expression: 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))', awaitPromise: true });
      if (painted.exceptionDetails) throw new Error('Chrome could not wait for the page to paint.');
      if (navigating) {
        const heading = await page('Runtime.evaluate', { expression: "!!document.querySelector('h1')?.textContent.trim()" });
        if (heading.result.value === false) problems.push({ kind: 'heading', text: 'No page heading (h1) after loading' });
      }
      const measured = await page('Runtime.evaluate', { expression: LAYOUT_SCRIPT, returnByValue: true, silent: true });
      if (!measured.exceptionDetails && Array.isArray(measured.result?.value)) layout = measured.result.value;
      try {
        const masked = await page('Runtime.evaluate', { expression: MASK_SCRIPT });
        if (masked.exceptionDetails) throw new Error('Chrome could not mask changing times.');
        const { data } = await page('Page.captureScreenshot', { format: 'png' });
        return Buffer.from(data, 'base64');
      } finally {
        if (!controller.signal.aborted) {
          const unmasked = await page('Runtime.evaluate', { expression: UNMASK_SCRIPT });
          if (unmasked.exceptionDetails) throw new Error('Chrome could not remove the time masks.');
        }
      }
    },
    layout: () => layout,
    async press(expression: string): Promise<'pressed' | 'too-few' | 'no-button' | undefined> {
      const reply = await page('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      idleSince = performance.now();
      const until = idleSince + 5000;
      while (performance.now() < until && (inFlight.size || performance.now() - idleSince < 500)) {
        await pause(50);
      }
      const result = reply.result?.value;
      if (result === 'pressed' || result === 'too-few' || result === 'no-button') return result;
    },
    async speed(): Promise<Timing | undefined> {
      try {
        const reply = await page('Runtime.evaluate', { expression: SPEED_SCRIPT, awaitPromise: true, returnByValue: true });
        const timing = reply.result?.value;
        if (!reply.exceptionDetails && timing && [timing.frames, timing.longest_ms, timing.long_tasks].every(n => Number.isSafeInteger(n) && n >= 0))
          return { frames: timing.frames, longest_ms: timing.longest_ms, long_tasks: timing.long_tasks };
      } catch { controller.signal.throwIfAborted(); }
    },
    problems: () => problems.splice(0),
    async close() {
      try { if (!stopped) await call('Browser.close'); }
      catch (error) { if (error !== closed) throw error; }
      finally { shutdown(closed); await stopped; }
    },
  };
}
