import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ForemanStore } from '../src/core/index.ts';
import { createServer } from '../src/server/app.ts';
import { httpFetch, memoryAgent } from './http-fixture.ts';

import { demoPaths, pageActions, pageFiles } from '../src/ui/routes.js';

const ui = new URL('../src/ui/', import.meta.url);
const noop = () => {};
const voidTags = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));

// A small tree for the shell's HTML patches and initial event binding.
class Element extends EventTarget {
  children: Element[] = [];
  parentNode: Element | null = null;
  data = '';
  style = { setProperty: noop };
  attributes = new Map<string, string>();
  hidden = false;
  open = false;
  checked = false;
  selected = false;
  private inputValue: string | undefined;
  scrollHeight = 0;
  clientHeight = 0;
  offsetHeight = 0;
  localName: string;
  nodeType: number;
  constructor(localName: string, nodeType = 1) {
    super();
    this.localName = localName;
    this.nodeType = nodeType;
  }
  get nodeName() { return this.localName.toUpperCase(); }
  get ownerDocument() { return { createElement: (tag: string) => new Element(tag) }; }
  get childNodes() { return this.children; }
  get id() { return this.getAttribute('id') ?? ''; }
  set id(value) { this.setAttribute('id', value); }
  get className() { return this.getAttribute('class') ?? ''; }
  set className(value) { this.setAttribute('class', value); }
  get classList() {
    return {
      contains: (name: string) => this.className.split(/\s+/).includes(name),
      add: (...names: string[]) => { this.className = [this.className, ...names].join(' '); },
      remove: (...names: string[]) => { this.className = this.className.split(/\s+/).filter(name => !names.includes(name)).join(' '); },
      toggle: (name: string, on = !this.classList.contains(name)) => { this.classList[on ? 'add' : 'remove'](name); return on; },
    };
  }
  dataset = new Proxy({} as Record<string, string>, {
    get: (_, key: string) => this.getAttribute(this.dataAttribute(key)) ?? undefined,
    set: (_, key: string, value: string) => { this.setAttribute(this.dataAttribute(key), value); return true; },
  });
  private dataAttribute(key: string) { return 'data-' + key.replace(/[A-Z]/g, c => '-' + c.toLowerCase()); }
  get nextSibling(): Element | null { return this.parentNode?.children[this.parentNode.children.indexOf(this) + 1] ?? null; }
  get nextElementSibling() {
    const siblings = this.parentNode?.children ?? [];
    return siblings.slice(siblings.indexOf(this) + 1).find(node => node.nodeType === 1);
  }
  get isConnected(): boolean { return this.localName === 'document' || !!this.parentNode?.isConnected; }
  get firstElementChild() { return this.children.find(node => node.nodeType === 1); }
  get previousElementSibling() {
    const siblings = this.parentNode?.children ?? [];
    return siblings.slice(0, siblings.indexOf(this)).findLast(node => node.nodeType === 1);
  }
  get value(): string { return this.inputValue ?? (this.localName === 'select' ? this.selectedOptions[0]?.value ?? '' : this.defaultValue); }
  set value(value: string) { this.inputValue = value; }
  get valueAsNumber(): number { return this.value === '' ? NaN : Number(this.value); }
  set valueAsNumber(value: number) { this.value = String(value); }
  get selectedOptions() {
    const options = this.options;
    const selected = options.filter(option => option.selected);
    return selected.length ? selected : options.slice(0, 1);
  }
  get options() { return this.querySelectorAll('option'); }
  get defaultSelected() { return this.hasAttribute('selected'); }
  get defaultChecked() { return this.hasAttribute('checked'); }
  get defaultValue() { return this.getAttribute('value') ?? ''; }
  get type() { return this.getAttribute('type') ?? ''; }
  get textContent(): string { return this.nodeType === 3 ? this.data : this.children.map(node => node.textContent).join(''); }
  set textContent(value) { const text = new Element('#text', 3); text.data = String(value); this.replaceChildren(text); }
  get innerHTML(): string {
    return this.children.map(node => node.nodeType === 3 ? node.data : `<${node.localName}>${node.innerHTML}</${node.localName}>`).join('');
  }
  set innerHTML(html) {
    this.replaceChildren();
    const stack: Element[] = [this];
    for (const [token] of html.matchAll(/<!--[\s\S]*?-->|<![^>]*>|<\/?[a-z][\w-]*(?:"[^"]*"|'[^']*'|[^'">])*>|[^<]+|</gi)) {
      if (token.startsWith('<!')) continue;
      const tag = /^<(\/?)([\w-]+)/.exec(token);
      if (!tag) {
        const text = new Element('#text', 3); text.data = token; stack.at(-1)!.append(text);
      } else if (tag[1]) {
        const index = stack.findLastIndex(node => node.localName === tag[2]);
        if (index > 0) stack.length = index;
      } else {
        const node = new Element(tag[2]);
        for (const [, key, double, single, bare] of token.slice(tag[0].length, -1).matchAll(/([^\s=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+)))?/g))
          node.setAttribute(key, double ?? single ?? bare ?? '');
        node.checked = node.defaultChecked;
        node.selected = node.defaultSelected;
        node.open = node.hasAttribute('open');
        node.hidden = node.hasAttribute('hidden');
        stack.at(-1)!.append(node);
        if (!voidTags.has(tag[2])) stack.push(node);
      }
    }
  }
  get content() { return this; } // template fragment consumed by patch()
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  getAttributeNames() { return [...this.attributes.keys()]; }
  hasAttribute(name: string) { return this.attributes.has(name); }
  setAttribute(name: string, value: unknown) { this.attributes.set(name, String(value)); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  toggleAttribute(name: string, force?: boolean) {
    const on = force ?? !this.attributes.has(name);
    if (on) this.attributes.set(name, ''); else this.attributes.delete(name);
    return on;
  }
  matches(selector: string): boolean {
    return this.nodeType === 1 && selector.split(',').some(part => {
      let simple = part.trim();
      if (simple.endsWith(':checked')) {
        if (!this.checked) return false;
        simple = simple.slice(0, -8);
      }
      const descendant = /^([^\s[\]]+)\s+(.+)$/.exec(simple);
      if (descendant) return this.matches(descendant[2]) && !!this.parentNode?.closest(descendant[1]);
      const tokens = simple.match(/\[[^\]]+\]|[.#]?[\w-]+/g) ?? [];
      if (!tokens.length || tokens.join('') !== simple) return false;
      return tokens.every(token => {
        if (token.startsWith('#')) return this.id === token.slice(1);
        if (token.startsWith('.')) return this.classList.contains(token.slice(1));
        if (token.startsWith('[')) {
          const [, key, operator, value] = /^\[([\w-]+)(?:([\^$]?=)["']?([^"']*)["']?)?\]$/.exec(token) ?? [];
          const attr = this.getAttribute(key);
          return attr !== null && (!operator || (operator === '^=' ? attr.startsWith(value) : operator === '$=' ? attr.endsWith(value) : attr === value));
        }
        return this.localName === token;
      });
    });
  }
  querySelectorAll(selector: string): Element[] {
    return this.children.flatMap(node => [...(node.matches(selector) ? [node] : []), ...node.querySelectorAll(selector)]);
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] ?? null; }
  closest(selector: string): Element | null { return this.matches(selector) ? this : this.parentNode?.closest(selector) ?? null; }
  contains(node: Element | null): boolean { return !!node && (node === this || this.contains(node.parentNode)); }
  insertBefore(node: Element, before: Element | null) {
    node.remove();
    node.parentNode = this;
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, node);
  }
  append(...nodes: Element[]) { for (const node of nodes) this.insertBefore(node, null); }
  replaceChildren(...nodes: Element[]) { for (const node of [...this.children]) node.remove(); this.append(...nodes); }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
    this.parentNode = null;
  }
  before(node: Element) { this.parentNode?.insertBefore(node, this); }
  after(node: Element) { this.parentNode?.insertBefore(node, this.nextSibling); }
  add(node: Element) { this.append(node); }
  insertAdjacentHTML(position: 'beforebegin' | 'beforeend', html: string) {
    const fragment = new Element('template');
    fragment.innerHTML = html;
    for (const node of [...fragment.children]) {
      if (position === 'beforebegin') this.before(node);
      else this.append(node);
    }
  }
  focus = noop;
  getBoundingClientRect() { return { top: 0, bottom: 0, width: 0, height: 0 }; }
  getContext() {
    return {
      fillStyle: '#000000', fillRect: noop, createRadialGradient: () => ({ addColorStop: noop }),
      setTransform: noop, clearRect: noop, beginPath: noop, closePath: noop, moveTo: noop,
      lineTo: noop, quadraticCurveTo: noop, arc: noop, roundRect: noop, fill: noop,
      stroke: noop, setLineDash: noop, fillText: noop, measureText: (text: string) => ({ width: text.length * 7 }),
    };
  }
}

let demoDir: string | undefined;
// Allow 45 seconds for setup before the 15-second page test starts.
before(async t => {
  const dir = demoDir = await mkdtemp(join(tmpdir(), 'foreman-ui-smoke-'));
  await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../scripts/demo-data.ts', import.meta.url)), dir], {
    env: { ...process.env, FOREMAN_DATA: dir, FOREMAN_CACHE: join(dir, 'cache'), FOREMAN_DEMO_SIZE: 'small', FOREMAN_WORKER: 'off' },
    signal: AbortSignal.any([t.signal, AbortSignal.timeout(45_000)]),
  });
});
after(async () => { if (demoDir) await rm(demoDir, { recursive: true, force: true }); });

test('every UI page opens with demo data', { timeout: 15_000 }, async t => {
  const dir = demoDir!;
  const store = await ForemanStore.open(dir, { watch: false });
  for (const project of await store.listProjects())
    await store.writeProject({ ...project, repo: join(dir, project.id), shared_rules: '' });
  const server = createServer(store, { workerEnabled: false, models: { codex: '/usr/bin/false', claude: '/usr/bin/false' },
    loginItem: { home: dir, checkout: dir, launchctl: '/usr/bin/false' } });
  const agent = memoryAgent(server);
  t.after(async () => {
    agent.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  });
  const fetch = httpFetch(agent);
  const pending = new Set<Promise<Response>>();
  const requests: string[] = [];
  let allowStartSelection = false;
  const frames = new Map<number, (time: number) => void>();
  let frameId = 0;

  const document = new Element('document');
  document.innerHTML = await readFile(new URL('index.html', ui), 'utf8');
  const root = document.querySelector('html')!;
  const body = document.querySelector('body')!;
  const view = document.querySelector('#view')!;
  const origin = 'http://127.0.0.1:14317';
  const location = new URL('/', origin);
  const storage = { getItem: () => null, setItem: noop, removeItem: noop };
  class Observer { observe = noop; disconnect = noop; }
  const globals = {
    document: Object.assign(document, { body, documentElement: root, activeElement: null, hidden: false, title: '',
      getElementById: (id: string) => document.querySelector('#' + id), createElement: (tag: string) => new Element(tag) }),
    location, history: {
      pushState: (_state: unknown, _title: string, path: string) => { location.href = new URL(path, origin).href; },
      replaceState: noop,
    }, localStorage: storage, sessionStorage: storage,
    window: { addEventListener: noop, removeEventListener: noop, getSelection: () => null },
    addEventListener: noop, removeEventListener: noop, scrollY: 0, scrollTo: noop,
    ResizeObserver: Observer, MutationObserver: Observer, IntersectionObserver: Observer,
    EventSource: class { addEventListener = noop; }, HTMLElement: Element, customElements: { get: () => undefined, define: noop },
    requestAnimationFrame: (callback: (time: number) => void) => { frames.set(++frameId, callback); return frameId; },
    cancelAnimationFrame: (id: number) => { frames.delete(id); },
    matchMedia: () => ({ matches: true, addEventListener: noop }),
    getComputedStyle: () => ({ getPropertyValue: () => '#000000' }),
    Option: class extends Element { constructor(label: string, value: string) { super('option'); this.textContent = label; this.value = value; } },
    fetch: (path: string, options?: Parameters<typeof fetch>[1]) => {
      const url = new URL(path, origin);
      assert.equal(url.origin, origin);
      if (!allowStartSelection || options?.method !== 'POST' || !url.pathname.endsWith('/start-selection'))
        assert.equal(options?.method ?? 'GET', 'GET', 'page opens should only read demo data');
      requests.push(url.pathname);
      const request = fetch(url.href, options).then(async response => {
        // Drain the response before tracking it as complete so background mounts can settle.
        return new Response(await response.text(), { status: response.status, headers: response.headers });
      });
      pending.add(request);
      void request.then(() => pending.delete(request), () => pending.delete(request));
      return request;
    },
  };
  // These browser globals exist only in the isolated Node test file.
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => { if (original) Object.defineProperty(globalThis, key, original); else Reflect.deleteProperty(globalThis, key); });
  }

  const shell = await import('../src/ui/app.js');
  await shell.started;
  assert.doesNotMatch(view.textContent, /Reload the page to try again/);
  const task = (await store.listTasks()).find(task => task.project === 'field-guide' && task.state === 'planning');
  assert.ok(task, 'demo data includes a Field Guide task');
  const paths = demoPaths({ project: task.project, task: task.id }), project = paths.project;
  await store.updateTask(task.id, current => ({ ...current, page_check: {
    at: new Date().toISOString(), pages: ['graph'], screenshots: [{ page: 'graph', path: paths.graph, side: 'before', name: 'page-graph-1280-before.png' }],
    notes: ['Page check could not run: the browser stopped.'], incomplete: true, unchecked: ['graph'], own_screen: false, would_block: [], verdicts: {},
  } }));
  const modules = new Map<string, { load: Function }>();
  const registeredPages = new Map(Object.entries(pageFiles));
  for (const file of (await readdir(ui)).filter(file => /^page-.*\.js$/.test(file))) {
    if (file !== 'page-missing.js') assert.ok(registeredPages.has('src/ui/' + file), 'Map ' + file + ' to a page check');
    const exports = await import(new URL(file, ui).href);
    // A page module exports one object with load(); its export name is its route name.
    // Files that only hold a part of a page (models, merge review) export no such object.
    const found = Object.entries(exports).find(([, value]) => !!value && typeof (value as { load?: unknown }).load === 'function') as [string, { load: Function }] | undefined;
    if (!found || found[0] === 'missing') continue; // "missing" is shown for unknown addresses and has no route.
    const name = found[0] === 'projectSettings' ? 'projectEdit' : found[0];
    assert.equal(registeredPages.get('src/ui/' + file), name);
    const path = paths[name];
    const route = path && shell.routes.find(([pattern, routeName]) => routeName === name && pattern.test(new URL(path, origin).pathname));
    assert.ok(route && path, `Provide a demo URL for ${file}`);
    modules.set(name, found[1]);
  }

  async function open(path: string) {
    requests.length = 0;
    location.href = origin + path;
    await shell.render();
    do {
      await Promise.all(pending);
      await setImmediate();
    } while (pending.size);
    assert.doesNotMatch(view.textContent, /Reload the page to try again/);
    assert.ok(view.querySelector('h1'), 'expected a rendered page heading');
    assert.doesNotMatch(view.textContent, /That page doesn't exist/);
  }

  for (const [route, name] of shell.routes) {
    await t.test(`opens ${name}`, async subtest => {
      assert.ok(paths[name] && route.test(new URL(paths[name], origin).pathname), `Provide a demo URL for ${name}`);
      const page = modules.get(name);
      const load = page && subtest.mock.method(page, 'load');
      await open(paths[name]);
      // The board opened once at start-up, and the router keeps the load function it imported then,
      // so a later mock on the module is not seen for it. Its heading is still checked by open().
      if (load && name !== 'home') assert.equal(load.mock.callCount(), 1, 'the discovered page module loaded through the router');
      if (name === 'projectEdit') {
        assert.ok(view.querySelector('#j-save'), 'Jira connection settings are available');
        assert.ok(view.querySelector('#pf-jira-tickets')!.hidden);
        assert.ok(!requests.some(path => /\/jira\/(projects|options)$/.test(path)), 'Jira choices require a connection');
      }
      if (name === 'task') {
        const card = view.querySelector('#page-check')!;
        assert.match(card.textContent, /Speed, error and action findings are on trial\. They do not stop the task\./);
        assert.match(card.textContent, /Page check could not run.*Pages still to check in Try it: graph/s);
        assert.equal(card.querySelector('img')!.getAttribute('src'), `/api/tasks/${task.id}/attachments/page-graph-1280-before.png`);
      }
      if (name === 'usage') {
        assert.ok(requests.includes('/api/usage'));
        assert.match(view.querySelector('#usage-body')!.textContent, /Test minutes per task/);
      }
      if (name === 'machine') {
        assert.ok(requests.includes('/api/machine/page'));
        assert.match(view.querySelector('#machine-body')!.textContent, /Last 24 hours/);
        assert.equal(document.querySelector('#machine-meter')!.getAttribute('aria-current'), 'page');
      }
      if (name === 'tickets') {
        assert.equal(location.pathname, paths.tickets);
        assert.equal(view.querySelector('h1')!.textContent, 'Backlog and Jira');
        assert.match(view.querySelector('#queue-tabs')!.textContent, /Backlog .*From Jira/s);
        assert.ok(view.querySelector('#queue-find'));
        const jiraTab = view.querySelector('[data-queue-tab="jira"]') as Element & { onclick: () => void };
        jiraTab.onclick();
        assert.equal(jiraTab.getAttribute('aria-pressed'), 'true');
        assert.match(view.querySelector('#queue-rows')!.textContent, /Connect Jira/);
      }
      if (name === 'task') assert.equal(view.querySelector('h1')!.textContent, task.title);
      if (name === 'search') assert.match(view.textContent, /matching passages? shown/);
      if (name === 'projectChat') assert.ok(view.querySelector('.chat-form'));
      if (name === 'settings') assert.match(view.querySelector('#kind-models')!.textContent, /Models by kind of task/);
      if (name === 'graph') assert.doesNotMatch(view.querySelector('[data-status]')!.textContent, /Loading the map|Could not load the map/);
    });
  }

  await t.test('Start these starts two selected backlog tasks through the server', async () => {
    const action = pageActions.tickets;
    const picked = await Promise.all(Array.from({ length: action.count }, (_, i) =>
      store.createTask(task.project, { title: `Check label ${i + 1}`, request: 'Check the label.', backlog: true })));
    await open(paths.tickets);
    const boxes = view.querySelectorAll(action.pick).slice(0, action.count) as (Element & { onchange: () => void })[];
    assert.equal(boxes.length, action.count);
    for (const checkbox of boxes) {
      checkbox.checked = true;
      checkbox.onchange();
    }
    const button = view.querySelector(action.press);
    assert.equal(button?.textContent, action.label);
    assert.ok(button && !button.hasAttribute('disabled'));
    const form = button.closest('form') as Element & { onsubmit: (event: Event) => Promise<void> };
    assert.ok(form, 'expected the start form');
    allowStartSelection = true;
    try {
      await form.onsubmit(new Event('submit', { cancelable: true }));
      assert.ok(requests.includes('/api/projects/field-guide/start-selection'));
      assert.equal(view.querySelector('#queue-message')!.textContent, `Started ${action.count} ${action.count === 1 ? 'task' : 'tasks'}.`);
      for (const item of picked) assert.ok(!(await store.getTask(item.id)).backlog);
    } finally {
      allowStartSelection = false;
    }
  });

  await t.test('release page with a feature link puts the feature build first', async subtest => {
    const path = '/p/ibird-react/release', branch = 'feature/species-navigation';
    const endpoint = '/api/projects/ibird-react/release';
    const cuts: { feature?: string; notes?: string }[] = [], notes: { feature?: string }[] = [];
    const fetchPage = globalThis.fetch;
    let releasePatch: ((data: any) => object) | undefined = data => ({ ...data, notes_file: 'notes.json' });
    subtest.mock.method(globalThis, 'fetch', (url: string, options?: RequestInit) => {
      if (url.startsWith('/api/projects/ibird-react/base-try')) return Promise.resolve(Response.json({ targets: ['iPhone'], branch: 'main' }));
      if (url === endpoint + '/checks') return Promise.resolve(Response.json({ checks: [] }));
      if (options?.method === 'POST' && [endpoint, endpoint + '/notes'].includes(url)) {
        const body = JSON.parse(String(options.body));
        (url.endsWith('/notes') ? notes : cuts).push(body);
        return Promise.resolve(Response.json({ notes: '- Try the species list (BIRD-23).', left_out: [] }));
      }
      if (url === endpoint && releasePatch) {
        const patch = releasePatch;
        return fetchPage(url, options).then(async response => Response.json(patch(await response.json())));
      }
      return fetchPage(url, options);
    });
    function paintFrame() {
      for (const [id, callback] of [...frames]) { frames.delete(id); callback(performance.now()); }
    }
    await open(path + '?feature=' + encodeURIComponent(branch));
    paintFrame();
    const feature = view.querySelector('#feature-builds')!;
    assert.equal(view.querySelector('.card')?.id, 'feature-builds');
    assert.equal(feature.querySelector('h2')?.textContent, 'Species navigation');
    assert.equal(feature.nextElementSibling?.textContent, 'Or cut a build from main');
    const foot = view.querySelector('#rel')!.parentNode!.children.findLast(node => node.nodeType === 1);
    const tryLabel = foot?.querySelector('[data-base-try]')?.textContent;
    assert.equal(feature.querySelector('button.primary')?.textContent, 'Cut build 240 from ' + branch);
    assert.equal(view.querySelectorAll('button.primary').length, 1);
    assert.ok(notes.some(note => note.feature === branch));
    const baseButton = () => view.querySelector('[data-release-start]')!;
    assert.equal(baseButton().textContent, 'Cut build 240 from main');
    assert.ok(!baseButton().hasAttribute('disabled'));
    const page = shell.current;
    assert.ok('releaseClick' in page && typeof page.releaseClick === 'function');
    page.releaseClick(baseButton(), page);
    paintFrame();
    assert.equal(cuts.length, 0);
    assert.match(view.textContent, /This cuts from main, not from Species navigation\./);
    assert.equal(baseButton().textContent, 'Cut from main anyway');
    const editor = view.querySelector('#rel-notes')!;
    assert.equal(editor.closest('details'), null);
    const checks = editor.closest('#release-notes')?.nextElementSibling;
    assert.ok(checks?.querySelector('[data-release-check]'));
    assert.equal(checks?.nextElementSibling, baseButton().parentNode);
    await subtest.test('Release previews normalized notes and keeps closed raw JSON synchronized after edits', () => {
      const preview = view.querySelector('#rel-preview')!;
      const raw = view.querySelector('#rel-notes-file')!;
      assert.equal(raw.open, false);
      assert.equal(preview.textContent, 'Try the species list.');
      editor.value = '- Open photos (BIRD-42)\n- Browse species';
      (editor as Element & { oninput: () => void }).oninput();
      assert.equal(preview.textContent, 'Open photos.\n\nBrowse species.');
      assert.deepEqual(JSON.parse(raw.querySelector('code')!.textContent).notes, ['Open photos.', 'Browse species.']);
      assert.equal(raw.open, false);
    });
    editor.value = 'Try <photos> in the species list.';
    (editor as Element & { oninput: () => void }).oninput();
    page.releaseClick(baseButton(), page);
    assert.equal(cuts.length, 1);
    assert.equal(cuts[0].notes, editor.value);
    assert.ok(!Object.hasOwn(cuts[0], 'feature'));
    await setImmediate();
    await open(path);
    assert.equal(view.querySelector('button.primary'), baseButton());
    assert.equal(baseButton().textContent, 'Cut build 240 from main');
    assert.match(view.textContent, /Cut build 240 from main.*Feature builds/s);
    assert.match(view.textContent, /Build 239 went out from main with 0 tasks\./);

    releasePatch = data => ({ ...data, state: { ...data.state, carried: ['a', 'b'], tasks: ['a', 'b', 'c'], skipped: [] } });
    await open(path + '?feature=' + encodeURIComponent(branch));
    paintFrame();
    const finished = view.querySelector('#rel')!.textContent;
    assert.ok(!baseButton().hasAttribute('disabled'));
    releasePatch = data => ({ ...data, feature_progress: data.progress,
      feature_state: { running: true, build: '240', branch, tasks: [], command_started: '2026-12-08', output: 'Building' } });
    const activeRelease = shell.current;
    assert.ok('refresh' in activeRelease && typeof activeRelease.refresh === 'function');
    await activeRelease.refresh();
    paintFrame();
    const base = view.querySelectorAll('#rel .card').find(card =>
      /tasks? (in this release|ready to go out)/.test(card.querySelector('.sec-head .n')?.textContent ?? ''))!.textContent;
    const baseRelease = view.querySelector('#rel')!.textContent;
    const runningFeature = view.querySelector('#feature-builds')!;
    assert.ok(runningFeature.querySelector('.release-steps'));
    assert.ok(runningFeature.querySelector('[data-release-stop]'));
    assert.ok(runningFeature.querySelector('#release-log'));
    const baseDisabled = baseButton()?.hasAttribute('disabled');
    assert.equal(view.querySelector('#last-build'), null);
    releasePatch = data => ({ ...data, state: { running: true, build: '240', tasks: [],
      output: 'Needs more of the Mac than is free', notes: cuts[0].notes } });
    await activeRelease.refresh();
    paintFrame();
    const stop = view.querySelector('#rel [data-release-stop]')!;
    assert.equal(stop.textContent, 'Stop release');
    assert.ok(!stop.hasAttribute('disabled'));
    assert.equal(stop.closest('details'), null);
    assert.equal(view.querySelector('#rel .state')?.textContent, 'Building');
    assert.equal(view.querySelector('#last-build'), null);
    const tail = view.querySelector('[data-log="release-tail"]')!;
    assert.match(tail.textContent, /Needs more of the Mac/);
    assert.equal(tail.closest('details'), null);
    assert.equal(view.querySelector('#rel-notes'), null);
    assert.equal(view.querySelector('#rel .source-text')?.textContent, 'Try &lt;photos&gt; in the species list.');
    releasePatch = data => ({ ...data, state: { running: false, ok: false, tasks: [], output: 'Tests failed' } });
    await activeRelease.refresh();
    paintFrame();
    assert.equal(view.querySelector('#rel .tone-bad')?.textContent, 'Last build failed');
    assert.equal(view.querySelector('#last-build'), null);
    assert.equal(view.querySelector('[data-release-ask]')?.textContent, 'Ask an agent what went wrong');
    assert.equal(view.querySelector('[data-release-ask]')!.closest('details'), null);
    releasePatch = undefined;
    await open(path);
    assert.equal(view.querySelector('#last-build')?.open, false);
    assert.match(baseRelease, /Wait for the Species navigation build to finish\. Then you can cut from main\./);
    assert.deepEqual({
      tryCardAtFoot: tryLabel?.startsWith('Try main as it is now') ?? false,
      showsCarriedCount: /Build 239 went out from main with 2 tasks\./.test(finished),
      showsBaseReadyCount: /tasks? ready to go out/.test(base),
      showsFeatureRunInBase: /Cutting build|in this release/.test(base),
      baseCutDisabled: baseDisabled,
    }, { tryCardAtFoot: true, showsCarriedCount: true, showsBaseReadyCount: true, showsFeatureRunInBase: false, baseCutDisabled: true });
  });

  await t.test('a late feature review does not redirect after leaving Finish feature', async subtest => {
    const { promise: requested, resolve: markRequested } = Promise.withResolvers<void>();
    const { promise: response, resolve: respond } = Promise.withResolvers<Response>();
    const fetchPage = globalThis.fetch;
    subtest.mock.method(globalThis, 'fetch', (path: string, options?: RequestInit) => {
      if (new URL(path, origin).pathname.endsWith('/features/review')) {
        markRequested();
        return response;
      }
      return fetchPage(path, options);
    });
    location.href = origin + paths.featureFinish;
    const loading = shell.render();
    await Promise.race([requested, loading]);
    assert.match(view.textContent, /Loading the feature/);
    await open(project);
    const heading = view.querySelector('h1')!.textContent;
    respond(Response.json({ review: { finish: task.id } }));
    await loading;
    assert.equal(location.pathname, project);
    assert.equal(view.querySelector('h1')!.textContent, heading);
  });

  await t.test('Project shows the release and feature cards above compact owner rows', async () => {
    await open('/p/ibird-react');
    assert.ok(view.querySelector('#c-extra')!.hasAttribute('hidden'));
    assert.deepEqual(view.querySelectorAll('#p-tools a').map(a => a.textContent), ['Tasks', 'Backlog and Jira', 'Chat', 'Notes', 'Context', 'Graph', 'Usage', 'Settings']);
    const releaseCard = view.querySelector('#p-release')!;
    // The background release response queues a repaint after the initial render.
    for (const id of [...frames.keys()]) {
      const callback = frames.get(id);
      frames.delete(id);
      callback?.(performance.now());
    }
    assert.match(releaseCard.textContent, /Build 240, 1 task ready to go out/);
    assert.match(releaseCard.textContent, /Cut build 240/);
    assert.deepEqual(
      releaseCard.querySelectorAll('[data-state]').map(segment => segment.getAttribute('title')?.split(', ')[0]),
      ['Checks', 'Run the release command', 'Out'],
    );
    const featureCard = view.querySelector('#feature-list [data-key="feature/species-navigation"]')!;
    assert.match(featureCard.textContent, /Species navigation/);
    assert.match(featureCard.textContent, /3 stories/);
    assert.equal(featureCard.querySelectorAll('[data-state]').length, 3);
    assert.ok(view.querySelector('#c-feature [value="feature/species-navigation"]'));
    assert.match(featureCard.textContent, /Finish feature.*Try the feature/s);
    assert.deepEqual(featureCard.querySelectorAll('button.primary').map(button => button.textContent), ['Try the feature']);
    assert.ok(featureCard.querySelector('button.danger[value="abandon"]'));
    assert.ok(releaseCard.querySelector('a.board-primary'));
    assert.match(view.textContent, /Needs you.*In motion.*Cut build 240.*Try the feature.*New feature.*Open Backlog and Jira/s);
  });

  await t.test('Usage replaces protected results together after a filter change', async subtest => {
    const fetchPage = globalThis.fetch;
    let initialFrom: string | null;
    subtest.mock.method(globalThis, 'fetch', (path: string, options?: RequestInit) => {
      const url = new URL(path, origin);
      if (url.pathname === '/api/usage') {
        const from = url.searchParams.get('from');
        initialFrom ??= from;
        const runs = url.searchParams.has('project') ? 3 : from === initialFrom ? 5 : 2;
        return fetchPage(path, options).then(async response => Response.json({
          ...(await response.json() as Record<string, unknown>),
          metrics: {
            cache: [{ agent: 'claude', step: 'code', rate: runs / 10, first: runs / 100, low: false }],
            runs: { median: runs, p90: runs, above15: [] },
          },
        }));
      }
      if (url.pathname !== '/api/insights') return fetchPage(path, options);
      return fetchPage(path, options).then(async response => {
        const data = await response.json() as { headlines: { previous: { rework_share: number }; rework_share: number } };
        const share = url.searchParams.has('project') ? 0.3 : url.searchParams.get('days') === '7' ? 0.2 : 0.1;
        Object.assign(data.headlines, { rework_share: share, previous: { ...data.headlines.previous, rework_share: 0.1 } });
        return Response.json(data);
      });
    });
    await open('/usage');
    const cards = () => view.querySelector('#usage-headlines dl')!.children;
    const rework = cards()[2];
    const readings = (runs: number) => {
      const text = view.querySelector('#usage-readings')!.textContent;
      assert.match(text, new RegExp(`Cache hit rate by provider and step.*${runs * 10}%.*Cache on new sessions.*${runs}%`, 's'));
      assert.match(view.querySelector('[data-key="runs-per-task"]')!.textContent, new RegExp(`Median${runs}.*90th percentile${runs}`, 's'));
    };
    readings(5);
    assert.match(rework.textContent, /10%.*previous 14 days/s);
    subtest.mock.method(globals.window, 'getSelection', () => ({
      rangeCount: 1, isCollapsed: false,
      getRangeAt: () => ({ commonAncestorContainer: rework, intersectsNode: (node: Element) => node.contains(rework) }),
    }));
    // The card can remain selected in the browser while a filter is changed.
    async function change(control: Element, event: string, value: string) {
      control.dispatchEvent(new Event(event));
      assert.equal(view.querySelector('#usage-results')?.hidden, false, 'old results stay visible during the request');
      do {
        await Promise.all(pending);
        await setImmediate();
      } while (pending.size);
      assert.equal(view.querySelector('#usage-results')?.hidden, false);
      assert.equal(cards()[2], rework, 'update the existing card in place');
      assert.equal(rework.querySelector('dd')?.textContent, value);
      assert.match(rework.textContent, /previous 7 days/);
      for (const card of cards()) assert.doesNotMatch(card.textContent, /previous 14 days/);
    }
    await change(view.querySelector('[data-usage-period="7"]')!, 'click', '20%');
    readings(2);
    const projectFilter = view.querySelector('#u-p')!;
    projectFilter.value = 'field-guide';
    await change(projectFilter, 'change', '30%');
    readings(3);
  });

  await t.test('a broken Usage paint fails the page-open check', async subtest => {
    const { usage } = await import('../src/ui/page-usage.js');
    subtest.mock.method(usage, 'paint', function (this: { paintBreakdown: () => void }) { this.paintBreakdown(); });
    await assert.rejects(open('/usage'), /Reload the page to try again/);
    assert.match(view.textContent, /paintBreakdown is not a function/);
  });
});
