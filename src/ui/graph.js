// A small, dependency-free map. World coordinates are always CSS pixels at zoom 1;
// only the canvas backing store uses device pixels.
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const kinds = { task: ['Tasks', 'T', 'Project task'], note: ['Notes', 'N', 'Project note'], skill: ['Skills', 'S', 'Agent skill'], rules: ['Rules', 'R', 'Project rules'], file: ['Files', 'F', 'Source file or folder'] };
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const overlap = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
// Shared by hit testing, label occupancy and the collision force.
function grid(size) {
  const cells = new Map();
  const keys = box => {
    const result = [];
    for (let x = Math.floor(box.x / size); x <= Math.floor((box.x + box.w) / size); x++)
      for (let y = Math.floor(box.y / size); y <= Math.floor((box.y + box.h) / size); y++) result.push(`${x},${y}`);
    return result;
  };
  return {
    add(box, value) { for (const key of keys(box)) { if (!cells.has(key)) cells.set(key, []); cells.get(key).push(value); } },
    near(box) { const found = new Set(); for (const key of keys(box)) for (const value of cells.get(key) ?? []) found.add(value); return found; }
  };
}
function shortName(item) {
  const text = item.label;
  if (text.length <= 34) return text;
  if (item.kind === 'file' || text.includes('/')) {
    const parts = text.split('/'), end = parts.pop();
    if (!parts.length) return end.slice(0, 16) + '…' + end.slice(-16);
    return `${parts[0] || ''}/…/${end.length > 28 ? end.slice(0, 12) + '…' + end.slice(-13) : end}`;
  }
  return text.slice(0, 33) + '…';
}

export function mountGraph(host, { project, api, go }) {
  const id = typeof project === 'string' ? project : project.id, storageKey = `foreman:graph:v2:${id}`;
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(storageKey) || '{}') || {}; } catch { /* Storage is optional. */ }
  const settings = { spread: clamp(Number(saved.spread) || 1, .3, 2.5), length: clamp(Number(saved.length) || 1, .5, 2), centre: clamp(Number(saved.centre) || 1, .2, 2), idle: saved.idle !== false };
  const hidden = new Set(Array.isArray(saved.hidden) ? saved.hidden.filter(k => kinds[k]) : []);
  const storedPins = saved.pins && typeof saved.pins === 'object' ? saved.pins : {};
  const abort = new AbortController(), listen = (el, event, fn, opts = {}) => el.addEventListener(event, fn, { ...opts, signal: abort.signal });
  const motion = matchMedia('(prefers-reduced-motion: reduce)'), systemTheme = matchMedia('(prefers-color-scheme: dark)');
  let reduced = motion.matches, disposed = false, onScreen = true, generation = 0, fingerprint = '';
  let hasProgress = false;
  let autoFit = true; // until the owner touches the map, it keeps itself fitted to its space
  let items = [], connections = [], links = [], shown = [], shownLinks = [], byId = new Map(), adjacent = new Map();
  let selected = null, hovered = null, localRoot = null, depth = 1, localSet = null, query = '';
  let width = 900, height = 560, dpr = 1, colors = {}, glows = {}, hitGrid = grid(64), screenItems = [];
  let view = { x: 450, y: 280, k: 1 }, tween = null, glide = { x: 0, y: 0 }, alpha = 0, alphaTarget = 0, ticks = 0;
  let frame = 0, dirty = true, lastFrame = 0, lastActivity = performance.now(), idleTimer = 0, idleMix = 0, lastParticle = 0, particles = [];
  let drag = null, pinch = null, pointers = new Map(), lastTap = null, saveTimer = 0;

  host.innerHTML = `<section class="project-graph" aria-label="Project map">
    <div class="graph-tools"><div class="graph-search"><label for="graph-search">Find an item</label><input id="graph-search" type="search" placeholder="Search names and paths" autocomplete="off"></div>
      <div class="graph-actions"><button type="button" data-arrange>Arrange again</button><button type="button" data-fit>Fit</button><button type="button" data-release hidden>Release all</button><button type="button" data-full aria-pressed="false">Full screen</button></div></div>
    <div class="graph-legend" role="group" aria-label="Show or hide kinds of items">${Object.entries(kinds).map(([kind, [name, letter]]) => `<button type="button" class="graph-key graph-${kind}" data-kind="${kind}" aria-pressed="${!hidden.has(kind)}"><b aria-hidden="true">${letter}</b> ${name} <span data-kind-count="${kind}">0</span></button>`).join('')}</div>
    <div class="graph-options"><details class="graph-layout-controls"><summary>Layout</summary><div class="graph-sliders">${[['spread', 'Spread', .3, 2.5], ['length', 'Connection length', .5, 2], ['centre', 'Pull to centre', .2, 2]].map(([key, title, min, max]) => `<label>${title}<input type="range" data-force="${key}" min="${min}" max="${max}" step="0.05" value="${settings[key]}"></label>`).join('')}<label class="graph-switch"><input type="checkbox" data-idle ${settings.idle ? 'checked' : ''}> Animate when idle</label><span class="soft" data-motion></span></div></details><p data-status role="status">Loading the map…</p></div>
    <div class="graph-stage"><canvas class="graph-canvas" tabindex="0" role="img" aria-label="Project map, loading" aria-describedby="graph-help"></canvas>
      <div class="graph-map-tools" aria-label="Map controls"><button type="button" data-zoom="in" aria-label="Zoom in">+</button><button type="button" data-zoom="out" aria-label="Zoom out">−</button><span data-scale aria-hidden="true">100%</span></div>
      <div class="graph-local" hidden><span data-local-name></span><label>Depth <input type="range" data-depth min="1" max="3" step="1" value="1"><output data-depth-value>1</output></label><button type="button" data-everything>Show everything</button></div>
      <div class="graph-hover" role="tooltip" hidden></div><section class="graph-panel" tabindex="-1" aria-label="Selected item" hidden></section>
      <div class="graph-caption" aria-hidden="true"><span class="graph-live-dot"></span><span data-caption>A map of your project</span></div>
    </div>
    <p class="graph-help" id="graph-help">Drag to explore · Scroll or pinch to zoom · Double-click empty space to fit. Drag an item to pin it; double-click it to release. Keyboard: + / − to zoom, 0 to fit, arrows to pan, Esc to clear.</p>
    <details class="graph-list"><summary>Browse items <span data-count></span></summary><ul data-list></ul></details>
  </section>`;
  const root = host.querySelector('.project-graph'), canvas = root.querySelector('canvas'), ctx = canvas.getContext('2d');
  const panel = root.querySelector('.graph-panel'), list = root.querySelector('[data-list]'), tooltip = root.querySelector('.graph-hover'), status = root.querySelector('[data-status]');
  const search = root.querySelector('#graph-search');
  root.querySelector('[data-motion]').textContent = reduced ? 'Motion is off in your device settings.' : '';

  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const pins = Object.fromEntries(items.filter(i => i.pinned).map(i => [i.id, [i.x, i.y]]));
      try { localStorage.setItem(storageKey, JSON.stringify({ ...settings, hidden: [...hidden], pins })); } catch { /* Private windows or full storage still allow exploration. */ }
    }, 160);
  }
  const matches = i => !query || `${i.label} ${i.detail ?? ''}`.toLowerCase().includes(query);
  const visible = i => !hidden.has(i.kind) && (!localSet || localSet.has(i.id));
  const point = e => { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const world = p => ({ x: (p.x - view.x) / view.k, y: (p.y - view.y) / view.k });
  const running = () => !disposed && host.isConnected && !document.hidden && onScreen;
  let fallbackDraw = 0;
  function requestDraw() {
    dirty = true; if (running() && !frame) frame = requestAnimationFrame(render);
    // Some embedded or background views never run animation frames: still draw the current state there.
    if (!fallbackDraw) fallbackDraw = setTimeout(() => { fallbackDraw = 0; if (dirty && frame && running()) { cancelAnimationFrame(frame); render(performance.now()); } }, 400);
  }
  function armIdle() {
    clearTimeout(idleTimer);
    if (settings.idle && !reduced && running()) idleTimer = setTimeout(requestDraw, Math.max(0, 4000 - (performance.now() - lastActivity)) + 10);
  }
  function activity() { autoFit = false; lastActivity = performance.now(); particles = []; armIdle(); if (idleMix > 0) requestDraw(); }
  function reheat(amount = .65) {
    alpha = Math.max(alpha, amount);
    if (reduced) { for (let n = 0; n < 120; n++) simulate(); alpha = 0; }
    requestDraw();
  }
  function updateVisible(refreshList = true) {
    localSet = null;
    if (localRoot && byId.has(localRoot)) {
      localSet = new Set([localRoot]); let frontier = [localRoot];
      for (let step = 0; step < depth; step++) {
        const next = [];
        for (const id of frontier) for (const other of adjacent.get(id) ?? []) if (!localSet.has(other)) { localSet.add(other); next.push(other); }
        frontier = next;
      }
    }
    shown = items.filter(visible); shownLinks = links.filter(c => visible(c.a) && visible(c.b));
    hasProgress = shown.some(i => i.kind === 'task' && ['planning', 'running', 'checking', 'landing'].includes(i.state));
    if (hovered && !shown.some(i => i.id === hovered)) { hovered = null; tooltip.hidden = true; }
    root.querySelector('.graph-local').hidden = !localRoot;
    root.querySelector('[data-local-name]').textContent = localRoot ? `Around ${byId.get(localRoot)?.label ?? 'this item'}` : '';
    status.textContent = `${shown.length} of ${items.length} items · ${shownLinks.length} connections${items.length ? '' : ' · Add a note or a task to begin.'}`;
    canvas.setAttribute('aria-label', `Project map: ${shown.length} items and ${shownLinks.length} connections. Use the Browse items list for names, selection and Open links.`);
    if (refreshList) browse(); requestDraw();
  }
  function browse() {
    const focusedItem = list.contains(document.activeElement) ? document.activeElement.dataset.item : null;
    const filtered = shown.filter(matches).sort((a, b) => b.degree - a.degree || a.label.localeCompare(b.label));
    root.querySelector('[data-count]').textContent = `(${filtered.length})`;
    list.innerHTML = filtered.length ? filtered.map(i => `<li><button type="button" data-item="${esc(i.id)}" aria-pressed="${i.id === selected}"><b class="graph-${i.kind}" aria-hidden="true">${kinds[i.kind][1]}</b> ${esc(i.label)}<span class="soft">${esc(kinds[i.kind][2])} · ${i.degree} connections${i.state ? ` · ${esc(stateName(i))}` : ''}</span></button>${i.href ? `<a data-open href="${esc(i.href)}" aria-label="Open ${esc(i.label)}">Open</a>` : ''}</li>`).join('') : '<li class="soft">No items match this view.</li>';
    if (focusedItem) [...list.querySelectorAll('[data-item]')].find(b => b.dataset.item === focusedItem)?.focus({ preventScroll: true });
  }
  function stateName(i) {
    if (i.state === 'waiting') return 'Waiting on you';
    if (['planning', 'running', 'checking', 'landing'].includes(i.state)) return 'In progress';
    return ({ done: 'Finished', stuck: 'Stuck', cancelled: 'Cancelled' })[i.state] ?? i.state?.replaceAll('-', ' ') ?? '';
  }
  function details() {
    const item = byId.get(selected); panel.hidden = !item;
    if (!item) { panel.replaceChildren(); return; }
    const groups = new Map();
    for (const c of connections) if (c.from === selected || c.to === selected) {
      if (!groups.has(c.why)) groups.set(c.why, new Set());
      groups.get(c.why).add(byId.get(c.from === selected ? c.to : c.from));
    }
    panel.innerHTML = `<div class="graph-panel-top"><span class="graph-eyebrow graph-${item.kind}">${esc(kinds[item.kind][2])}</span><button type="button" data-clear aria-label="Clear selection">×</button></div><h2>${esc(item.label)}</h2>${item.detail ? `<p class="soft">${esc(item.detail)}</p>` : ''}${item.state ? `<p class="graph-state">${esc(stateName(item))}</p>` : ''}<p>${item.degree} connections${item.pinned ? ' · Pinned' : ''}</p><div class="graph-panel-actions">${item.href ? `<a data-open href="${esc(item.href)}">Open</a>` : ''}<button type="button" data-local>Focus on this item</button></div><h3>Connections</h3>${groups.size ? [...groups].map(([why, others]) => `<h4>${esc(why)}</h4><ul>${[...others].map(i => `<li><button type="button" class="graph-connection" data-item="${esc(i.id)}">${esc(i.label)}</button>${i.href ? `<a data-open href="${esc(i.href)}" aria-label="Open ${esc(i.label)}">Open</a>` : ''}</li>`).join('')}</ul>`).join('') : '<p class="soft">No recorded connections yet.</p>'}`;
  }
  function choose(id, focus = false) {
    const item = byId.get(id); if (!item) return;
    // Connections in the card may lead outside the current local view or filter.
    let viewChanged = false;
    if (hidden.delete(item.kind)) { viewChanged = true; root.querySelector(`[data-kind="${item.kind}"]`).setAttribute('aria-pressed', 'true'); save(); }
    if (localSet && !localSet.has(id)) { localRoot = id; viewChanged = true; }
    selected = id; hovered = null; tooltip.hidden = true; updateVisible(viewChanged); details();
    for (const button of list.querySelectorAll('[data-item]')) button.setAttribute('aria-pressed', String(button.dataset.item === selected));
    const area = mapArea();
    moveView({ x: area.x - item.x * view.k, y: area.y - item.y * view.k, k: view.k });
    if (focus) panel.focus({ preventScroll: true });
  }
  function clearSelection() { selected = hovered = null; tooltip.hidden = true; details(); for (const b of list.querySelectorAll('[data-item]')) b.setAttribute('aria-pressed', 'false'); requestDraw(); }
  function pinsChanged() { root.querySelector('[data-release]').hidden = !items.some(i => i.pinned); save(); }

  // Cooling follows d3-force: alpha decay .0228, velocity decay .4.
  function simulate() {
    alpha += (alphaTarget - alpha) * .0228; ticks++;
    const n = shown.length, count = Math.min(n, 400);
    const sample = n <= 400 ? shown : Array.from({ length: count }, (_, j) => shown[(j + ticks * 37) % n]);
    for (let a = 0; a < count; a++) for (let b = a + 1; b < count; b++) {
      const i = sample[a], j = sample[b];
      let dx = j.x - i.x, dy = j.y - i.y;
      if (Math.abs(dx) + Math.abs(dy) < .01) { dx = .1 * Math.cos(a + b); dy = .1 * Math.sin(a + b); }
      const force = 80 * settings.spread * alpha / Math.max(36, dx * dx + dy * dy);
      i.vx -= dx * force; i.vy -= dy * force; j.vx += dx * force; j.vy += dy * force;
    }
    for (let index = 0; index < Math.min(2400, shownLinks.length); index++) {
      const c = shownLinks[(index + ticks * 2400) % shownLinks.length], { a, b } = c;
      const dx = b.x - a.x, dy = b.y - a.y, distance = Math.hypot(dx, dy) || 1;
      const rest = (58 + 11 * Math.sqrt(Math.max(a.degree, b.degree))) * settings.length;
      const force = (distance - rest) / distance * .065 * alpha;
      const bias = a.degree / Math.max(1, a.degree + b.degree);
      a.vx += dx * force * (1 - bias); a.vy += dy * force * (1 - bias);
      b.vx -= dx * force * bias; b.vy -= dy * force * bias;
    }
    for (const i of shown) {
      if (i.pinned) { i.vx = i.vy = 0; continue; }
      i.vx = (i.vx - i.x * .009 * settings.centre * alpha) * .6;
      i.vy = (i.vy - i.y * .009 * settings.centre * alpha) * .6;
      i.x += clamp(i.vx, -12, 12); i.y += clamp(i.vy, -12, 12);
    }
    // Two local collision passes, independent of alpha, keep the cooled map readable.
    for (let pass = 0; pass < 2; pass++) {
      const space = grid(64);
      for (const i of shown) {
        const radius = i.radius + 10, box = { x: i.x - radius, y: i.y - radius, w: radius * 2, h: radius * 2 };
        for (const j of space.near(box)) {
          let dx = i.x - j.x, dy = i.y - j.y, distance = Math.hypot(dx, dy);
          if (distance < .001) { dx = 1; dy = .5; distance = Math.hypot(dx, dy); }
          const apart = radius + j.radius + 10;
          if (distance >= apart || i.pinned && j.pinned) continue;
          const push = (apart - distance) / distance * .9, share = i.pinned || j.pinned ? 1 : .5;
          if (!i.pinned) { i.x += dx * push * share; i.y += dy * push * share; }
          if (!j.pinned) { j.x -= dx * push * share; j.y -= dy * push * share; }
        }
        space.add(box, i);
      }
    }
  }
  function mapArea() {
    const cardWidth = !panel.hidden && width > 760 ? Math.min(300, width * .32) + 24 : 0;
    return { x: (width - cardWidth) / 2, y: height / 2, w: width - cardWidth - 64, h: height - (localRoot ? 150 : 96) };
  }
  function moveView(next, duration = 420) {
    glide = { x: 0, y: 0 };
    if (reduced) { view = next; tween = null; }
    else tween = { from: { ...view }, to: next, start: performance.now(), duration };
    requestDraw();
  }
  function targetView() { return tween?.to ?? view; }
  function zoom(factor, anchor = { x: width / 2, y: height / 2 }, smooth = true) {
    const base = targetView(), k = clamp(base.k * factor, .08, 6);
    const next = { k, x: anchor.x - (anchor.x - base.x) / base.k * k, y: anchor.y - (anchor.y - base.y) / base.k * k };
    if (smooth) moveView(next, 180); else { tween = null; view = next; requestDraw(); }
  }
  function fit(animate = true) {
    if (!shown.length) { moveView({ x: width / 2, y: height / 2, k: 1 }, 1); return; }
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (const i of shown) { const r = i.radius + 18; left = Math.min(left, i.x - r); right = Math.max(right, i.x + r); top = Math.min(top, i.y - r); bottom = Math.max(bottom, i.y + r); }
    const area = mapArea(), k = clamp(Math.min(area.w / Math.max(120, right - left), area.h / Math.max(120, bottom - top)), .08, 2);
    const next = { x: area.x - (left + right) / 2 * k, y: area.y - (top + bottom) / 2 * k, k };
    if (animate) moveView(next); else { view = next; tween = null; requestDraw(); }
  }
  function readColors() {
    const css = getComputedStyle(root); colors = { ink: css.getPropertyValue('--ink').trim(), sheet: css.getPropertyValue('--sheet').trim(), soft: css.getPropertyValue('--soft').trim(), line: css.getPropertyValue('--line').trim(), letter: css.getPropertyValue('--graph-letter').trim(), danger: css.getPropertyValue('--graph-danger').trim(), font: css.getPropertyValue('--body').trim() };
    for (const kind of Object.keys(kinds)) {
      colors[kind] = css.getPropertyValue(`--graph-${kind}`).trim();
      const sprite = document.createElement('canvas'); sprite.width = sprite.height = 128;
      const c = sprite.getContext('2d'), gradient = c.createRadialGradient(64, 64, 8, 64, 64, 64);
      gradient.addColorStop(0, colors[kind] + '55'); gradient.addColorStop(.4, colors[kind] + '20'); gradient.addColorStop(1, colors[kind] + '00');
      c.fillStyle = gradient; c.fillRect(0, 0, 128, 128); glows[kind] = sprite;
    }
    requestDraw();
  }
  function resize() {
    const r = canvas.getBoundingClientRect(), oldW = width, oldH = height;
    width = Math.max(1, r.width); height = Math.max(1, r.height); dpr = Math.min(3, window.devicePixelRatio || 1);
    canvas.width = Math.round(width * dpr); canvas.height = Math.round(height * dpr);
    const dx = (width - oldW) / 2, dy = (height - oldH) / 2;
    view.x += dx; view.y += dy;
    if (tween) { tween.from.x += dx; tween.to.x += dx; tween.from.y += dy; tween.to.y += dy; }
    if (autoFit && shown.length && width > 50 && height > 50) fit(false);
    requestDraw();
  }
  function shape(i, x, y, r) {
    ctx.beginPath();
    if (i.kind === 'task') ctx.roundRect(x - r, y - r, r * 2, r * 2, r * .34);
    else if (i.kind === 'skill' || i.kind === 'rules') {
      const sides = i.kind === 'skill' ? 4 : 6, offset = -Math.PI / 2;
      for (let n = 0; n < sides; n++) { const a = offset + n * Math.PI * 2 / sides; const px = x + Math.cos(a) * r, py = y + Math.sin(a) * r; if (n) ctx.lineTo(px, py); else ctx.moveTo(px, py); }
      ctx.closePath();
    } else ctx.arc(x, y, r, 0, Math.PI * 2);
  }
  function curve(c, positions) {
    const a = positions.get(c.a.id), b = positions.get(c.b.id); if (!a || !b) return null;
    const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1;
    const bend = Math.min(28, d * .1) * c.bend;
    const control = { x: (a.x + b.x) / 2 - dy / d * bend, y: (a.y + b.y) / 2 + dx / d * bend };
    const aDist = Math.hypot(control.x - a.x, control.y - a.y) || 1, bDist = Math.hypot(control.x - b.x, control.y - b.y) || 1;
    return { a: { x: a.x + (control.x - a.x) / aDist * (a.r + 2), y: a.y + (control.y - a.y) / aDist * (a.r + 2) }, b: { x: b.x + (control.x - b.x) / bDist * (b.r + 2), y: b.y + (control.y - b.y) / bDist * (b.r + 2) }, control };
  }
  function render(now) {
    frame = 0; if (!running()) return;
    const idle = !reduced && settings.idle && !drag && !pointers.size && now - lastActivity >= 4000;
    const animating = !reduced && (alpha > .002 || alphaTarget || tween || Math.hypot(glide.x, glide.y) > .1);
    // Settled ambient drawing runs at 30fps. No permanent RAF when still.
    if (!animating && (idle || !reduced && hasProgress || idleMix > .001) && now - lastFrame < 1000 / 30 && !dirty) { frame = requestAnimationFrame(render); return; }
    const dt = Math.min(64, now - (lastFrame || now - 16)); lastFrame = now;
    if (Math.abs(dpr - Math.min(3, window.devicePixelRatio || 1)) > .01) { resize(); cancelAnimationFrame(frame); frame = 0; }
    if (!reduced && (alpha > .002 || alphaTarget)) { simulate(); dirty = true; if (autoFit && alpha <= .002 && !alphaTarget && !tween) fit(); } // once it settles untouched, fill the space
    if (tween) {
      const t = clamp((now - tween.start) / tween.duration, 0, 1), ease = 1 - (1 - t) ** 3;
      for (const key of ['x', 'y', 'k']) view[key] = tween.from[key] + (tween.to[key] - tween.from[key]) * ease;
      if (t === 1) tween = null;
      dirty = true;
    }
    if (!drag && !reduced && Math.hypot(glide.x, glide.y) > .1) {
      view.x += glide.x * dt / 16.67; view.y += glide.y * dt / 16.67;
      const decay = .88 ** (dt / 16.67); glide.x *= decay; glide.y *= decay; dirty = true;
    }
    const oldMix = idleMix;
    idleMix = reduced ? 0 : idleMix + ((idle ? 1 : 0) - idleMix) * Math.min(1, dt / 280);
    if (Math.abs(idleMix - (idle ? 1 : 0)) < .002) idleMix = idle ? 1 : 0;
    if (dirty || idle || !reduced && hasProgress || oldMix !== idleMix) draw(now, idle);
    dirty = false;
    if (idle || idleMix > 0 || !reduced && (hasProgress || alpha > .002 || alphaTarget || tween || Math.hypot(glide.x, glide.y) > .1)) frame = requestAnimationFrame(render);
  }
  function draw(now, idle) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, width, height);
    const active = hovered ?? selected, neighbors = new Set([...(adjacent.get(selected) ?? []), ...(adjacent.get(hovered) ?? [])]), positions = new Map();
    const bright = i => !active || i.id === selected || i.id === hovered || neighbors.has(i.id) || query && matches(i);
    hitGrid = grid(64); screenItems = [];
    for (const i of shown) {
      const drift = i.pinned || drag?.id === i.id ? 0 : Math.min(3, view.k * 6) * idleMix;
      const p = { x: view.x + i.x * view.k + Math.sin(now / 7300 + i.phase) * drift, y: view.y + i.y * view.k + Math.cos(now / 9100 + i.phase * 1.7) * drift, r: Math.max(i.kind === 'file' ? 3.5 : 8, i.radius * Math.max(view.k, .55)), item: i };
      positions.set(i.id, p);
      if (p.x + p.r < -80 || p.y + p.r < -40 || p.x - p.r > width + 80 || p.y - p.r > height + 40) continue;
      screenItems.push(p); const r = Math.max(10, p.r + 5); hitGrid.add({ x: p.x - r, y: p.y - r, w: r * 2, h: r * 2 }, p);
    }
    const curves = new Map();
    for (const c of shownLinks) {
      const line = curve(c, positions); if (!line) continue; curves.set(c, line);
      const involved = !active || [selected, hovered].some(id => id && (c.a.id === id || c.b.id === id));
      ctx.globalAlpha = involved ? (active ? .65 : .27) : .04;
      const gradient = ctx.createLinearGradient(line.a.x, line.a.y, line.b.x, line.b.y); gradient.addColorStop(0, colors[c.a.kind]); gradient.addColorStop(1, colors[c.b.kind]);
      ctx.strokeStyle = gradient; ctx.lineWidth = .8 + Math.min(2.5, (c.count - 1) * .6);
      ctx.beginPath(); ctx.moveTo(line.a.x, line.a.y); ctx.quadraticCurveTo(line.control.x, line.control.y, line.b.x, line.b.y); ctx.stroke();
    }
    if (idle && shownLinks.length && now - lastParticle > 1100 && particles.length < 8) {
      particles.push({ link: shownLinks[Math.floor(Math.random() * shownLinks.length)], start: now, duration: 6500 + Math.random() * 5000 }); lastParticle = now;
    }
    particles = particles.filter(p => now - p.start < p.duration && curves.has(p.link));
    for (const p of particles) {
      const t = (now - p.start) / p.duration, c = curves.get(p.link), u = 1 - t;
      const x = u * u * c.a.x + 2 * u * t * c.control.x + t * t * c.b.x, y = u * u * c.a.y + 2 * u * t * c.control.y + t * t * c.b.y;
      ctx.globalAlpha = Math.sin(t * Math.PI) * .6 * idleMix; ctx.fillStyle = colors[p.link.a.kind]; ctx.beginPath(); ctx.arc(x, y, 1.8, 0, Math.PI * 2); ctx.fill();
    }
    for (const p of screenItems) {
      const i = p.item, opacity = bright(i) ? 1 : .15, r = Math.max(1.2, p.r), color = colors[i.kind];
      ctx.globalAlpha = opacity * (.65 + idleMix * Math.sin(now / 2200 + i.phase) * .22);
      const glow = Math.max(13, r * 3); ctx.drawImage(glows[i.kind], p.x - glow, p.y - glow, glow * 2, glow * 2);
      ctx.globalAlpha = opacity; shape(i, p.x, p.y, r); ctx.fillStyle = color; ctx.fill();
      if (i.kind === 'file') { ctx.beginPath(); ctx.arc(p.x, p.y, r * .65, 0, Math.PI * 2); ctx.fillStyle = colors.sheet; ctx.fill(); }
      if (i.id === active || query && matches(i)) { shape(i, p.x, p.y, r + 3); ctx.lineWidth = i.id === active ? 2 : 1.5; ctx.strokeStyle = colors.ink; ctx.stroke(); }
      if (i.kind === 'task' && i.state !== 'done' && i.state !== 'cancelled') {
        const busy = ['planning', 'running', 'checking', 'landing'].includes(i.state), waiting = i.state === 'waiting', stuck = i.state === 'stuck';
        if (busy || waiting || stuck) {
          const pulse = busy && !reduced ? (Math.sin(now / 1300 + i.phase) + 1) * 1.8 : 0;
          ctx.beginPath(); ctx.arc(p.x, p.y, r + 4 + pulse, 0, Math.PI * 2); ctx.strokeStyle = stuck ? colors.danger : waiting ? colors.rules : color; ctx.lineWidth = 1.6;
          if (waiting) ctx.setLineDash([3, 3]); else if (stuck) ctx.setLineDash([1, 2]);
          ctx.stroke(); ctx.setLineDash([]);
        }
      }
      if (r >= 7) { ctx.fillStyle = i.kind === 'file' ? color : colors.letter; ctx.font = `700 ${clamp(r * .9, 9, 15)}px ${colors.font}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(kinds[i.kind][1], p.x, p.y + .5); }
      if (i.pinned) { ctx.beginPath(); ctx.arc(p.x + r * .72, p.y - r * .72, 2.8, 0, Math.PI * 2); ctx.fillStyle = colors.ink; ctx.fill(); ctx.strokeStyle = colors.sheet; ctx.lineWidth = 1; ctx.stroke(); }
    }
    drawLabels(screenItems, bright, neighbors);
    ctx.globalAlpha = 1;
    const scaleLabel = root.querySelector('[data-scale]'), percentage = `${Math.round(view.k * 100)}%`;
    if (scaleLabel.textContent !== percentage) scaleLabel.textContent = percentage;
    const caption = root.querySelector('[data-caption]'), captionText = !shown.length ? 'No items in this view' : idle ? 'A little life between the lines' : localRoot ? `A closer look · ${depth} ${depth === 1 ? 'step' : 'steps'}` : 'A map of your project';
    if (caption.textContent !== captionText) caption.textContent = captionText;
    root.classList.toggle('graph-is-idle', idle);
  }
  function drawLabels(points, bright, neighbors) {
    const occupied = grid(64), placed = grid(64);
    if (!panel.hidden && width > 760) { const box = { x: width - panel.offsetWidth - 16, y: 16, w: panel.offsetWidth, h: panel.offsetHeight }; placed.add(box, box); }
    if (localRoot) { const bar = root.querySelector('.graph-local'), box = { x: 16, y: 16, w: bar.offsetWidth, h: bar.offsetHeight }; placed.add(box, box); }
    for (const p of points) { const r = p.r + 5; const box = { x: p.x - r, y: p.y - r, w: r * 2, h: r * 2 }; occupied.add(box, box); }
    const priority = i => i.id === selected ? 100000 : i.id === hovered ? 90000 : neighbors.has(i.id) ? 80000 : query && matches(i) ? 70000 : i.degree;
    const ordered = [...points].sort((a, b) => priority(b.item) - priority(a.item) || a.item.label.localeCompare(b.item.label));
    const fontSize = clamp(11 + Math.log2(Math.max(1, view.k)), 11, 14);
    ctx.font = `500 ${fontSize}px ${colors.font}`; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
    for (const p of ordered) {
      const i = p.item, important = priority(i) >= 70000;
      const threshold = i.kind === 'file' ? .95 : -1;
      const fade = important ? 1 : clamp((view.k - threshold) / .35, 0, 1);
      if (!fade || !bright(i)) continue;
      const text = shortName(i), w = ctx.measureText(text).width + 10, h = fontSize + 8, gap = p.r + 9;
      const candidates = [{ x: p.x + gap, y: p.y - h / 2, w, h }, { x: p.x - gap - w, y: p.y - h / 2, w, h }, { x: p.x - w / 2, y: p.y + gap, w, h }, { x: p.x - w / 2, y: p.y - gap - h, w, h }];
      const box = candidates.find(b => b.x >= 8 && b.y >= 8 && b.x + w <= width - 8 && b.y + h <= height - 8 && ![...occupied.near(b), ...placed.near(b)].some(other => overlap(b, other)));
      if (!box) continue;
      placed.add(box, box); ctx.globalAlpha = fade * .9; ctx.fillStyle = colors.sheet; ctx.beginPath(); ctx.roundRect(box.x, box.y, w, h, 4); ctx.fill();
      ctx.globalAlpha = fade; ctx.fillStyle = colors.ink; ctx.fillText(text, box.x + 5, box.y + h / 2);
    }
  }
  function hit(p) {
    let found = null, best = Infinity;
    for (const candidate of hitGrid.near({ x: p.x, y: p.y, w: 0, h: 0 })) {
      const d = Math.hypot(candidate.x - p.x, candidate.y - p.y);
      if (d <= Math.max(10, candidate.r + 4) && d < best) { best = d; found = candidate.item; }
    }
    return found;
  }
  function showHover(item, p) {
    const changed = hovered !== (item?.id ?? null);
    if (changed) { hovered = item?.id ?? null; requestDraw(); }
    canvas.style.cursor = item ? 'pointer' : 'grab'; tooltip.hidden = !item;
    if (!item) return;
    if (changed || tooltip.dataset.item !== item.id) {
      tooltip.dataset.item = item.id;
      tooltip.innerHTML = `<strong>${esc(item.label)}</strong><span>${esc(kinds[item.kind][2])}${item.state ? ` · ${esc(stateName(item))}` : ''}</span><span>${item.degree} connections${item.pinned ? ' · Pinned' : ''}</span>`;
    }
    const w = tooltip.offsetWidth, h = tooltip.offsetHeight;
    tooltip.style.left = `${clamp(p.x + 16, 8, Math.max(8, width - w - 8))}px`;
    tooltip.style.top = `${clamp(p.y + 18, 8, Math.max(8, height - h - 8))}px`;
  }
  listen(root, 'pointerdown', activity);
  listen(root, 'pointermove', activity, { passive: true });
  listen(root, 'keydown', e => { activity(); if (e.key === 'Escape' && e.target !== canvas) { clearSelection(); if (root.classList.contains('graph-fullscreen')) { root.classList.remove('graph-fullscreen'); fullScreenChanged(); } } });
  listen(root, 'focusin', e => { activity(); const id = e.target.dataset?.item; if (id) { hovered = id; requestDraw(); } });
  listen(root, 'focusout', () => { hovered = null; requestDraw(); });
  listen(root, 'click', async e => {
    const button = e.target.closest('button, [data-open]'); if (!button) return;
    activity();
    if (button.dataset.item) choose(button.dataset.item, !!button.closest('.graph-panel'));
    else if (button.dataset.kind) {
      const kind = button.dataset.kind; hidden.has(kind) ? hidden.delete(kind) : hidden.add(kind);
      button.setAttribute('aria-pressed', String(!hidden.has(kind))); updateVisible(); reheat(.35); save();
    } else if (button.dataset.zoom) zoom(button.dataset.zoom === 'in' ? 1.25 : .8);
    else if (button.hasAttribute('data-arrange')) { reheat(1); }
    else if (button.hasAttribute('data-fit')) fit();
    else if (button.hasAttribute('data-clear')) { clearSelection(); canvas.focus({ preventScroll: true }); }
    else if (button.hasAttribute('data-release')) { for (const i of items) i.pinned = false; pinsChanged(); details(); reheat(.5); }
    else if (button.hasAttribute('data-local') && selected) { localRoot = selected; updateVisible(); fit(); }
    else if (button.hasAttribute('data-everything')) { localRoot = null; updateVisible(); fit(); }
    else if (button.hasAttribute('data-full')) {
      try {
        if (document.fullscreenElement === root) await document.exitFullscreen();
        else if (root.requestFullscreen) await root.requestFullscreen();
        else { root.classList.toggle('graph-fullscreen'); fullScreenChanged(); }
      } catch { root.classList.toggle('graph-fullscreen'); fullScreenChanged(); }
    } else if (button.hasAttribute('data-open') && go && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
      e.preventDefault(); e.stopPropagation(); go(button.getAttribute('href'));
    }
  });
  listen(search, 'input', () => { activity(); query = search.value.toLowerCase().trim(); browse(); requestDraw(); });
  listen(search, 'keydown', e => {
    if (e.key !== 'Enter') return;
    const best = shown.filter(matches).sort((a, b) => {
      const rank = i => i.label.toLowerCase() === query ? 3 : i.label.toLowerCase().startsWith(query) ? 2 : 1;
      return rank(b) - rank(a) || b.degree - a.degree;
    })[0];
    if (best) { e.preventDefault(); choose(best.id, true); }
  });
  for (const input of root.querySelectorAll('[data-force]')) listen(input, 'input', () => { activity(); settings[input.dataset.force] = Number(input.value); reheat(.6); save(); });
  listen(root.querySelector('[data-idle]'), 'change', e => { settings.idle = e.target.checked; activity(); save(); });
  listen(root.querySelector('[data-depth]'), 'input', e => { activity(); depth = Number(e.target.value); root.querySelector('[data-depth-value]').textContent = depth; updateVisible(); fit(); });
  listen(canvas, 'wheel', e => {
    e.preventDefault(); activity();
    const pixels = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? height : 1);
    zoom(Math.exp(-clamp(pixels, -250, 250) * .0025), point(e));
  }, { passive: false });
  listen(canvas, 'keydown', e => {
    let handled = true;
    if (e.key === '+' || e.key === '=') zoom(1.25);
    else if (e.key === '-' || e.key === '_') zoom(.8);
    else if (e.key === '0') fit();
    else if (e.key === 'Escape') { clearSelection(); if (root.classList.contains('graph-fullscreen')) { root.classList.remove('graph-fullscreen'); fullScreenChanged(); } }
    else if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
      const next = { ...targetView() }, amount = e.shiftKey ? 120 : 48;
      next.x += e.key === 'ArrowLeft' ? amount : e.key === 'ArrowRight' ? -amount : 0;
      next.y += e.key === 'ArrowUp' ? amount : e.key === 'ArrowDown' ? -amount : 0;
      moveView(next, 140);
    } else handled = false;
    if (handled) { e.preventDefault(); activity(); }
  });
  listen(canvas, 'pointerdown', e => {
    if (e.button !== 0) return;
    activity(); canvas.focus({ preventScroll: true }); tween = null; glide = { x: 0, y: 0 };
    const p = point(e); pointers.set(e.pointerId, p); try { canvas.setPointerCapture(e.pointerId); } catch { /* capture is a nicety; selection must still work without it */ } tooltip.hidden = true;
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      if (drag?.moved && drag.id) { pinsChanged(); details(); }
      alphaTarget = 0; drag = null;
      pinch = { distance: Math.hypot(a.x - b.x, a.y - b.y), middle: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } }; return;
    }
    if (pointers.size > 2) return;
    const item = hit(p);
    drag = { pointerId: e.pointerId, id: item?.id, last: p, origin: p, moved: false, time: performance.now(), velocity: { x: 0, y: 0 } };
  });
  listen(canvas, 'pointermove', e => {
    const p = point(e);
    if (!pointers.has(e.pointerId)) { showHover(hit(p), p); return; }
    pointers.set(e.pointerId, p);
    if (pointers.size >= 2 && pinch) {
      const [a, b] = [...pointers.values()], distance = Math.hypot(a.x - b.x, a.y - b.y), middle = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      // Preserve the world point under the old midpoint as both fingers move.
      const anchor = world(pinch.middle), k = clamp(view.k * distance / Math.max(1, pinch.distance), .08, 6);
      view = { k, x: middle.x - anchor.x * k, y: middle.y - anchor.y * k }; pinch = { distance, middle }; requestDraw(); return;
    }
    if (!drag || drag.pointerId !== e.pointerId) return;
    const now = performance.now(), elapsed = Math.max(8, now - drag.time), dx = p.x - drag.last.x, dy = p.y - drag.last.y;
    if (Math.hypot(p.x - drag.origin.x, p.y - drag.origin.y) > 4) drag.moved = true;
    if (drag.moved && drag.id) {
      const i = byId.get(drag.id), w = world(p); i.pinned = true; i.x = w.x; i.y = w.y; i.vx = i.vy = 0;
      alphaTarget = reduced ? 0 : .3; if (reduced) requestDraw(); else reheat(.3); canvas.style.cursor = 'grabbing';
    } else if (drag.moved) {
      view.x += dx; view.y += dy; drag.velocity = { x: clamp(dx / elapsed * 16.67, -35, 35), y: clamp(dy / elapsed * 16.67, -35, 35) }; canvas.style.cursor = 'grabbing'; requestDraw();
    }
    drag.last = p; drag.time = now;
  });
  function release(e) {
    if (!pointers.has(e.pointerId)) return;
    const ending = drag, wasPinching = !!pinch; pointers.delete(e.pointerId);
    if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    drag = null; pinch = null; alphaTarget = 0; canvas.style.cursor = 'grab';
    if (ending?.moved && ending.id) { pinsChanged(); details(); if (reduced) reheat(.3); }
    else if (ending?.moved && e.type === 'pointerup' && performance.now() - ending.time < 100 && !reduced) glide = ending.velocity;
    if (ending && !ending.moved && !wasPinching && e.type === 'pointerup') {
      const now = performance.now();
      const double = lastTap && now - lastTap.time < 340 && (!ending.id || lastTap.id === ending.id) && Math.hypot(ending.last.x - lastTap.x, ending.last.y - lastTap.y) < 12;
      const item = byId.get(double ? lastTap.id : ending.id);
      if (double) {
        lastTap = null;
        if (item) { item.pinned = false; pinsChanged(); details(); reheat(.4); }
        else fit();
      } else {
        lastTap = { id: ending.id, x: ending.last.x, y: ending.last.y, time: now };
        if (item) choose(item.id); else clearSelection();
      }
    }
    // A remaining finger after a pinch starts a fresh background pan, never a click.
    if (pointers.size === 1) { const [pointerId, p] = [...pointers][0]; drag = { pointerId, last: p, origin: p, moved: true, time: performance.now(), velocity: { x: 0, y: 0 } }; }
    activity();
  }
  listen(canvas, 'pointerup', release); listen(canvas, 'pointercancel', release); listen(canvas, 'lostpointercapture', release);
  listen(canvas, 'pointerleave', () => { if (!drag) { hovered = null; tooltip.hidden = true; requestDraw(); } });
  function fullScreenChanged() {
    const full = document.fullscreenElement === root || root.classList.contains('graph-fullscreen'), button = root.querySelector('[data-full]');
    button.setAttribute('aria-pressed', String(full)); button.textContent = full ? 'Exit full screen' : 'Full screen';
    resize(); fit();
  }
  listen(document, 'fullscreenchange', fullScreenChanged);
  function suspend() {
    cancelAnimationFrame(frame); frame = 0; clearTimeout(idleTimer); particles = []; idleMix = 0;
    if (drag?.id && drag.moved) pinsChanged();
    drag = pinch = null; pointers.clear(); alphaTarget = 0; glide = { x: 0, y: 0 }; if (tween) view = tween.to; tween = null; tooltip.hidden = true; hovered = null;
  }
  listen(document, 'visibilitychange', () => { if (document.hidden) suspend(); else { lastFrame = 0; lastActivity = performance.now(); requestDraw(); armIdle(); } });
  listen(motion, 'change', () => {
    reduced = motion.matches; idleMix = 0; particles = []; glide = { x: 0, y: 0 };
    if (reduced) { alphaTarget = 0; if (tween) view = tween.to; tween = null; if (alpha > .002) { for (let n = 0; n < 150; n++) simulate(); alpha = 0; } }
    root.querySelector('[data-motion]').textContent = reduced ? 'Motion is off in your device settings.' : ''; activity();
  });
  listen(systemTheme, 'change', readColors);
  listen(window, 'resize', resize);
  const themeObserver = new MutationObserver(readColors); themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] });
  const resizeObserver = new ResizeObserver(resize); resizeObserver.observe(canvas);
  const intersectionObserver = new IntersectionObserver(entries => {
    onScreen = entries[0].isIntersecting;
    if (!onScreen) suspend(); else { lastFrame = 0; lastActivity = performance.now(); if (autoFit) { resize(); } requestDraw(); armIdle(); }
  }); intersectionObserver.observe(canvas);

  async function reload() {
    const version = ++generation;
    try {
      const data = await api(`/api/projects/${encodeURIComponent(id)}/graph`);
      if (disposed || !host.isConnected || version !== generation) return;
      const signature = JSON.stringify([data.nodes, data.edges]); if (signature === fingerprint) return;
      const first = !fingerprint; fingerprint = signature;
      const previous = byId;
      items = data.nodes.filter(i => kinds[i.kind]).map((item, n) => {
        const old = previous.get(item.id), pin = storedPins[item.id], validPin = Array.isArray(pin) && pin.length === 2 && pin.every(v => Number.isFinite(v) && Math.abs(v) < 1e6);
        const angle = n * 2.399963, radius = 25 * Math.sqrt(n + 1);
        return { ...item, x: old?.x ?? (validPin ? pin[0] : Math.cos(angle) * radius), y: old?.y ?? (validPin ? pin[1] : Math.sin(angle) * radius), vx: 0, vy: 0, pinned: old?.pinned ?? validPin, radius: 5, degree: 0, phase: n * 2.399963 };
      });
      byId = new Map(items.map(i => [i.id, i])); adjacent = new Map(items.map(i => [i.id, new Set()]));
      connections = data.edges.filter(c => byId.has(c.from) && byId.has(c.to) && c.from !== c.to);
      const pairs = new Map();
      for (const c of connections) {
        adjacent.get(c.from).add(c.to); adjacent.get(c.to).add(c.from);
        const [from, to] = [c.from, c.to].sort(), key = JSON.stringify([from, to]);
        if (pairs.has(key)) pairs.get(key).count++;
        else pairs.set(key, { a: byId.get(from), b: byId.get(to), count: 1, bend: pairs.size % 2 ? 1 : -1 });
      }
      links = [...pairs.values()];
      const maxDegree = items.reduce((max, i) => Math.max(max, adjacent.get(i.id).size), 1);
      for (const i of items) { i.degree = adjacent.get(i.id).size; i.radius = 5 + 17 * Math.sqrt(i.degree / maxDegree); }
      if (!byId.has(selected)) selected = null;
      if (!byId.has(localRoot)) localRoot = null;
      hovered = null; tooltip.hidden = true; particles = [];
      for (const kind of Object.keys(kinds)) root.querySelector(`[data-kind-count="${kind}"]`).textContent = items.filter(i => i.kind === kind).length;
      status.className = ''; details(); updateVisible(); pinsChanged();
      alpha = 1; alphaTarget = 0;
      // Open on an already settled map; subsequent refreshes retain the current view.
      if (first || reduced) { for (let n = 0; n < 150; n++) simulate(); if (reduced) alpha = 0; }
      if (first) {
        resize(); fit(false);
        if (!reduced) { const fitted = { ...view }; view = { k: fitted.k * .93, x: width / 2 + (fitted.x - width / 2) * .93, y: height / 2 + (fitted.y - height / 2) * .93 }; moveView(fitted, 550); }
      }
      requestDraw(); armIdle();
    } catch (error) {
      if (!disposed && version === generation) { status.textContent = `Could not load the map: ${error.message}`; status.className = 'inline-error'; }
    }
  }
  readColors(); resize(); reload();
  return { reload, unmount() {
    disposed = true; generation++; cancelAnimationFrame(frame); clearTimeout(idleTimer); clearTimeout(saveTimer);
    // Flush final pin locations without retaining the detached graph through a timer.
    try { if (fingerprint) localStorage.setItem(storageKey, JSON.stringify({ ...settings, hidden: [...hidden], pins: Object.fromEntries(items.filter(i => i.pinned).map(i => [i.id, [i.x, i.y]])) })); } catch { /* Optional storage. */ }
    abort.abort(); resizeObserver.disconnect(); intersectionObserver.disconnect(); themeObserver.disconnect();
    if (document.fullscreenElement === root) document.exitFullscreen().catch(() => {});
  } };
}
