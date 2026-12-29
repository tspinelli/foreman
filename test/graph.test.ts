import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { posix } from 'node:path';
test('Graph keeps idle canvas work constant for 400 visible items and stops after input or when showing 1,500 files', async () => {
  const tasks = Array.from({ length: 300 }, (_, n) => ({
    id: `task:${n}`, kind: 'task', label: `Task ${n}`, state: n === 0 ? 'running' : n === 1 ? 'waiting' : 'done',
    category: 'ui', reviewRounds: 2, extraReviewRounds: 1,
  }));
  const notes = Array.from({ length: 100 }, (_, n) => ({ id: `note:${n}`, kind: 'note', label: `Note ${n}` }));
  const folderAreas = ['src/ui', ...Array(7).fill('app'), 'src/ui', ...Array(4).fill('components'),
    ...Array(3).fill('src/core'), ...Array(2).fill('src/server'), 'docs', 'tools'];
  const files = Array.from({ length: 1500 }, (_, n) => {
    const folder = n % folderAreas.length;
    const label = `${folderAreas[folder]}/folder-${folder}/file-${n}.js`;
    return { id: `file:${label}`, kind: 'file', label };
  });
  const data = {
    nodes: [...tasks, ...notes, ...files],
    edges: [
      ...files.map((file, n) => ({ from: tasks[n === 1 ? 0 : n % 300].id, to: file.id, why: 'Changed this file' })),
      ...tasks.map((task, n) => ({ from: task.id, to: notes[n % 100].id, why: 'Mentions this item' })),
    ],
  };
  const { groupGraphFiles, groupedGraphSize } = await import('../src/ui/graph-folders.js');
  const grouped = groupGraphFiles(data, null);
  assert.equal(grouped.nodes.length, 420);
  assert.equal(grouped.nodes.reduce((total, node) => total + (node.fileCount ?? 0), 0), 1500);
  const groupedChanges = new Set(grouped.edges.filter(edge => edge.why === 'Changed this file')
    .map(edge => `${edge.from} → ${edge.to}`));
  for (const edge of data.edges.filter(edge => edge.why === 'Changed this file')) {
    const expected = `${edge.from} → folder:${posix.dirname(edge.to.slice(5))}`;
    assert.ok(groupedChanges.has(expected), expected);
  }
  assert.equal(groupGraphFiles(data, 'folder:src/ui/folder-0').nodes.filter(node => node.id.startsWith('file:')).length, 75);

  // Run the real render loop with virtual frames and timers. Wrap the simulation
  // entry in the test so the count does not depend on drawing or machine speed.
  const { runInNewContext } = await import('node:vm');
  const source = await readFile(new URL('../src/ui/graph.js', import.meta.url), 'utf8');
  let now = 0, sequence = 0, steps = 0, draws = 0;
  const frames = new Map<number, (time: number) => void>();
  const timers = new Map<number, { run: () => void; at: number }>();
  let paintCalls = 0, idle = false, saved: string | null = null;
  const idleDraws: number[] = [];
  const context = new Proxy({
    clearRect() { draws++; paintCalls = 0; },
    measureText(label: string) { return { width: label.length * 8 }; },
    fill() { paintCalls++; },
    stroke() { paintCalls++; },
    fillText() { paintCalls++; },
  }, { get(target, prop) { return Reflect.get(target, prop) ?? (() => {}); } });
  class Element {
    isConnected = true;
    textContent = '';
    elements = new Map<string, Element>();
    listeners = new Map<string, (event: any) => void>();
    style = {};
    innerHTML = '';
    classList = { toggle(name: string, on: boolean) {
      if (name === 'graph-is-idle') { idle = on; if (idle) idleDraws.push(paintCalls); }
    } };
    append() {}
    remove() {}
    querySelector(selector: string) {
      if (!this.elements.has(selector)) this.elements.set(selector, new Element());
      return this.elements.get(selector)!;
    }
    querySelectorAll() { return []; }
    getContext() { return context; }
    getBoundingClientRect() { return { width: 900, height: 560 }; }
    addEventListener(name: string, run: (event: any) => void) { this.listeners.set(name, run); }
    contains() { return false; }
    setAttribute() {}
    replaceChildren() {}
    focus() {}
  }
  class Observer { observe() {} disconnect() {} }
  const host = new Element();
  const motion = Object.assign(new Element(), { matches: false });
  const document = Object.assign(new Element(), { hidden: false, documentElement: new Element(), createElement: () => new Element() });
  const mount = runInNewContext(source
    .replace(/^import .*\n/, '')
    .replace('export function mountGraph', 'function mountGraph')
    .replace('function simulate() {', 'function simulate() { countStep();') + '\nmountGraph;', {
    groupedGraphSize, groupGraphFiles, AbortController, document, window: new Element(),
    MutationObserver: Observer, IntersectionObserver: Observer, ResizeObserver: Observer,
    performance: { now: () => now }, countStep: () => steps++,
    matchMedia: (query: string) => query.includes('reduced-motion') ? motion : new Element(), getComputedStyle: () => ({ getPropertyValue: () => '#123456', color: '#123456' }),
    localStorage: { getItem: () => saved, setItem(_key: string, value: string) { saved = value; } },
    requestAnimationFrame(run: (time: number) => void) { frames.set(++sequence, run); return sequence; },
    cancelAnimationFrame: (id: number) => frames.delete(id),
    setTimeout(run: () => void, delay: number) { timers.set(++sequence, { run, at: now + delay }); return sequence; },
    clearTimeout: (id: number) => timers.delete(id),
  });
  function advance(ms: number) {
    const until = now + ms;
    while (now < until) {
      now = Math.min(now + 16, until);
      for (const [id, timer] of timers) if (timer.at <= now) { timers.delete(id); timer.run(); }
      const pending = [...frames.values()]; frames.clear();
      for (const render of pending) render(now);
    }
  }
  let requests = 0;
  const graph = mount(host, { project: 'demo', api: async () => { requests++; return data; } });
  try {
    await graph.reload();
    assert.equal(requests, 1);
    await Promise.all([graph.reload(), graph.reload(true), graph.reload(true)]);
    assert.equal(requests, 3);
    const root = host.querySelector('.project-graph');
    const status = root.querySelector('[data-status]');
    assert.match(status.textContent, /^400 of 400 items, 300 connections/);
    const legend = root.querySelector('[data-task-legend]');
    assert.deepEqual([...legend.innerHTML.matchAll(/>([^<]+)<\/span>/g)].map(match => match[1]),
      ['app', 'components', 'core', 'server', 'ui', 'Other']);
    advance(3900);
    assert.ok(steps > 0 && draws > 0);
    // Layout cooling can outlast the inactivity delay. Sample at the first idle draw.
    while (!idle && now < 6000) advance(Math.min(16, 6000 - now));
    assert.ok(idle, 'the graph starts idle drawing after the layout settles');
    const settledSteps = steps;
    advance(6000 - now);
    assert.equal(steps, settledSteps);
    assert.ok(idleDraws.length > 10);
    assert.equal(new Set(idleDraws).size, 1, 'every idle redraw has the same number of canvas paint calls');
    assert.ok(idleDraws[0] >= 1100 && idleDraws[0] <= 1902, `idle paint calls: ${idleDraws[0]}`);

    root.listeners.get('pointermove')!({});
    const afterInput = idleDraws.length;
    advance(16);
    assert.equal(idle, false);
    assert.equal(frames.size, 0);
    advance(3900);
    assert.equal(idleDraws.length, afterInput);
    advance(200);
    assert.ok(idleDraws.length > afterInput);

    motion.matches = true;
    motion.listeners.get('change')!({});
    advance(16);
    assert.equal(idle, false);
    const reducedDraws = draws;
    advance(4200);
    assert.equal(draws, reducedDraws);
    motion.matches = false;
    motion.listeners.get('change')!({});
    advance(4200);
    assert.equal(idle, true);

    document.hidden = true;
    document.listeners.get('visibilitychange')!({});
    const hiddenDraws = draws;
    advance(5000);
    assert.equal(draws, hiddenDraws);
    document.hidden = false;
    document.listeners.get('visibilitychange')!({});

    root.querySelector('[data-colour]').listeners.get('change')!({ target: { value: 'Trouble' } });
    assert.match(root.querySelector('[data-task-legend]').innerHTML, /Went straight through/);
    const click = root.listeners.get('click')!;
    const button = (dataset: object) => ({ target: { closest: () => ({ dataset, closest: () => null, hasAttribute: () => false, setAttribute() {} }) } });
    await click(button({ item: 'task:0' }));
    const panel = root.querySelector('.graph-panel');
    assert.match(panel.innerHTML, /In progress.*ui area.*UI and styling.*2 review rounds/);
    await click(button({ kind: 'file' }));
    assert.match(status.textContent, /^420 of 420 items/);
    const beforeFilesSettle = idleDraws.length;
    advance(3500);
    const atRest = { steps, draws };
    advance(4200);
    assert.deepEqual({ steps, draws }, atRest);
    assert.equal(idleDraws.length, beforeFilesSettle);
    assert.equal(frames.size, 0);

    await click(button({ item: 'folder:src/ui/folder-0' }));
    assert.match(status.textContent, /^494 of 494 items/);
    advance(2500);
    assert.ok(steps > atRest.steps && draws > atRest.draws);
    assert.equal(idleDraws.length, beforeFilesSettle);
    root.querySelector('[data-idle]').listeners.get('change')!({ target: { checked: true } });
  } finally {
    graph.unmount();
  }
  assert.ok(saved);
  const { files: showFiles, colour, idle: motionEnabled } = JSON.parse(saved);
  assert.deepEqual([showFiles, colour, motionEnabled], [true, 'Trouble', false]);
});

test('Graph shares a slow build and caches it for 30 seconds after completion', async t => {
  const { projectGraph, invalidateGraph } = await import('../src/server/graph.ts');
  const { fixture } = await import('./server-fixture.ts');
  const { ForemanStore } = await import('../src/core/store.ts');
  const { dir } = await fixture(t, undefined, { inMemory: true });
  // Count only Graph reads, excluding background work on the server's store.
  const store = new ForemanStore(dir);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const builds = t.mock.method(store, 'listTasks');
  const first = projectGraph(store, 'ibird-react');
  now += 34000;
  const second = projectGraph(store, 'ibird-react');
  const graph = await first;
  assert.equal(await second, graph);
  now += 29999;
  assert.equal(await projectGraph(store, 'ibird-react'), graph);
  assert.equal(builds.mock.callCount(), 1);
  now++;
  const expired = await projectGraph(store, 'ibird-react');
  assert.notEqual(expired, graph);
  invalidateGraph(store, 'ibird-react');
  const rebuilding = projectGraph(store, 'ibird-react');
  invalidateGraph(store);
  const latest = projectGraph(store, 'ibird-react');
  assert.notEqual(await rebuilding, expired);
  assert.notEqual(await latest, await rebuilding);
  assert.equal(builds.mock.callCount(), 4);
});
