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
