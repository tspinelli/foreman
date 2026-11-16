// Bounded force drawing, no dependencies. Coordinates and pins stay in memory only.
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const kinds = { note: ['Notes', 'N'], skill: ['Skills', 'S'], rules: ['Rules', 'R'], task: ['Tasks', 'T'], file: ['Files', 'F'] };
const ns = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs) => { const el = document.createElementNS(ns, tag); for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value); return el; };
export function mountGraph(host, { project, api, go }) {
  const id = typeof project === 'string' ? project : project.id;
  let items = [], connections = [], selected = null, hover = null, query = '', hidden = new Set(), frame = 0, tick = 0, generation = 0, disposed = false;
  let scale = 1, pan = { x: 0, y: 0 }, pointers = new Map(), drag = null, moved = false, pinch = null;
  const abort = new AbortController(), listen = (el, type, fn, opts = {}) => el.addEventListener(type, fn, { ...opts, signal: abort.signal });
  host.innerHTML = `<div class="graph-tools"><div><label for="graph-search">Find an item</label><input id="graph-search" type="text" placeholder="Search names and paths"></div><div class="actions"><button type="button" data-zoom="in" aria-label="Zoom in">+</button><button type="button" data-zoom="out" aria-label="Zoom out">−</button><button type="button" data-arrange>Arrange again</button><button type="button" data-fit>Fit all</button></div></div>
    <div class="graph-legend" role="group" aria-label="Show or hide kinds of items">${Object.entries(kinds).map(([kind, [name, letter]]) => `<button type="button" class="graph-key graph-${kind}" data-kind="${kind}" aria-pressed="true"><b>${letter}</b> ${name}</button>`).join('')}</div>
    <p class="hint">Drag the background to move. Use the wheel or pinch to zoom. Drag an item to keep it in place. Choose an item in the list for keyboard access.</p>
    <p data-status role="status">Loading…</p><div class="graph-layout"><div class="graph-main"><svg class="graph-canvas" viewBox="0 0 900 560" role="img" aria-label="Connections between project items"><g data-scene><g data-lines></g><g data-items></g></g></svg><details class="graph-list"><summary>Browse items <span data-count></span></summary><ul data-list></ul></details></div><section class="card graph-panel" tabindex="0" aria-label="Selected item" data-panel><h2>Explore this project</h2><p>Choose an item to see what connects to it.</p></section></div>`;
  const canvas = host.querySelector('svg'), scene = host.querySelector('[data-scene]'), lines = host.querySelector('[data-lines]'), drawing = host.querySelector('[data-items]'), list = host.querySelector('[data-list]'), panel = host.querySelector('[data-panel]'), status = host.querySelector('[data-status]');
  let byId = new Map(), adjacent = new Map(), loaded = false;
  const visible = item => !hidden.has(item.kind);
  const matches = item => !query || `${item.label} ${item.detail ?? ''}`.toLowerCase().includes(query);
  const point = event => { const matrix = canvas.getScreenCTM(); return matrix ? new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse()) : { x: 450, y: 280 }; };
  const world = p => ({ x: (p.x - pan.x) / scale, y: (p.y - pan.y) / scale });
  function transform() { scene.setAttribute('transform', `translate(${pan.x} ${pan.y}) scale(${scale})`); paint(); }
  function zoom(factor, anchor = { x: 450, y: 280 }) {
    const before = world(anchor), next = Math.max(.15, Math.min(5, scale * factor));
    scale = next; pan = { x: anchor.x - before.x * scale, y: anchor.y - before.y * scale }; transform();
  }
  function paint() {
    const active = hover ?? selected, neighbors = adjacent.get(active) ?? new Set();
    for (const item of items) {
      item.el.style.display = visible(item) ? '' : 'none';
      item.el.setAttribute('transform', `translate(${item.x} ${item.y})`);
      item.el.classList.toggle('graph-dim', !!active && active !== item.id && !neighbors.has(item.id));
      item.el.classList.toggle('graph-match', !!query && matches(item));
      item.el.classList.toggle('graph-active', item.id === active);
      // Names of files stay hidden until they matter (pointed at, connected to the chosen item, searched for, or zoomed in), so the picture reads at first sight.
      const wanted = item.id === active || neighbors.has(item.id) || query && matches(item);
      item.labelEl.style.display = wanted || (item.kind === 'file' ? scale >= 1.8 : scale >= .85 || item.weight >= 4 && scale >= .4) ? '' : 'none';
    }
    for (const c of connections) {
      const a = byId.get(c.from), b = byId.get(c.to);
      c.el.style.display = visible(a) && visible(b) ? '' : 'none';
      c.el.setAttribute('x1', a.x); c.el.setAttribute('y1', a.y); c.el.setAttribute('x2', b.x); c.el.setAttribute('y2', b.y);
      c.el.classList.toggle('graph-dim', !!active && c.from !== active && c.to !== active);
    }
  }
  function browse() {
    const shown = items.filter(i => visible(i) && matches(i));
    host.querySelector('[data-count]').textContent = `(${shown.length})`;
    list.innerHTML = shown.map(i => `<li><button type="button" data-item="${esc(i.id)}" aria-pressed="${i.id === selected}"><b class="graph-${i.kind}">${kinds[i.kind][1]}</b> ${esc(i.label)} <span class="soft">${esc(kinds[i.kind][0])} · ${i.weight} connections</span></button></li>`).join('');
  }
  function choose(id, focus = true) {
    selected = id; hover = null;
    const item = byId.get(id); if (!item) return;
    const groups = new Map();
    for (const c of connections) if (c.from === id || c.to === id) {
      const others = groups.get(c.why) ?? []; others.push(byId.get(c.from === id ? c.to : c.from)); groups.set(c.why, others);
    }
    panel.innerHTML = `<h2>${esc(item.label)}</h2><p>${esc(({ note: 'Project note', skill: 'Agent skill', rules: 'Project rules', task: 'Project task', file: 'Source file or folder' })[item.kind])}</p>${item.detail ? `<p class="soft">${esc(item.detail)}</p>` : ''}${item.href ? `<p><a href="${esc(item.href)}" data-open>Open</a></p>` : ''}<h3>Connections</h3>${groups.size ? [...groups].map(([why, others]) => `<h4>${esc(why)}</h4><ul>${others.map(i => `<li><button type="button" class="graph-connection" data-item="${esc(i.id)}">${esc(i.label)} <span class="soft">(${esc(kinds[i.kind][0])})</span></button></li>`).join('')}</ul>`).join('') : '<p>No recorded connections yet.</p>'}`;
    // Update selection without replacing a keyboard user's focused list button.
    for (const b of list.querySelectorAll('[data-item]')) b.setAttribute('aria-pressed', String(b.dataset.item === id));
    paint(); if (focus) panel.focus({ preventScroll: true });
  }
  function step() {
    if (disposed || !host.isConnected) { frame = 0; return; }
    const shown = items.filter(visible), cooling = Math.max(.03, 1 - tick / 240);
    // At most 6,000 repulsion pairs and 3,000 springs per frame, even on large projects.
    const pairs = Math.min(6000, shown.length * (shown.length - 1) / 2);
    if (shown.length <= 110) {
      for (let a = 0; a < shown.length; a++) for (let b = a + 1; b < shown.length; b++) repel(shown[a], shown[b], cooling);
    } else for (let n = 0; n < pairs; n++) {
      const a = shown[(n + tick * 37) % shown.length], b = shown[(n * 67 + tick * 13 + 1) % shown.length];
      if (a !== b) repel(a, b, cooling);
    }
    for (let n = 0; n < Math.min(3000, connections.length); n++) {
      const c = connections[(n + tick * 3000) % connections.length], a = byId.get(c.from), b = byId.get(c.to);
      if (!visible(a) || !visible(b)) continue;
      const dx = b.x - a.x, dy = b.y - a.y, distance = Math.hypot(dx, dy) || 1, force = (distance - 100) * .003 * cooling;
      a.vx += dx / distance * force; a.vy += dy / distance * force; b.vx -= dx / distance * force; b.vy -= dy / distance * force;
    }
    let energy = 0;
    for (const i of shown) {
      if (i.pinned) { i.vx = i.vy = 0; continue; }
      i.vx = (i.vx + (450 - i.x) * .0008 * cooling) * .82; i.vy = (i.vy + (280 - i.y) * .0008 * cooling) * .82;
      i.x += Math.max(-8, Math.min(8, i.vx)); i.y += Math.max(-8, Math.min(8, i.vy)); energy += Math.abs(i.vx) + Math.abs(i.vy);
    }
    paint(); tick++;
    frame = !matchMedia('(prefers-reduced-motion: reduce)').matches && tick < 300 && (tick < 30 || energy > .08 * shown.length) ? requestAnimationFrame(step) : 0;
    if (!frame && !fitted) { fitted = true; fit(); paint(); } // the first settled drawing fills the space
  }
  function repel(a, b, cooling) {
    const dx = a.x - b.x || .1, dy = a.y - b.y || .1, d = Math.max(80, dx * dx + dy * dy), f = 650 * cooling / d;
    a.vx += dx * f; a.vy += dy * f; b.vx -= dx * f; b.vy -= dy * f;
  }
  let fitted = false;
  function start() { cancelAnimationFrame(frame); tick = 0; frame = requestAnimationFrame(step); }
  function fit() {
    const shown = items.filter(visible); if (!shown.length) return;
    const x = shown.map(i => i.x), y = shown.map(i => i.y), minX = Math.min(...x), maxX = Math.max(...x), minY = Math.min(...y), maxY = Math.max(...y);
    scale = Math.min(2, 800 / Math.max(100, maxX - minX + 100), 460 / Math.max(100, maxY - minY + 100));
    pan = { x: 450 - (minX + maxX) / 2 * scale, y: 280 - (minY + maxY) / 2 * scale }; transform();
  }
  listen(host, 'click', e => {
    const button = e.target.closest('button, [data-open]'); if (!button) return;
    if (button.dataset.item) { if (!moved) choose(button.dataset.item); moved = false; }
    else if (button.dataset.kind) { const k = button.dataset.kind; hidden.has(k) ? hidden.delete(k) : hidden.add(k); button.setAttribute('aria-pressed', String(!hidden.has(k))); hover = null; browse(); paint(); start(); }
    else if (button.dataset.zoom) zoom(button.dataset.zoom === 'in' ? 1.25 : .8);
    else if (button.hasAttribute('data-arrange')) { for (const i of items) i.pinned = false; start(); }
    else if (button.hasAttribute('data-fit')) fit();
    else if (button.hasAttribute('data-open') && go && !e.metaKey && !e.ctrlKey && !e.shiftKey) { e.preventDefault(); e.stopPropagation(); go(button.getAttribute('href')); }
  });
  listen(host.querySelector('input'), 'input', e => { query = e.target.value.toLowerCase().trim(); browse(); paint(); });
  listen(host, 'focusin', e => { if (e.target.dataset?.item) { hover = e.target.dataset.item; paint(); } });
  listen(host, 'focusout', () => { hover = null; paint(); });
  listen(canvas, 'pointerover', e => { const el = e.target.closest('[data-item]'); hover = el?.dataset.item ?? null; paint(); });
  listen(canvas, 'pointerleave', () => { if (!drag) { hover = null; paint(); } });
  listen(canvas, 'wheel', e => { e.preventDefault(); zoom(Math.exp(-e.deltaY * .002), point(e)); }, { passive: false });
  listen(canvas, 'pointerdown', e => {
    if (e.button !== 0) return; const p = point(e); pointers.set(e.pointerId, p); canvas.setPointerCapture(e.pointerId); moved = false;
    if (pointers.size === 2) { const [a, b] = [...pointers.values()]; pinch = { distance: Math.hypot(a.x - b.x, a.y - b.y), middle: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } }; drag = null; return; }
    const item = e.target.closest('[data-item]')?.dataset.item;
    drag = { id: item, last: p, origin: p };
  });
  listen(canvas, 'pointermove', e => {
    if (!pointers.has(e.pointerId)) return; const p = point(e); pointers.set(e.pointerId, p);
    if (pointers.size === 2 && pinch) {
      const [a, b] = [...pointers.values()], distance = Math.hypot(a.x - b.x, a.y - b.y), middle = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      pan.x += middle.x - pinch.middle.x; pan.y += middle.y - pinch.middle.y; zoom(distance / Math.max(1, pinch.distance), middle); pinch = { distance, middle }; moved = true; return;
    }
    if (!drag) return;
    if (Math.hypot(p.x - drag.origin.x, p.y - drag.origin.y) > 3) moved = true;
    if (drag.id && moved) { const i = byId.get(drag.id), w = world(p); i.pinned = true; i.x = w.x; i.y = w.y; i.vx = i.vy = 0; }
    else if (!drag.id) { pan.x += p.x - drag.last.x; pan.y += p.y - drag.last.y; }
    drag.last = p; transform();
  });
  const release = e => {
    const item = drag?.id, wasMoved = moved;
    pointers.delete(e.pointerId); drag = null; pinch = null;
    if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    if (item && !wasMoved && e.type !== 'pointercancel') choose(item);
  };
  listen(canvas, 'pointerup', release); listen(canvas, 'pointercancel', release);
  async function reload() {
    const version = ++generation;
    try {
      const data = await api(`/api/projects/${encodeURIComponent(id)}/graph`);
      if (disposed || !host.isConnected || version !== generation) return;
      // Live refreshes preserve positions and avoid resetting a settled drawing.
      const same = loaded && JSON.stringify([data.nodes, data.edges]) === JSON.stringify([items.map(({ x, y, vx, vy, pinned, el, labelEl, ...i }) => i), connections.map(({ el, ...c }) => c)]);
      if (same) return;
      loaded = true; status.className = '';
      cancelAnimationFrame(frame); const previous = byId; items = data.nodes.map((item, n) => {
        const old = previous.get(item.id), angle = n * 2.39996, radius = Math.min(220, 25 * Math.sqrt(n + 1));
        return { ...item, x: old?.x ?? 450 + Math.cos(angle) * radius, y: old?.y ?? 280 + Math.sin(angle) * radius, vx: 0, vy: 0, pinned: old?.pinned ?? false };
      });
      byId = new Map(items.map(i => [i.id, i])); adjacent = new Map(items.map(i => [i.id, new Set()])); lines.replaceChildren(); drawing.replaceChildren();
      connections = data.edges.filter(c => byId.has(c.from) && byId.has(c.to)).map(c => { adjacent.get(c.from).add(c.to); adjacent.get(c.to).add(c.from); const el = svgEl('line', { class: 'graph-line' }); lines.append(el); return { ...c, el }; });
      for (const item of items) {
        const size = 12 + Math.min(12, Math.sqrt(item.weight) * 2), g = svgEl('g', { class: `graph-item graph-${item.kind}`, 'data-item': item.id });
        const shape = item.kind === 'task' ? svgEl('rect', { x: -size, y: -size, width: size * 2, height: size * 2, rx: 3 }) : item.kind === 'rules' ? svgEl('path', { d: `M0 ${-size * 1.3} L${size * 1.3} 0 L0 ${size * 1.3} L${-size * 1.3} 0 Z` }) : svgEl('circle', { r: size });
        const letter = svgEl('text', { class: 'graph-letter', 'text-anchor': 'middle', dy: '.35em' }); letter.textContent = kinds[item.kind][1];
        const label = svgEl('text', { x: size + 6, dy: '.35em', class: 'graph-label' }); label.textContent = item.label.length > 48 ? item.label.slice(0, 45) + '…' : item.label;
        const title = svgEl('title', {}); title.textContent = `${item.label} · ${kinds[item.kind][0]} · ${item.weight} connections`;
        g.append(shape, letter, label, title); drawing.append(g); item.el = g; item.labelEl = label;
      }
      status.textContent = items.length < 2 ? 'Notes, skills, rules, tasks and shared files will appear here as the project grows. Add a note or finish a task to start exploring connections.' : `${items.length} items · ${connections.length} connections`;
      canvas.hidden = items.length < 2; browse(); paint();
      if (selected && byId.has(selected)) choose(selected, false);
      else if (selected) { selected = null; panel.innerHTML = '<h2>Explore this project</h2><p>Choose an item to see what connects to it.</p>'; }
      start();
    } catch (error) { if (!disposed && version === generation) { status.textContent = error.message; status.className = 'inline-error'; } }
  }
  reload();
  return { reload, unmount() { disposed = true; generation++; cancelAnimationFrame(frame); abort.abort(); } };
}
