import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { comparePng, decodePng } from '../src/worker/page-diff.ts';
import { compareLayout, layoutFailures, LAYOUT_SCRIPT, MASK_SCRIPT, UNMASK_SCRIPT, pageStartup, type LayoutView } from '../src/worker/page-layout.ts';

const card = { selector: '.card', label: '', element: 'section.card', left: 0, right: 300, top: 0, bottom: 300, overlap: true, primaries: 1 };
const heading = { selector: 'h2', label: 'Summary', element: 'h2 "Summary"', left: 0, right: 200, top: 0, bottom: 40, overlap: true, gap: 8 };
const button = { selector: 'button.primary', label: 'Start', element: 'button.primary "Start"', left: 0, right: 44, top: 48, bottom: 92, overlap: true, touch: true };
const snapshot = { width: 390, scrollWidth: 390, boxes: [card, heading, button] };

test('page layout accepts an unclipped card with a heading and one full-size button', () => {
  assert.deepEqual(layoutFailures(snapshot), []);
});

test('page layout names each rule violation and only checks touch size on phones', () => {
  const cases = [
    { input: { ...snapshot, scrollWidth: 410 }, result: ['horizontal-scroll', 'page'] },
    { input: { ...snapshot, boxes: [card, { ...heading, clipped: true }, button] }, result: ['text-overflow', heading.element] },
    { input: { ...snapshot, boxes: [card, heading, { ...button, top: 20, bottom: 64 }] }, result: ['overlap', button.element + ' and ' + heading.element] },
    { input: { ...snapshot, boxes: [card, { ...heading, gap: 4 }, button] }, result: ['heading-gap', heading.element] },
    { input: { ...snapshot, boxes: [card, heading, { ...button, bottom: 78 }] }, result: ['touch-target', button.element] },
    { input: { ...snapshot, boxes: [{ ...card, primaries: 2 }, heading, button] }, result: ['card-primary', card.element] },
  ];
  for (const { input, result } of cases)
    assert.deepEqual(layoutFailures(input).map(f => [f.rule, f.element]), [result], result[0]);
  const [overlap] = layoutFailures({ ...snapshot, boxes: [
    { ...heading, bottom: 100 }, { ...button, left: 180, right: 230, top: 20, bottom: 40, touch: false },
  ] });
  assert.match(overlap.measurement!, /^20x20px/);
  assert.deepEqual(layoutFailures({ ...cases[4].input, width: 1280 }), []);
});

test('the layout and capture scripts parse as browser JavaScript', () => {
  for (const script of [LAYOUT_SCRIPT, MASK_SCRIPT, UNMASK_SCRIPT, pageStartup(1_800_000_000_000)]) assert.doesNotThrow(() => new Function(script));
});

function png(changed: boolean) {
  const chunk = (type: string, data = Buffer.alloc(0)) => {
    const buffer = Buffer.alloc(12 + data.length);
    buffer.writeUInt32BE(data.length);
    buffer.write(type, 4);
    data.copy(buffer, 8);
    buffer.writeUInt32BE(crc32(buffer.subarray(4, -4)), buffer.length - 4);
    return buffer;
  };
  const width = 32, height = 32, header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const scanline = 1 + width * 3, pixels = Buffer.alloc(height * scanline);
  // The sub filter changes just one pixel after decoding.
  const row = 20 * scanline;
  pixels[row] = 1;
  if (changed) {
    pixels[row + 1 + 19 * 3] = 255;
    pixels[row + 1 + 20 * 3] = 1;
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(pixels)), chunk('IEND')]);
}

test('PNG comparison decodes pixels and marks the changed cell', () => {
  const base = png(false), after = png(true);
  const decoded = decodePng(after);
  assert.equal(decoded.width, 32);
  assert.equal(decoded.pixels[(20 * 32 + 19) * 3], 255);
  assert.equal(decoded.pixels[(20 * 32 + 20) * 3], 0);
  assert.deepEqual(comparePng(base, after), { changed: true, regions: [{ x: 50, y: 50, width: 50, height: 50 }] });
  assert.deepEqual(comparePng(base, png(false)), { changed: false, regions: [] });
});

const [issue] = layoutFailures({ ...snapshot, boxes: [{ ...button, right: 30 }] });
const view = (failures: LayoutView['failures'], extra: Partial<LayoutView> = {}): LayoutView =>
  ({ page: 'task', path: '/t/x', width: 390, theme: 'dark', failures, ...extra });

test('layout comparison uses the whole view and element identity and keeps every existing finding', () => {
  const other = { ...issue, selector: 'button.primary:nth-of-type(2)' };
  const failures = Array.from({ length: 25 }, (_, i) => ({ ...issue, selector: '#button-' + i, element: `button#button-${i} "Start"` }));
  const compared = compareLayout([view(failures), view([], { width: 768 })],
    [view([...failures, other]), view([issue], { width: 768 }), view([issue], { theme: 'light' }),
      view([issue], { page: 'new', path: '/new' })], new Set(['new']));
  assert.deepEqual(compared.existing, failures.map(f => ({ ...f, page: '/t/x', width: 390, theme: 'dark' })));
  assert.deepEqual(compared.added.map(f => [f.page, f.width, f.selector]), [['/t/x', 390, other.selector], ['/t/x', 768, issue.selector], ['/new', 390, issue.selector]]);
  assert.deepEqual(compared.uncompared, [{ ...issue, page: '/t/x', width: 390, theme: 'light' }]);

  const stable = { ...issue, identity: JSON.stringify(['view', 'button', ['primary'], 'Start']) };
  const base = { ...stable, selector: 'main#view:nth-of-type(1)>section.card:nth-of-type(1)>button.primary:nth-of-type(1)' };
  const moved = { ...stable, selector: 'main#view:nth-of-type(1)>section.card.is-grid:nth-of-type(2)>button.primary:nth-of-type(1)' };
  const shifted = compareLayout([view([base])], [view([moved])], new Set());
  assert.deepEqual(shifted.existing.map(f => f.selector), [moved.selector]);
  assert.deepEqual(shifted.added, []);
  const duplicated = compareLayout([view([base])], [view([moved, base])], new Set());
  assert.deepEqual(duplicated.existing.map(f => f.selector), [base.selector]);
  assert.deepEqual(duplicated.added.map(f => f.selector), [moved.selector]);

  const overlapping = (selector: string) => layoutFailures({ ...snapshot, boxes: [heading, { ...button, selector, top: 20, bottom: 64 }] });
  const overlap = compareLayout([view(overlapping('a>button'))], [view(overlapping('z>button'))], new Set());
  assert.equal(overlap.existing[0].rule, 'overlap');
  assert.deepEqual(overlap.added, []);

  const nav = { ...stable, shared: true, identity: JSON.stringify(['nav', 'button', ['primary'], 'Start']), selector: 'nav#nav>button.primary:nth-of-type(1)' };
  const newPage = view([nav, { ...nav, selector: 'nav#nav>button.primary:nth-of-type(2)' }, moved], { page: 'new', path: '/new' });
  const newRoute = compareLayout([view([nav]), view([], { page: 'new', path: '/new', theme: 'light' }), view([nav], { page: 'home', path: '/' })],
    [newPage, { ...newPage, theme: 'light', failures: [nav] }], new Set(['new']));
  assert.deepEqual(newRoute.existing.map(f => [f.page, f.selector]), [['/new', nav.selector]]);
  assert.deepEqual(newRoute.added.map(f => f.selector), [newPage.failures[1].selector, moved.selector]);
  assert.deepEqual(newRoute.uncompared.map(f => [f.theme, f.selector]), [['light', nav.selector]]);
});

test('the demo preload starts Node at the shared time and repeats its random sequence', () => {
  const fixed = 1_800_000_000_000, preload = new URL('../src/worker/page-clock.ts', import.meta.url).href;
  const program = `const now = Date.now(), constructed = +new Date(), random = Math.random();
    setTimeout(() => console.log(JSON.stringify({ now, constructed, random, later: Date.now(), explicit: +new Date(0) })), 20)`;
  const start = () => JSON.parse(execFileSync(process.execPath, ['--import', preload, '-e', program],
    { encoding: 'utf8', env: { FOREMAN_FIXED_NOW: String(fixed) } }));
  const first = start(), second = start();
  assert.ok(first.now >= fixed && first.now < fixed + 1000);
  assert.ok(first.constructed >= first.now && first.later > first.constructed);
  assert.equal(first.explicit, 0);
  assert.equal(first.random, second.random);
});

test('layout fixes group measurements for the same element across widths and themes', async () => {
  const { layoutFixPrompt } = await import('../src/worker/page-layout.ts');
  const views = [390, 768].map((width, i) => view(layoutFailures({
    ...snapshot, width, boxes: [{ ...heading, gap: 3 + i }],
  }), { width, theme: i ? 'light' : 'dark' }));
  const { added } = compareLayout([], views, new Set(['task']));
  const lines = layoutFixPrompt(added).split('\n').filter(line => line.includes('heading-gap'));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /390px dark: 3px, minimum 8px.*768px light: 4px, minimum 8px/);
});
