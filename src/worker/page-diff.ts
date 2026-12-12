import { inflateSync } from 'node:zlib';

type Region = { x: number; y: number; width: number; height: number };
type Change = { changed: boolean; regions: Region[] };
type Screenshot = { page: string; width?: number; theme?: 'light' | 'dark'; side: 'before' | 'after'; name: string };
export type ComparedView = Change & { page: string; width: number; theme: 'light' | 'dark' };

export function decodePng(png: Buffer) {
  if (png.length < 33 || png.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' || png.toString('ascii', 12, 16) !== 'IHDR')
    throw new Error('Invalid screenshot PNG.');
  const width = png.readUInt32BE(16), height = png.readUInt32BE(20), channels = png[25] === 2 ? 3 : png[25] === 6 ? 4 : 0;
  if (!width || !height || width * height > 8_000_000 || png[24] !== 8 || !channels || png[26] || png[27] || png[28])
    throw new Error('Unsupported screenshot PNG format.');
  const chunks: Buffer[] = [];
  for (let i = 8; i + 12 <= png.length;) {
    const length = png.readUInt32BE(i), type = png.toString('ascii', i + 4, i + 8);
    if (i + 12 + length > png.length) throw new Error('Truncated screenshot PNG.');
    if (type === 'IDAT') chunks.push(png.subarray(i + 8, i + 8 + length));
    if (type === 'IEND') break;
    i += 12 + length;
  }
  const stride = width * channels, size = (stride + 1) * height;
  const source = inflateSync(Buffer.concat(chunks), { maxOutputLength: size });
  if (source.length !== size) throw new Error('Truncated screenshot pixels.');
  const pixels = Buffer.allocUnsafe(stride * height);
  for (let y = 0, s = 0, p = 0; y < height; y++) {
    const filter = source[s++];
    if (filter > 4) throw new Error('Invalid screenshot PNG filter.');
    for (let x = 0; x < stride; x++, s++, p++) {
      const left = x >= channels ? pixels[p - channels] : 0;
      const above = y ? pixels[p - stride] : 0;
      const corner = y && x >= channels ? pixels[p - stride - channels] : 0;
      const estimate = left + above - corner;
      const a = Math.abs(estimate - left), b = Math.abs(estimate - above), c = Math.abs(estimate - corner);
      const paeth = a <= b && a <= c ? left : b <= c ? above : corner;
      pixels[p] = source[s] + (filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? above : filter === 3 ? (left + above) >>> 1 : paeth);
    }
  }
  return { width, height, channels, pixels };
}

export function comparePng(before: Buffer, after: Buffer): Change {
  if (before.equals(after)) return { changed: false, regions: [] };
  const a = decodePng(before), b = decodePng(after);
  const { width, height } = a;
  if (width !== b.width || height !== b.height) return { changed: true, regions: [{ x: 0, y: 0, width: 100, height: 100 }] };
  const size = 16, columns = Math.ceil(width / size), rows = Math.ceil(height / size);
  const cells = new Uint8Array(columns * rows);
  for (let y = 0, i = 0, j = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i += a.channels, j += b.channels) {
      const alphaA = a.channels === 4 ? a.pixels[i + 3] : 255, alphaB = b.channels === 4 ? b.pixels[j + 3] : 255;
      if (Math.abs(a.pixels[i] - b.pixels[j]) > 8 || Math.abs(a.pixels[i + 1] - b.pixels[j + 1]) > 8 ||
          Math.abs(a.pixels[i + 2] - b.pixels[j + 2]) > 8 || Math.abs(alphaA - alphaB) > 8)
        cells[Math.floor(y / size) * columns + Math.floor(x / size)] = 1;
    }
  }
  const bounds: { left: number; top: number; right: number; bottom: number }[] = [];
  for (let start = 0; start < cells.length; start++) {
    if (!cells[start]) continue;
    const queue = [start];
    cells[start] = 0;
    const box = { left: columns, top: rows, right: 0, bottom: 0 };
    for (const cell of queue) {
      const x = cell % columns, y = Math.floor(cell / columns);
      box.left = Math.min(box.left, x); box.top = Math.min(box.top, y);
      box.right = Math.max(box.right, x + 1); box.bottom = Math.max(box.bottom, y + 1);
      for (const neighbor of [x > 0 ? cell - 1 : -1, x + 1 < columns ? cell + 1 : -1, cell - columns, cell + columns]) {
        if (!cells[neighbor]) continue;
        cells[neighbor] = 0;
        queue.push(neighbor);
      }
    }
    bounds.push(box);
  }
  if (bounds.length > 8) {
    const area = (r: typeof bounds[number]) => (r.right - r.left) * (r.bottom - r.top);
    bounds.sort((p, q) => area(q) - area(p));
    const last = bounds[7];
    for (const r of bounds.splice(8)) {
      last.left = Math.min(last.left, r.left); last.top = Math.min(last.top, r.top);
      last.right = Math.max(last.right, r.right); last.bottom = Math.max(last.bottom, r.bottom);
    }
  }
  const regions = bounds.map(r => ({ x: r.left * size / width * 100, y: r.top * size / height * 100,
    width: (Math.min(width, r.right * size) - r.left * size) / width * 100, height: (Math.min(height, r.bottom * size) - r.top * size) / height * 100 }));
  return { changed: !!regions.length, regions };
}

export async function compareViews(screenshots: Screenshot[], read: (name: string) => Promise<Buffer>, signal: AbortSignal) {
  const key = (s: Screenshot) => JSON.stringify([s.page, s.width, s.theme]);
  const base = new Map(screenshots.filter(s => s.side === 'before').map(s => [key(s), s.name]));
  const views: ComparedView[] = [];
  let unreadable = 0;
  for (const shot of screenshots) {
    const { page, width, theme, side } = shot;
    const before = base.get(key(shot));
    if (side !== 'after' || !before || !width || !theme) continue;
    signal.throwIfAborted();
    try { views.push({ page, width, theme, ...comparePng(await read(before), await read(shot.name)) }); }
    catch { unreadable++; }
  }
  return { views, unreadable };
}
