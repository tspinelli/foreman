import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { layoutMap } from '../src/ui/living-layout.js';
import { graphState } from '../src/ui/living-map.js';
import { livingMapData } from '../scripts/living-map-data.ts';

test('living map fills desktop and phone stages at all tested file counts', () => {
  const measure = (label: string) => label.length * 8;
  for (const count of [10, 150, 1500, 5000]) {
    const { files, tasks } = livingMapData(count);
    assert.equal(files.length, count);
    assert.equal(new Set(tasks.flatMap(task => task.files)).size, count);
    for (const stage of [{ width: 1280, height: 720 }, { width: 340, height: 493 }]) {
      const map = layoutMap(files, tasks, stage, measure);
      const context = `${count} files at ${stage.width}px`;
      assert.equal(map.areas.length, Math.min(count, 40));
      const fit = Math.min(stage.width / map.bounds.width, stage.height / map.bounds.height);
      assert.ok(map.labelSize * fit >= 12, context);
      const marks = [...map.positions.values(), ...map.points];
      const labelExtents = map.areas.map(area => {
        const halfWidth = Math.max(...area.lines.map(measure)) / 2;
        return { left: area.x - halfWidth, right: area.x + halfWidth, top: area.labelBox.top, bottom: area.labelBox.bottom };
      });
      const left = Math.min(...marks.map(point => point.x), ...labelExtents.map(label => label.left));
      const right = Math.max(...marks.map(point => point.x), ...labelExtents.map(label => label.right));
      const top = Math.min(...marks.map(point => point.y), ...labelExtents.map(label => label.top));
      const labelBottom = Math.max(...labelExtents.map(label => label.bottom));
      const bottom = Math.max(...marks.map(point => point.y), labelBottom);
      const ratio = ((right - left) / (bottom - top)) / (stage.width / stage.height);
      assert.ok(ratio > .75 && ratio < 1.3, `${context}, relative drawing ratio ${ratio}`);
      for (const area of map.areas) {
        assert.equal(area.lines.join(''), area.name);
        assert.ok(area.lines.every(line => measure(line) <= area.labelBox.right - area.labelBox.left), context);
      }
      for (const [index, point] of map.points.entries()) {
        if (!tasks[index].files.length) assert.ok(point.y > labelBottom, context);
        for (let other = 0; other < index; other++) {
          assert.ok(Math.hypot(point.x - map.points[other].x, point.y - map.points[other].y) >= 2 * map.ringRadius, context);
        }
      }
    }
  }
});

test('the dark map gives each task state its own colour and label', async () => {
  const css = await readFile(new URL('../src/ui/styles.css', import.meta.url), 'utf8');
  for (const [state, label, hex] of [
    ['done', 'Landed', '#0b5f51'],
    ['running', 'In progress', '#4c9e8d'],
    ['waiting', 'Waiting on you', '#c97a00'],
    ['stuck', 'Stuck', '#b3261e'],
  ]) {
    const tone = graphState({ state });
    assert.equal(tone.label, label);
    assert.ok(css.includes(`${tone.color}: ${hex};`));
  }
  assert.equal(graphState({ state: 'done', unlanded: true }).key, 'quiet');
  assert.equal(graphState({ state: 'done', landed_work: false }).key, 'quiet');
});

test('the original graph groups 1,500 files and stops all layout and canvas work at rest', async () => {
  const { files, tasks } = livingMapData();
  const data = {
    nodes: [...files.map(file => ({ ...file, kind: 'file' })),
      ...tasks.map(task => ({ ...task, label: task.title, kind: 'task' }))],
    edges: tasks.flatMap(task => task.files.map(to => ({ from: task.id, to, why: 'Changed this file' }))),
  };
  const { groupGraphFiles, groupedGraphSize } = await import('../src/ui/graph-folders.js');
  const grouped = groupGraphFiles(data, null);
  const folderCount = new Set(files.map(file => file.label.split('/')[0])).size;
  assert.equal(grouped.nodes.length, tasks.length + folderCount);
  assert.equal(grouped.nodes.reduce((total, node) => total + (node.fileCount ?? 0), 0), files.length);
  for (const edge of data.edges) {
    const folder = 'folder:' + edge.to.slice(5).split('/')[0];
    assert.ok(grouped.edges.some(link => link.from === edge.from && link.to === folder));
  }
  const expanded = groupGraphFiles(data, 'folder:accounts');
  assert.deepEqual(expanded.nodes.filter(node => node.id.startsWith('file:')).map(node => node.id),
    files.filter(file => file.label.startsWith('accounts/')).map(file => file.id));

  // Run the real render loop with virtual frames and timers. Wrap the simulation
  // entry in the test so the count does not depend on drawing or machine speed.
  const { runInNewContext } = await import('node:vm');
  const source = await readFile(new URL('../src/ui/graph.js', import.meta.url), 'utf8');
  let now = 0, sequence = 0, steps = 0, draws = 0;
  const frames = new Map<number, (time: number) => void>();
  const timers = new Map<number, { run: () => void; at: number }>();
  const gradient = { addColorStop() {} };
  const context = new Proxy({
    clearRect() { draws++; },
    measureText(label: string) { return { width: label.length * 8 }; },
    createLinearGradient: () => gradient,
    createRadialGradient: () => gradient,
  }, { get(target, prop) { return Reflect.get(target, prop) ?? (() => {}); } });
  class Element {
    isConnected = true;
    textContent = '';
    elements = new Map<string, Element>();
    listeners = new Map<string, (event: any) => void>();
    classList = { toggle() {} };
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
  const document = Object.assign(new Element(), { hidden: false, documentElement: new Element(), createElement: () => new Element() });
  const mount = runInNewContext(source
    .replace(/^import .*\n/, '')
    .replace('export function mountGraph', 'function mountGraph')
    .replace('function simulate() {', 'function simulate() { countStep();') + '\nmountGraph;', {
    groupedGraphSize, groupGraphFiles, AbortController, document, window: new Element(),
    MutationObserver: Observer, IntersectionObserver: Observer, ResizeObserver: Observer,
    performance: { now: () => now }, countStep: () => steps++,
    matchMedia: () => new Element(), getComputedStyle: () => ({ getPropertyValue: () => '#123456' }),
    localStorage: { getItem: () => null, setItem() {} },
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
  const graph = mount(host, { project: 'demo', api: async () => data });
  try {
    await graph.reload();
    const root = host.querySelector('.project-graph');
    const status = root.querySelector('[data-status]');
    assert.match(status.textContent, new RegExp(`^${folderCount + tasks.length} of ${folderCount + tasks.length} items`));
    advance(3500);
    assert.ok(steps > 0 && draws > 0);
    const settled = { steps, draws };
    advance(1000); // Cross the old four-second idle animation timer.
    assert.deepEqual({ steps, draws }, settled);
    assert.equal(frames.size, 0);

    const click = root.listeners.get('click')!;
    await click({ target: { closest: () => ({ dataset: { item: 'folder:accounts' }, closest: () => null, hasAttribute: () => false }) } });
    const expandedCount = expanded.nodes.length;
    assert.match(status.textContent, new RegExp(`^${expandedCount} of ${expandedCount} items`));
    advance(2500);
    assert.ok(steps > settled.steps && draws > settled.draws);
  } finally {
    graph.unmount();
  }
});
