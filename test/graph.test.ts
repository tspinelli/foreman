import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { filePositions, graphState, mapViewBox, unlinkedPositions } from '../src/ui/living-map.js';

test('file placement depends on the path and groups source areas and tests', () => {
  const target = 'src/ui/living-map.js';
  const initial = filePositions(['test/graph.test.ts', target, 'src/ui/styles.css']);
  const refreshed = filePositions(['src/server/graph.ts', 'src/ui/styles.css', target]);
  assert.deepEqual(initial[1], refreshed[2]);
  assert.equal(initial[0].area, 'test');
  assert.equal(initial[1].area, 'src/ui');
  assert.equal(initial[1].labelX, refreshed[1].labelX);
  assert.notDeepEqual(initial[1], refreshed[1]);
  const [app, components] = filePositions(['app/index.ts', 'components/card.ts']);
  assert.ok(Math.hypot(app.labelX - components.labelX, app.labelY - components.labelY) >= 132);
});

test('unlinked rings have room below the drawing and the view fits off-origin content', () => {
  const bounds = { x: 90, y: 680, width: 310, height: 240 };
  const points = unlinkedPositions(300, bounds);
  const occupied = new Set(points.map(({ x, y }) => `${x},${y}`));
  assert.equal(occupied.size, points.length);
  for (const [index, { x, y }] of points.entries()) {
    assert.ok(y >= 956);
    const previous = points[index - 1];
    if (previous) assert.ok(y === previous.y ? x - previous.x >= 26 : y - previous.y >= 26);
  }
  assert.deepEqual(mapViewBox(bounds), [66, 656, 358, 288]);
  assert.deepEqual(mapViewBox({ x: 90, y: 680, width: 40, height: 20 }), [-50, 590, 320, 200]);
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
