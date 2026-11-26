// Work in stage pixels so type and strokes retain their size when the project grows.
export const labelSize = 13;
export const labelLine = 16;
const inset = 10;
const fileArea = path => {
  const parts = path.split('/');
  return parts.length === 1 ? 'Project root' : parts[0] === 'src' && parts.length > 2 ? parts.slice(0, 2).join('/') : parts[0];
};

export function hash(value) {
  let result = 2166136261;
  for (const char of value) result = Math.imul(result ^ char.codePointAt(0), 16777619);
  return (result >>> 0) / 4294967296;
}

function wrapLabel(name, width, measure) {
  const lines = [];
  let line = '';
  for (const char of name) {
    if (line && measure(line + char) > width) {
      lines.push(line);
      line = '';
    }
    line += char;
  }
  return [...lines, line];
}

export function layoutMap(files, tasks, { width, height }, measure) {
  const grouped = new Map();
  for (const file of files) {
    const name = fileArea(file.label);
    if (!grouped.has(name)) grouped.set(name, []);
    grouped.get(name).push(file);
  }
  const innerWidth = width - 2 * inset;
  const areas = [...grouped].sort(([a], [b]) => a.localeCompare(b)).map(([name, files]) => {
    const minimum = Math.min(innerWidth, Math.max(48, Math.min(innerWidth * .46, measure(name) + 12)));
    return { name, files, minimum, lines: wrapLabel(name, minimum - 12, measure), weight: Math.sqrt(files.length) };
  });
  const weight = areas.reduce((sum, area) => sum + area.weight, 0);
  const targetRows = Math.max(1, Math.round(Math.sqrt(areas.length * height / width)));
  const rows = [];
  let row;
  for (const area of areas) {
    if (!row || row.minimum + area.minimum > innerWidth ||
        (row.weight > 0 && row.weight + area.weight / 2 > weight / targetRows)) {
      row = { areas: [], minimum: 0, weight: 0, labelHeight: 0 };
      rows.push(row);
    }
    row.areas.push(area);
    row.minimum += area.minimum;
    row.weight += area.weight;
    row.labelHeight = Math.max(row.labelHeight, area.lines.length * labelLine);
  }

  const unlinkedCount = tasks.filter(task => !task.files.length).length;
  const spacing = Math.max(7, Math.min(18, Math.sqrt(width * height / Math.max(1, tasks.length) / 5)));
  const ringRadius = (spacing - 2) / 2;
  const columns = Math.max(1, Math.floor(innerWidth / spacing));
  const bandRows = Math.ceil(unlinkedCount / columns);
  const band = bandRows ? bandRows * spacing + inset : 0;
  const labelsHeight = rows.reduce((sum, row) => sum + row.labelHeight, 0);
  // Exceptional projects can grow vertically to keep every area name legible.
  height = Math.max(height, labelsHeight + rows.length * (spacing + 2) + band + 2 * inset,
    Math.ceil(tasks.length / columns) * spacing + labelsHeight + rows.length * spacing + band + 2 * inset);
  const fieldBottom = height - inset - band;
  const cloudHeight = fieldBottom - inset - labelsHeight;
  const positions = new Map();
  let y = inset;
  const labelBands = [];
  for (const row of rows) {
    const cellHeight = cloudHeight * (.55 / rows.length + .45 * row.weight / weight);
    labelBands.push({ top: y + cellHeight, bottom: y + cellHeight + row.labelHeight });
    let x = inset;
    for (const area of row.areas) {
      const cellWidth = area.minimum + (innerWidth - row.minimum) * area.weight / row.weight;
      const center = { x: x + cellWidth / 2, y: y + cellHeight / 2 };
      area.x = center.x;
      area.y = y + cellHeight + 12;
      area.labelBox = { left: x, right: x + cellWidth, top: y + cellHeight, bottom: y + cellHeight + row.labelHeight };
      for (const file of area.files) {
        const angle = 2 * Math.PI * hash('angle:' + file.label);
        const radius = Math.sqrt(hash('radius:' + file.label));
        positions.set(file.id, { ...file, area: area.name,
          x: center.x + Math.cos(angle) * radius * Math.max(0, cellWidth / 2 - 6),
          y: center.y + Math.sin(angle) * radius * Math.max(0, cellHeight / 2 - 4) });
      }
      x += cellWidth;
    }
    y += cellHeight + row.labelHeight;
  }

  // Reserve separate slots for linked and unlinked tasks. The nearest free slot
  // to each centroid keeps busy clusters legible, even for identical centroids.
  const slots = [];
  for (let y = inset + spacing / 2; y + spacing / 2 <= fieldBottom; y += spacing) {
    if (labelBands.some(band => y + ringRadius > band.top && y - ringRadius < band.bottom)) continue;
    for (let col = 0; col < columns; col++) {
      slots.push({ x: width / 2 + (col - (columns - 1) / 2) * spacing, y });
    }
  }
  let unlinked = 0;
  const points = tasks.map(task => {
    if (!task.files.length) {
      const row = Math.floor(unlinked / columns), col = unlinked++ % columns;
      const count = Math.min(columns, unlinkedCount - row * columns);
      return { x: width / 2 + (col - (count - 1) / 2) * spacing, y: fieldBottom + inset + (row + .5) * spacing };
    }
    const target = task.files.reduce((sum, id) => {
      const file = positions.get(id);
      return { x: sum.x + file.x / task.files.length, y: sum.y + file.y / task.files.length };
    }, { x: 0, y: 0 });
    let nearest = 0, best = Infinity;
    for (const [index, slot] of slots.entries()) {
      const distance = (slot.x - target.x) ** 2 + (slot.y - target.y) ** 2;
      if (distance < best) { best = distance; nearest = index; }
    }
    const point = slots[nearest];
    slots[nearest] = slots.at(-1);
    slots.pop();
    return point;
  });
  return { areas, positions, points, ringRadius, bounds: { width, height }, labelSize };
}
