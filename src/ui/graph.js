import { groupedGraphSize, groupGraphFiles } from './graph-folders.js';

// A small, dependency-free map. World coordinates are always CSS pixels at zoom 1;
// only the canvas backing store uses device pixels. Positive camera depth is away
// from the viewer: turn around Y first, then X. Inverse uses the reverse order.
const TAU = Math.PI * 2, MAX_TILT = Math.PI * 4 / 9;
const viewKeys = ['x', 'y', 'k', 'yaw', 'pitch'];
const progressStates = new Set(['planning', 'running', 'checking', 'landing']);
const depthOrder = (a, b) => b.z - a.z || Number(!!a.item) - Number(!!b.item) || a.order - b.order;
const shortest = angle => Math.atan2(Math.sin(angle), Math.cos(angle));
function rotation(view, flat, out) {
  out.cy = Math.cos(flat ? 0 : view.yaw); out.sy = Math.sin(flat ? 0 : view.yaw);
  out.cp = Math.cos(flat ? 0 : view.pitch); out.sp = Math.sin(flat ? 0 : view.pitch);
  return out;
}
function turnPoint(p, c, out) {
  const x = c.cy * p.x + c.sy * p.z, z = -c.sy * p.x + c.cy * p.z;
  out.x = x; out.y = c.cp * p.y - c.sp * z; out.z = c.sp * p.y + c.cp * z;
  return out;
}
function unproject(p, depth, view, c, focal, out) {
  const scale = focal / (focal + depth), x = (p.x - view.x) / (view.k * scale), y = (p.y - view.y) / (view.k * scale);
  const z = -c.sp * y + c.cp * depth;
  out.x = c.cy * x - c.sy * z; out.y = c.cp * y + c.sp * depth; out.z = c.sy * x + c.cy * z;
  return out;
}
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const kinds = { task: ['Tasks', 'T', 'Project task'], note: ['Notes', 'N', 'Project note'], skill: ['Skills', 'S', 'Agent skill'], rules: ['Rules', 'R', 'Project rules'], file: ['Files', 'F', 'Source file or folder'] };
const areaTokens = ['pc-blue', 'pc-teal', 'pc-plum', 'pc-sage', 'graph-blue-soft'];
const otherAreaToken = 'chart-4';
const palettes = {
  Kind: {
    ui: ['UI and styling', 'pc-blue'], logic: ['App logic', 'pc-teal'], native: ['Native and build', 'pc-plum'],
    deps: ['Dependencies', 'chart-4'], data: ['Data and database', 'pc-sage'], tests: ['Tests', 'graph-blue-soft'],
    refactor: ['Refactor', 'graph-teal-light'], research: ['Research and reports', 'graph-plum-light'], foreman: ['Foreman worker and state', 'graph-blue-deep'],
  },
  Trouble: {
    clear: ['Went straight through', 'graph-trouble-0'], some: ['One extra round or stop', 'graph-trouble-1'],
    several: ['Two extra rounds or stops', 'graph-trouble-2'], many: ['Many rounds or stops', 'graph-trouble-3'],
  },
};
const colourModes = ['Area', ...Object.keys(palettes)];

function graphAreas({ nodes, edges }) {
  const counts = new Map(), totals = new Map();
  const mostChanged = ([a, n], [b, m]) => m - n || (a ?? '').localeCompare(b ?? '');
  for (const { from, to, why } of edges) {
    if (!from.startsWith('task:') || !to.startsWith('file:') || why !== 'Changed this file') continue;
    const parts = to.slice(5).split('/');
    const start = parts[0] === 'src' ? 1 : 0;
    const area = parts.length > start + 1 ? parts[start] : null;
    if (!counts.has(from)) counts.set(from, new Map());
    const task = counts.get(from);
    task.set(area, (task.get(area) ?? 0) + 1);
    if (area !== null) totals.set(area, (totals.get(area) ?? 0) + 1);
  }
  const byTask = new Map([...counts].map(([id, task]) => [id, [...task].sort(mostChanged)[0][0]]));
  const colours = new Map([...totals].sort(mostChanged).slice(0, areaTokens.length)
    .map(([area], index) => [area, areaTokens[index]]));
  if (nodes.some(item => item.kind === 'task' && !colours.has(byTask.get(item.id)))) colours.set(null, otherAreaToken);
  return { byTask, colours };
}

function taskTones(item, areaToken) {
  const rounds = item.extraReviewRounds ?? 0;
  const trouble = rounds + Math.max(item.stuckStops ?? 0, Number(item.state === 'stuck'));
  return { Area: areaToken, Kind: Object.hasOwn(palettes.Kind, item.category) ? item.category : 'logic',
    Trouble: ['clear', 'some', 'several', 'many'][Math.min(3, trouble)] };
}

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const overlap = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
// Screen-space occupancy for label placement.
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
  const settings = { spread: clamp(Number(saved.spread) || 1, .3, 2.5), length: clamp(Number(saved.length) || 1, .5, 2), centre: clamp(Number(saved.centre) || 1, .2, 2), idle: saved.idle !== false, flat: saved.flat === true, colour: colourModes.includes(saved.colour) ? saved.colour : 'Area' };
  const hidden = new Set(Array.isArray(saved.hidden) ? saved.hidden.filter(k => Object.hasOwn(kinds, k) && k !== 'file') : []);
  if (saved.files !== true) hidden.add('file');
  const storedPins = saved.pins && typeof saved.pins === 'object' ? saved.pins : {};
  const abort = new AbortController(), listen = (el, event, fn, opts = {}) => el.addEventListener(event, fn, { ...opts, signal: abort.signal });
  const motion = matchMedia('(prefers-reduced-motion: reduce)'), systemTheme = matchMedia('(prefers-color-scheme: dark)');
  let reduced = motion.matches, disposed = false, onScreen = true, loading, fingerprint = '';
  let graphData, areas, large = false, idleSize = 0, showAllFiles = false, expandedFolder = null;
  let simulationScope = null;
  let autoFit = true; // until the owner touches the map, it keeps itself fitted to its space
  let items = [], connections = [], links = [], shown = [], shownLinks = [], byId = new Map(), adjacent = new Map();
  let selected = null, hovered = null, localRoot = null, depth = 1, localSet = null, query = '';
  let width = 900, height = 560, dpr = 1, colors = {}, screenItems = [], paintOrder = [], labelOrder = [];
  // x/y are the screen centre plus pan; k is distance zoom (1 at focal).
  let view = { x: 450, y: 280, k: 1, yaw: 0, pitch: 0 }, tween = null, glide = { x: 0, y: 0 }, alpha = 0, ticks = 0;
  const camera = {}, scratch = {}, inverse = {};
  let focal = 900, spin = { x: 0, y: 0 }, neighbors = new Set(), neighborSelected = undefined, neighborHovered = undefined, labelTime = -Infinity, fitPending = false;
  let frame = 0, dirty = true, lastFrame = 0, lastActivity = performance.now(), idleTimer = 0, wasIdle = false, driftTime = 0;
  let drag = null, pinch = null, pointers = new Map(), lastTap = null, saveTimer = 0;

  host.innerHTML = `<section class="project-graph" aria-label="Project map">
    <div class="graph-tools"><div class="graph-search"><label for="graph-search">Find an item</label><input id="graph-search" type="search" placeholder="Search names and paths" autocomplete="off"></div>
      <div class="graph-actions"><div class="graph-mode" role="group" aria-label="Map view"><button type="button" data-mode="3d" aria-pressed="${!settings.flat}">3D</button><button type="button" data-mode="flat" aria-pressed="${settings.flat}">Flat</button></div><button type="button" data-arrange>Arrange again</button><button type="button" data-fit>Fit</button><button type="button" data-release hidden>Release all</button><button type="button" data-full aria-pressed="false">Full screen</button></div></div>
    <div class="graph-legend" role="group" aria-label="Show or hide kinds of items">${Object.entries(kinds).map(([kind, [name, letter]]) => `<button type="button" class="graph-key graph-${kind}" data-kind="${kind}" aria-pressed="${!hidden.has(kind)}"><b aria-hidden="true">${letter}</b> ${name} <span data-kind-count="${kind}">0</span></button>`).join('')}</div>
    <div class="graph-actions" data-folders hidden><button type="button" class="quiet" data-files aria-describedby="graph-folder-hint">Show all files</button><span class="hint" id="graph-folder-hint"></span></div>
    <div class="graph-actions graph-motion"><label>Colour by <select data-colour>${colourModes.map(mode => `<option ${mode === settings.colour ? 'selected' : ''}>${mode}</option>`).join('')}</select></label>
      <label class="graph-switch"><input type="checkbox" role="switch" data-idle ${settings.idle ? '' : 'checked'} aria-describedby="graph-motion-hint"> Pause motion</label>
      <span class="hint" id="graph-motion-hint" data-motion></span></div>
    <div class="graph-legend graph-task-legend" aria-label="Task colours" data-task-legend></div>
    <p class="hint">Amber ring: waiting on you. Red ring: stuck or failed. Soft pulse: in progress while idle.</p>
    <div class="graph-options"><details class="adv graph-layout-controls"><summary>Layout</summary><div class="graph-sliders">${[['spread', 'Spread', .3, 2.5], ['length', 'Connection length', .5, 2], ['centre', 'Pull to centre', .2, 2]].map(([key, title, min, max]) => `<label>${title}<input type="range" data-force="${key}" min="${min}" max="${max}" step="0.05" value="${settings[key]}"></label>`).join('')}</div></details><p data-status role="status">Loading the map…</p></div>
    <div class="graph-stage"><canvas class="graph-canvas" tabindex="0" role="img" aria-label="Project map, loading" aria-describedby="graph-help"></canvas>
      <div class="graph-map-tools" aria-label="Map controls"><button type="button" data-zoom="in" aria-label="Zoom in">+</button><button type="button" data-zoom="out" aria-label="Zoom out">−</button><span data-scale aria-hidden="true">100%</span></div>
      <div class="graph-local" hidden><span data-local-name></span><label>Depth <input type="range" data-depth min="1" max="3" step="1" value="1"><output data-depth-value>1</output></label><button type="button" data-everything>Show everything</button></div>
      <div class="graph-hover" role="tooltip" hidden></div><section class="graph-panel" tabindex="-1" aria-label="Selected item" hidden></section>
      <div class="graph-caption" aria-hidden="true"><span class="graph-live-dot"></span><span data-caption>A map of your project</span></div>
    </div>
    <p class="graph-help" id="graph-help">Drag to turn in 3D or pan in Flat. Shift-drag, right-drag or use two fingers to pan. Scroll or pinch to zoom. Double-click empty space to fit and face front. Drag an item to pin it; double-click it to release. Keyboard: + / − to zoom, 0 to fit, arrows to turn, Shift+arrows to pan, Esc to clear.</p>
    <details class="adv graph-list"><summary>Browse items <span data-count></span></summary><ul data-list></ul></details>
  </section>`;
  const root = host.querySelector('.project-graph'), canvas = root.querySelector('canvas'), ctx = canvas.getContext('2d');
  const panel = root.querySelector('.graph-panel'), list = root.querySelector('[data-list]'), tooltip = root.querySelector('.graph-hover'), status = root.querySelector('[data-status]');
  const search = root.querySelector('#graph-search');
  const folderControls = root.querySelector('[data-folders]'), filesButton = root.querySelector('[data-files]');
  function folderView(all, expanded = null) {
    showAllFiles = all; expandedFolder = expanded;
    selected = localRoot = null; autoFit = true;
    applyGraph();
    filesButton.focus({ preventScroll: true }); autoFit = true;
  }
  function updateMotionHint() {
    root.querySelector('[data-motion]').textContent = reduced ? 'Motion is off in your device settings.'
      : !withinMotionLimit() ? 'Motion is off for this many items or connections.'
      : 'The view moves gently after four seconds of rest.';
  }
  function updateLegend() {
    const entries = settings.colour === 'Area' ? (areas?.colours ?? []) : Object.values(palettes[settings.colour]);
    root.querySelector('[data-task-legend]').innerHTML = Array.from(entries, ([label, token]) =>
      `<span style="--task-tone: var(--${token})">${esc(label ?? 'Other')}</span>`).join('');
  }
  function taskInfo(item) {
    if (!item.tones) return '';
    return `${item.area ?? 'Other'} area. ${palettes.Kind[item.tones.Kind][0]}. ${item.reviewRounds ?? 0} review rounds. ${item.stuckStops ?? 0} stuck stops.`;
  }
  updateLegend();

  function rememberPins() {
    for (const i of items) {
      if (i.pinned) storedPins[i.id] = [i.x, i.y, settings.flat ? (i.spatialZ ?? 0) : i.z];
      else delete storedPins[i.id];
    }
  }
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      rememberPins();
      try { localStorage.setItem(storageKey, JSON.stringify({ ...settings, hidden: [...hidden], files: !hidden.has('file'), pins: storedPins })); } catch { /* Private windows or full storage still allow exploration. */ }
    }, 160);
  }
  const matches = i => !query || i.searchText.includes(query);
  const visible = i => !hidden.has(i.kind) && (!localSet || localSet.has(i.id));
  const point = e => { const r = canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
  const running = () => !disposed && host.isConnected && !document.hidden && onScreen;
  let fallbackDraw = 0;
  function requestDraw() {
    dirty = true; if (running() && !frame) frame = requestAnimationFrame(render);
    // Some embedded or background views never run animation frames: still draw the current state there.
    if (!fallbackDraw) fallbackDraw = setTimeout(() => { fallbackDraw = 0; if (dirty && frame && running()) { cancelAnimationFrame(frame); render(performance.now()); } }, 400);
  }
  const withinMotionLimit = () => idleSize <= groupedGraphSize && shownLinks.length <= 1800;
  const canIdle = () => shown.length > 0 && withinMotionLimit() && settings.idle && !reduced && !pointers.size;
  function armIdle() {
    clearTimeout(idleTimer);
    if (canIdle() && running()) idleTimer = setTimeout(requestDraw, Math.max(0, 4000 - (performance.now() - lastActivity)) + 10);
  }
  function activity(keepSpin = false) {
    autoFit = false; lastActivity = performance.now();
    if (keepSpin !== true) spin.x = spin.y = 0;
    armIdle(); if (wasIdle) requestDraw();
  }
  function reheat(amount = .65, item = null) {
    if (item && simulationScope?.item !== item) {
      const ids = adjacent.get(item.id);
      simulationScope = {
        item,
        nodes: shown.filter(i => i === item || ids.has(i.id)),
        links: shownLinks.filter(c => c.a === item || c.b === item),
      };
      alpha = 0;
    } else if (!item) simulationScope = null;
    alpha = Math.max(alpha, amount);
    if (reduced) {
      for (let n = 0; n < (large || item ? 32 : 120) && alpha > .002; n++) simulate();
      alpha = 0;
    }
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
    shown = items.filter(visible); shownLinks = links.filter(c => visible(c.a) && visible(c.b)); labelTime = -Infinity;
    if (refreshList) simulationScope = null;
    // Count represented files as well, so a folder cannot bypass the motion limit.
    idleSize = shown.reduce((total, item) => total + (item.fileCount ?? 1), 0);
    large = idleSize > groupedGraphSize;
    updateMotionHint(); armIdle();
    if (hovered && !shown.some(i => i.id === hovered)) { hovered = null; tooltip.hidden = true; }
    root.querySelector('.graph-local').hidden = !localRoot;
    root.querySelector('[data-local-name]').textContent = localRoot ? `Around ${byId.get(localRoot)?.label ?? 'this item'}` : '';
    status.textContent = `${shown.length} of ${items.length} items, ${shownLinks.length} connections${items.length ? '' : '. Add a note or a task to begin.'}`;
    canvas.setAttribute('aria-label', `Project map: ${shown.length} items and ${shownLinks.length} connections. Use the Browse items list for names, selection and Open links.`);
    if (refreshList) browse(); requestDraw();
  }
  function browse() {
    const focusedItem = list.contains(document.activeElement) ? document.activeElement.dataset.item : null;
    const filtered = shown.filter(matches).sort((a, b) => b.degree - a.degree || a.label.localeCompare(b.label));
    root.querySelector('[data-count]').textContent = `(${filtered.length})`;
    list.innerHTML = filtered.length ? filtered.map(i => `<li><button type="button" data-item="${esc(i.id)}" aria-pressed="${i.id === selected}"><b class="graph-${i.kind}" aria-hidden="true">${kinds[i.kind][1]}</b> ${esc(i.label)}<span class="soft">${i.fileCount ? esc(i.detail) + ' in folder' : esc(kinds[i.kind][2])}, ${i.degree} connections${i.fileCount ? '. Select to show files.' : ''}${i.state ? `, ${esc(stateName(i))}` : ''}</span></button>${i.href ? `<a data-open href="${esc(i.href)}" aria-label="Open ${esc(i.label)}">Open</a>` : ''}</li>`).join('') : '<li class="soft">No items match this view.</li>';
    if (focusedItem) [...list.querySelectorAll('[data-item]')].find(b => b.dataset.item === focusedItem)?.focus({ preventScroll: true });
  }
  function stateName(i) {
    if (i.state === 'done' && i.landed_work) return 'Landed';
    if (i.state === 'waiting') return 'Waiting on you';
    if (progressStates.has(i.state)) return 'In progress';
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
    panel.innerHTML = `<div class="graph-panel-top"><span class="graph-eyebrow graph-${item.kind}">${esc(kinds[item.kind][2])}</span><button type="button" data-clear aria-label="Clear selection">×</button></div><h2>${esc(item.label)}</h2>${item.detail ? `<p class="soft">${esc(item.detail)}</p>` : ''}${item.state ? `<p class="graph-state">${esc(stateName(item))}</p>` : ''}${item.tones ? `<p class="hint">${esc(taskInfo(item))}</p>` : ''}<p>${item.degree} connections${item.pinned ? ', pinned' : ''}</p><div class="graph-panel-actions">${item.href ? `<a data-open href="${esc(item.href)}">Open</a>` : ''}<button type="button" data-local>Focus on this item</button></div><h3>Connections</h3>${groups.size ? [...groups].map(([why, others]) => `<h4>${esc(why)}</h4><ul>${[...others].map(i => `<li><button type="button" class="graph-connection" data-item="${esc(i.id)}">${esc(i.label)}</button>${i.href ? `<a data-open href="${esc(i.href)}" aria-label="Open ${esc(i.label)}">Open</a>` : ''}</li>`).join('')}</ul>`).join('') : '<p class="soft">No recorded connections yet.</p>'}`;
  }
  function choose(id, focus = false) {
    const item = byId.get(id); if (!item) return;
    if (item.fileCount) {
      if (hidden.delete('file')) {
        root.querySelector('[data-kind="file"]').setAttribute('aria-pressed', 'true');
        save();
      }
      folderView(false, item.id); return;
    }
    // Connections in the card may lead outside the current local view or filter.
    let viewChanged = false;
    if (hidden.delete(item.kind)) { viewChanged = true; root.querySelector(`[data-kind="${item.kind}"]`).setAttribute('aria-pressed', 'true'); save(); }
    if (localSet && !localSet.has(id)) { localRoot = id; viewChanged = true; }
    selected = id; hovered = null; tooltip.hidden = true; updateVisible(viewChanged); details();
    for (const button of list.querySelectorAll('[data-item]')) button.setAttribute('aria-pressed', String(button.dataset.item === selected));
    const next = { ...view };
    if (!settings.flat) {
      const horizontal = Math.hypot(item.x, item.z);
      // Put the item on the near (negative depth) side, taking the short turn.
      if (horizontal > .001) next.yaw += shortest(Math.atan2(item.x, -item.z) - view.yaw);
      next.pitch = clamp(Math.atan2(-item.y, horizontal), -MAX_TILT, MAX_TILT);
    }
    moveView(next, settings.flat ? 420 : 600, item.id);
    if (focus) panel.focus({ preventScroll: true });
  }
  function clearSelection() { selected = hovered = null; tooltip.hidden = true; details(); for (const b of list.querySelectorAll('[data-item]')) b.setAttribute('aria-pressed', 'false'); requestDraw(); }
  function pinsChanged() { root.querySelector('[data-release]').hidden = !items.some(i => i.pinned); save(); }

  // Cooling follows d3-force: alpha decay .0228, velocity decay .4.
  // Keep the tuned forces; extend every vector and distance into three axes.
  function simulate() {
    const nodes = simulationScope?.nodes ?? shown, edges = simulationScope?.links ?? shownLinks;
    alpha -= alpha * (simulationScope ? .2 : large ? .11 : .0228); ticks++;
    const squash = clamp((width / Math.max(1, height)) ** 2 * 1.3, 1, 8);
    const n = nodes.length, count = Math.min(n, 400);
    const sample = n <= count ? nodes : Array.from({ length: count }, (_, index) => nodes[(index + ticks * 37) % n]);
    for (let a = 0; a < count; a++) for (let b = a + 1; b < count; b++) {
      const i = sample[a], j = sample[b];
      let dx = j.x - i.x, dy = j.y - i.y, dz = j.z - i.z;
      if (Math.abs(dx) + Math.abs(dy) + Math.abs(dz) < .01) { dx = .1 * Math.cos(a + b); dy = .1 * Math.sin(a + b); dz = settings.flat ? 0 : .1; }
      const force = 80 * settings.spread * alpha / Math.max(36, dx * dx + dy * dy + dz * dz);
      i.vx -= dx * force; i.vy -= dy * force; i.vz -= dz * force;
      j.vx += dx * force; j.vy += dy * force; j.vz += dz * force;
    }
    for (let index = 0; index < Math.min(2400, edges.length); index++) {
      const c = edges[(index + ticks * 2400) % edges.length], { a, b } = c;
      const dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z, distance = Math.hypot(dx, dy, dz) || 1;
      const rest = (58 + 11 * Math.sqrt(Math.max(a.degree, b.degree))) * settings.length;
      const force = (distance - rest) / distance * .065 * alpha;
      const bias = a.degree / Math.max(1, a.degree + b.degree);
      a.vx += dx * force * (1 - bias); a.vy += dy * force * (1 - bias); a.vz += dz * force * (1 - bias);
      b.vx -= dx * force * bias; b.vy -= dy * force * bias; b.vz -= dz * force * bias;
    }
    for (const i of nodes) {
      if (settings.flat) i.z = i.vz = 0;
      if (i.pinned) { i.vx = i.vy = i.vz = 0; continue; }
      i.vx = (i.vx - i.x * .009 * settings.centre * alpha) * .6;
      i.vy = (i.vy - i.y * .009 * settings.centre * alpha * squash) * .6;
      i.vz = (i.vz - i.z * .009 * settings.centre * alpha) * .6;
      i.x += clamp(i.vx, -12, 12); i.y += clamp(i.vy, -12, 12); i.z += clamp(i.vz, -12, 12);
    }
    // At a few hundred items, bounded-distance pair checks are cheap and avoid
    // building thousands of spatial-hash boxes each tick. Collision is spherical.
    for (let pass = 0; pass < 2; pass++) for (let a = 0; a < n; a++) for (let b = 0; b < a; b++) {
      const i = nodes[a], j = nodes[b], apart = i.radius + j.radius + 20;
      let dx = i.x - j.x, dy = i.y - j.y, dz = i.z - j.z;
      if (Math.abs(dx) >= apart || Math.abs(dy) >= apart || Math.abs(dz) >= apart || i.pinned && j.pinned) continue;
      let distance = Math.hypot(dx, dy, dz);
      if (distance >= apart) continue;
      if (distance < .001) { dx = 1; dy = .5; dz = settings.flat ? 0 : .5; distance = Math.hypot(dx, dy, dz); }
      const push = (apart - distance) / distance * .9, share = i.pinned || j.pinned ? 1 : .5;
      if (!i.pinned) { i.x += dx * push * share; i.y += dy * push * share; i.z += dz * push * share; }
      if (!j.pinned) { j.x -= dx * push * share; j.y -= dy * push * share; j.z -= dz * push * share; }
    }
  }
  function lens() {
    if (drag?.id && drag.moved) return; // Keep the grabbed screen plane fixed.
    let radius = 0;
    for (const i of shown) radius = Math.max(radius, Math.hypot(i.x, i.y, i.z) + i.radius + 18);
    // Keep even widely separated pins away from the eye plane at every angle.
    focal = Math.max(900, radius * 2 + 100);
  }
  function mapArea() {
    const cardWidth = !panel.hidden && width > 760 ? Math.min(300, width * .32) + 24 : 0;
    return { x: (width - cardWidth) / 2, y: height / 2, w: width - cardWidth - 64, h: height - (localRoot ? 150 : 96) };
  }
  function moveView(next, duration = 420, centreItem = null) {
    glide.x = glide.y = spin.x = spin.y = 0;
    next = { ...view, ...next };
    if (centreItem) centreOn(next, byId.get(centreItem));
    if (reduced) { view = next; tween = null; }
    else tween = { from: { ...view }, to: next, start: performance.now(), duration, centreItem };
    requestDraw();
  }
  function centreOn(next, item) {
    if (!item) return;
    turnPoint(item, rotation(next, settings.flat, scratch), inverse);
    const scale = settings.flat ? 1 : focal / (focal + inverse.z), area = mapArea();
    next.x = area.x - inverse.x * scale * next.k; next.y = area.y - inverse.y * scale * next.k;
  }
  function targetView() { return tween?.to ?? view; }
  function zoom(factor, anchor = { x: width / 2, y: height / 2 }, smooth = true) {
    const base = tween?.centreItem ? view : targetView(), k = clamp(base.k * factor, Math.min(fitScale(base).k, base.k), 6);
    // Screen-space scaling preserves the ray under the pointer at EVERY depth.
    const next = { ...base, k, x: anchor.x - (anchor.x - base.x) / base.k * k, y: anchor.y - (anchor.y - base.y) / base.k * k };
    if (smooth) moveView(next, 180); else { tween = null; view = next; requestDraw(); }
  }
  function fitScale(viewLike) {
    rotation(viewLike, settings.flat, scratch);
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    for (const i of shown) {
      turnPoint(i, scratch, inverse);
      const scale = settings.flat ? 1 : focal / (focal + inverse.z), r = (i.radius + 18) * scale;
      const x = inverse.x * scale, y = inverse.y * scale;
      left = Math.min(left, x - r); right = Math.max(right, x + r); top = Math.min(top, y - r); bottom = Math.max(bottom, y + r);
    }
    const area = mapArea();
    // Extra screen margin also accommodates the minimum item sizes at tiny zoom.
    const k = shown.length ? clamp(Math.min(Math.max(1, area.w - 32) / Math.max(120, right - left), Math.max(1, area.h - 32) / Math.max(120, bottom - top)), .00001, 2) : 1;
    return { k, left, right, top, bottom };
  }
  function fit(animate = true, front = false) {
    lens();
    const next = { ...view };
    if (front || settings.flat) { next.yaw += shortest(-next.yaw); next.pitch = 0; }
    const { k, left, right, top, bottom } = fitScale(next), area = mapArea();
    next.k = k;
    next.x = area.x - (shown.length ? (left + right) / 2 * next.k : 0);
    next.y = area.y - (shown.length ? (top + bottom) / 2 * next.k : 0);
    if (animate) moveView(next); else { view = next; tween = null; requestDraw(); }
  }
  function setMode(flat) {
    if (settings.flat === flat) return;
    settings.flat = flat; tween = null; spin.x = spin.y = 0; view.yaw = view.pitch = 0;
    for (let n = 0; n < items.length; n++) {
      const i = items[n];
      if (flat) { i.spatialZ = i.z; i.z = 0; }
      else i.z = i.spatialZ ?? (i.pinned ? 0 : Math.sin(i.phase) * 25 * Math.sqrt(n + 1));
      i.vz = 0;
    }
    for (const b of root.querySelectorAll('[data-mode]')) b.setAttribute('aria-pressed', String((b.dataset.mode === 'flat') === flat));
    labelTime = -Infinity; reheat(.65); fit(); save();
  }
  function readColors() {
    const css = getComputedStyle(root), token = name => css.getPropertyValue(`--${name}`).trim();
    const probe = document.createElement('span');
    root.append(probe);
    const canvasColor = name => {
      probe.style.color = `var(--${name})`;
      return getComputedStyle(probe).color;
    };
    colors = { ink: canvasColor('ink'), sheet: canvasColor('sheet'), line: canvasColor('soft'), letter: canvasColor('graph-letter'),
      danger: canvasColor('bad-line'), waiting: canvasColor('wait-line'), progress: canvasColor('running'), font: token('font-ui') };
    for (const kind of Object.keys(kinds)) colors[kind] = canvasColor(`graph-${kind}`);
    const toneTokens = new Set([...areaTokens, otherAreaToken,
      ...Object.values(palettes).flatMap(palette => Object.values(palette).map(([, token]) => token))]);
    for (const name of toneTokens) colors[name] = canvasColor(name);
    probe.remove();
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
  function curve(c) {
    const a = c.a.screen, b = c.b.screen, line = c.screen;
    const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1;
    const bend = Math.min(28, d * .1) * c.bend;
    line.control.x = (a.x + b.x) / 2 - dy / d * bend; line.control.y = (a.y + b.y) / 2 + dx / d * bend;
    const aDist = Math.hypot(line.control.x - a.x, line.control.y - a.y) || 1, bDist = Math.hypot(line.control.x - b.x, line.control.y - b.y) || 1;
    line.a.x = a.x + (line.control.x - a.x) / aDist * (a.r + 2); line.a.y = a.y + (line.control.y - a.y) / aDist * (a.r + 2);
    line.b.x = b.x + (line.control.x - b.x) / bDist * (b.r + 2); line.b.y = b.y + (line.control.y - b.y) / bDist * (b.r + 2);
    line.z = (a.z + b.z) / 2; line.scale = settings.flat ? 1 : focal / (focal + line.z);
    line.light = settings.flat ? 1 : clamp(.82 - line.z / focal * .65, .35, 1);
    return line;
  }
  function spinning() { return Math.hypot(spin.x, spin.y) > .0001; }
  function render(now) {
    frame = 0; if (!running()) return;
    const animating = !reduced && (alpha > .002 || tween || spinning() || Math.hypot(glide.x, glide.y) > .1);
    const idle = canIdle() && !animating && !(fitPending && autoFit) && now - lastActivity >= 4000;
    if (wasIdle && !idle) { dirty = true; labelTime = -Infinity; }
    // Settled ambient drawing runs at 30fps. No permanent RAF when still.
    if (!animating && idle && now - lastFrame < 1000 / 30 && !dirty) { frame = requestAnimationFrame(render); return; }
    const dt = Math.min(64, now - (lastFrame || now - 16)); lastFrame = now;
    if (Math.abs(dpr - Math.min(3, window.devicePixelRatio || 1)) > .01) { resize(); cancelAnimationFrame(frame); frame = 0; }
    if (!reduced && alpha > .002) {
      simulate(); dirty = true;
      if (autoFit && alpha <= .002) fitPending = true;
    }
    if (!idle) lens();
    if (fitPending && autoFit && !tween) { fitPending = false; fit(); }
    if (tween) {
      const t = clamp((now - tween.start) / tween.duration, 0, 1), ease = 1 - (1 - t) ** 3;
      for (const key of viewKeys) view[key] = tween.from[key] + (tween.to[key] - tween.from[key]) * ease;
      if (tween.centreItem) {
        // Follow the moving projected item smoothly throughout the short turn.
        const oldX = view.x, oldY = view.y; centreOn(view, byId.get(tween.centreItem));
        view.x = oldX + (view.x - oldX) * ease; view.y = oldY + (view.y - oldY) * ease;
      }
      if (t === 1) tween = null;
      dirty = true;
    }
    if (!drag && !pointers.size && !reduced && Math.hypot(glide.x, glide.y) > .1) {
      view.x += glide.x * dt / 16.67; view.y += glide.y * dt / 16.67;
      const decay = .88 ** (dt / 16.67); glide.x *= decay; glide.y *= decay; dirty = true;
    }
    if (!settings.flat && !drag && !pointers.size && !reduced && spinning()) {
      view.yaw += spin.x * dt / 16.67; view.pitch = clamp(view.pitch + spin.y * dt / 16.67, -MAX_TILT, MAX_TILT);
      const decay = .92 ** (dt / 16.67); spin.x *= decay; spin.y *= decay; dirty = true;
    }
    if (idle) {
      if (settings.flat) {
        view.x += 5 * (Math.sin((driftTime + dt) / 5000) - Math.sin(driftTime / 5000));
        driftTime += dt;
      } else view.yaw += dt * TAU / 180000;
    }
    // Bound angles without changing orientation, after any short-path tween.
    if (!tween) view.yaw = shortest(view.yaw);
    if (dirty || idle) draw(now, idle);
    wasIdle = idle;
    dirty = false;
    if (!frame) {
      if (idle || !reduced && (alpha > .002 || tween || fitPending && autoFit || spinning() || Math.hypot(glide.x, glide.y) > .1)) frame = requestAnimationFrame(render);
      // The inactivity timer may have fired while the layout or camera was still settling.
      else armIdle();
    }
  }
  const bright = i => !(hovered ?? selected) || i.id === selected || i.id === hovered || neighbors.has(i.id) || query && matches(i);
  function draw(now, idle) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, width, height);
    const active = hovered ?? selected;
    if (selected !== neighborSelected || hovered !== neighborHovered) {
      neighborSelected = selected; neighborHovered = hovered; neighbors.clear();
      for (const id of adjacent.get(selected) ?? []) neighbors.add(id);
      for (const id of adjacent.get(hovered) ?? []) neighbors.add(id);
      labelTime = -Infinity;
    }
    rotation(view, settings.flat, camera);
    screenItems.length = paintOrder.length = 0;
    for (const i of shown) {
      const p = turnPoint(i, camera, i.screen);
      p.scale = settings.flat ? 1 : focal / (focal + p.z);
      p.light = settings.flat ? 1 : clamp(.82 - p.z / focal * .65, .35, 1);
      p.x = view.x + p.x * p.scale * view.k;
      p.y = view.y + p.y * p.scale * view.k;
      p.r = Math.max(i.kind === 'file' && !i.fileCount ? 3.5 : 8, i.radius * Math.max(view.k, .55) * p.scale);
      if (!idle && (p.x + p.r < -80 || p.y + p.r < -40 || p.x - p.r > width + 80 || p.y - p.r > height + 40)) continue;
      screenItems.push(p); paintOrder.push(p);
    }
    for (const c of shownLinks) paintOrder.push(curve(c));
    // One depth sort of reusable records: lines use their midpoint, items their centre.
    paintOrder.sort(depthOrder);
    for (const p of paintOrder) {
      if (p.link) {
        const c = p.link, involved = !active || c.a.id === selected || c.b.id === selected || c.a.id === hovered || c.b.id === hovered;
        ctx.globalAlpha = (involved ? (active ? .65 : .27) : .04) * p.light;
        ctx.strokeStyle = colors.line; ctx.lineWidth = (.8 + Math.min(2.5, (c.count - 1) * .6)) * clamp(p.scale, .5, 1.8);
        ctx.beginPath(); ctx.moveTo(p.a.x, p.a.y); ctx.quadraticCurveTo(p.control.x, p.control.y, p.b.x, p.b.y); ctx.stroke();
        continue;
      }
      const i = p.item, opacity = (bright(i) ? 1 : .15) * (.55 + .45 * p.light), r = p.r;
      const tone = i.tones?.[settings.colour];
      const color = colors[tone ? settings.colour === 'Area' ? tone : palettes[settings.colour][tone][1] : i.kind];
      ctx.globalAlpha = opacity; shape(i, p.x, p.y, r); ctx.fillStyle = color; ctx.fill();
      if (i.kind === 'file') { ctx.beginPath(); ctx.arc(p.x, p.y, r * .65, 0, TAU); ctx.fillStyle = colors.sheet; ctx.fill(); }
      if (i.id === active || query && matches(i)) { shape(i, p.x, p.y, r + 3); ctx.lineWidth = i.id === active ? 2 : 1.5; ctx.strokeStyle = colors.ink; ctx.stroke(); }
      if (i.kind === 'task' && i.state !== 'done' && i.state !== 'cancelled') {
        const busy = i.progress, waiting = i.state === 'waiting', stuck = i.state === 'stuck' || i.state === 'failed';
        if ((idle && busy) || waiting || stuck) {
          const pulse = busy ? (Math.sin(now / 1300 + i.phase) + 1) * 1.8 : 0;
          ctx.beginPath(); ctx.arc(p.x, p.y, r + 4 + pulse, 0, TAU); ctx.strokeStyle = stuck ? colors.danger : waiting ? colors.waiting : colors.progress; ctx.lineWidth = 1.6;
          if (waiting) ctx.setLineDash([3, 3]); else if (stuck) ctx.setLineDash([1, 2]);
          ctx.stroke(); ctx.setLineDash([]);
        }
      }
      if (r >= 7) {
        const size = Math.round(clamp(r * .9, 9, 15) * 2) / 2;
        if (p.fontSize !== size || p.fontFamily !== colors.font) { p.fontSize = size; p.fontFamily = colors.font; p.letterFont = `700 ${size}px ${colors.font}`; }
        ctx.fillStyle = i.kind === 'file' ? color : colors.letter; ctx.font = p.letterFont; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(kinds[i.kind][1], p.x, p.y + .5);
      }
      if (i.pinned) { ctx.beginPath(); ctx.arc(p.x + r * .72, p.y - r * .72, 2.8, 0, TAU); ctx.fillStyle = colors.ink; ctx.fill(); ctx.strokeStyle = colors.sheet; ctx.lineWidth = 1; ctx.stroke(); }
    }
    drawLabels(now, idle);
    ctx.globalAlpha = 1;
    const scaleLabel = root.querySelector('[data-scale]'), percentage = `${Math.round(view.k * 100)}%`;
    if (scaleLabel.textContent !== percentage) scaleLabel.textContent = percentage;
    const caption = root.querySelector('[data-caption]'), captionText = !shown.length ? 'No items in this view' : idle ? (settings.flat ? 'Drifting slowly' : 'Turning slowly. Drag to turn') : localRoot ? `A closer look, ${depth} ${depth === 1 ? 'step' : 'steps'}` : settings.flat ? 'A map of your project' : 'A map in 3D. Drag to turn';
    if (caption.textContent !== captionText) caption.textContent = captionText;
    root.classList.toggle('graph-is-idle', idle);
  }
  function labelBox(p, side, out) {
    const w = p.labelWidth, h = p.labelHeight, gap = p.r + 9;
    out.x = side === 0 ? p.x + gap : side === 1 ? p.x - gap - w : p.x - w / 2;
    out.y = side === 2 ? p.y + gap : side === 3 ? p.y - gap - h : p.y - h / 2;
    out.w = w; out.h = h; return out;
  }
  function labelPriority(i) { return i.id === selected ? 100000 : i.id === hovered ? 90000 : neighbors.has(i.id) ? 80000 : query && matches(i) ? 70000 : 0; }
  function drawLabels(now, idle) {
    const fontSize = clamp(11 + Math.log2(Math.max(1, view.k)), 11, 14);
    ctx.font = `500 ${fontSize}px ${colors.font}`; ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
    // Stable sides and a 4Hz placement pass prevent frame-by-frame popping.
    if (!idle && now - labelTime >= 250) {
      labelTime = now;
      const occupied = grid(64), placed = grid(64);
      if (!panel.hidden && width > 760) { const box = { x: width - panel.offsetWidth - 16, y: 16, w: panel.offsetWidth, h: panel.offsetHeight }; placed.add(box, box); }
      if (localRoot) { const bar = root.querySelector('.graph-local'), box = { x: 16, y: 16, w: bar.offsetWidth, h: bar.offsetHeight }; placed.add(box, box); }
      for (const p of screenItems) { const r = p.r + 5, box = { x: p.x - r, y: p.y - r, w: r * 2, h: r * 2 }; occupied.add(box, box); }
      labelOrder.length = 0; for (const p of screenItems) labelOrder.push(p);
      labelOrder.sort((a, b) => labelPriority(b.item) - labelPriority(a.item) || (settings.flat ? b.item.degree - a.item.degree : a.z - b.z) || a.order - b.order);
      for (const p of labelOrder) {
        p.labelWidth = ctx.measureText(p.item.shortLabel).width + 10; p.labelHeight = fontSize + 8;
        const previous = p.labelSide; p.labelVisible = false;
        const important = labelPriority(p.item) >= 70000, threshold = p.item.kind === 'file' && !p.item.fileCount ? .95 : -1;
        if (!bright(p.item) || !important && view.k * p.scale <= threshold) continue;
        // The previous side gets first refusal; near labels still reserve space first.
        for (let attempt = -1; attempt < 4; attempt++) {
          const side = attempt === -1 ? previous : attempt;
          if (side == null || attempt >= 0 && side === previous) continue;
          const box = labelBox(p, side, {});
          if (box.x < 8 || box.y < 8 || box.x + box.w > width - 8 || box.y + box.h > height - 8) continue;
          let blocked = false;
          for (const other of occupied.near(box)) if (overlap(box, other)) { blocked = true; break; }
          if (!blocked) for (const other of placed.near(box)) if (overlap(box, other)) { blocked = true; break; }
          if (blocked) continue;
          placed.add(box, box); p.labelSide = side; p.labelVisible = true; break;
        }
      }
    }
    for (const p of labelOrder) {
      if (!p.labelVisible || !bright(p.item) || !visible(p.item)) continue;
      const important = labelPriority(p.item) >= 70000, threshold = p.item.kind === 'file' && !p.item.fileCount ? .95 : -1;
      const fade = (important ? 1 : clamp((view.k * p.scale - threshold) / .35, 0, 1)) * (settings.flat ? 1 : p.light ** 2);
      if (!fade && !idle) continue;
      const box = labelBox(p, p.labelSide, scratch);
      ctx.globalAlpha = fade * .9; ctx.fillStyle = colors.sheet; ctx.beginPath(); ctx.roundRect(box.x, box.y, box.w, box.h, 4); ctx.fill();
      ctx.globalAlpha = fade; ctx.fillStyle = colors.ink; ctx.fillText(p.item.shortLabel, box.x + 5, box.y + box.h / 2);
    }
  }
  function hit(p) {
    let found = null, nearest = Infinity, best = Infinity;
    for (const candidate of screenItems) {
      const d = Math.hypot(candidate.x - p.x, candidate.y - p.y);
      if (d <= Math.max(10, candidate.r + 4) && (candidate.z < nearest || candidate.z === nearest && d < best)) {
        nearest = candidate.z; best = d; found = candidate.item;
      }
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
      tooltip.innerHTML = `<strong>${esc(item.label)}</strong><span>${item.fileCount ? esc(item.detail + '. Click to show files.') : esc(kinds[item.kind][2])}${item.state ? `, ${esc(stateName(item))}` : ''}</span>${item.tones ? `<span>${esc(taskInfo(item))}</span>` : ''}<span>${item.degree} connections${item.pinned ? ', pinned' : ''}</span>`;
    }
    const w = tooltip.offsetWidth, h = tooltip.offsetHeight;
    tooltip.style.left = `${clamp(p.x + 16, 8, Math.max(8, width - w - 8))}px`;
    tooltip.style.top = `${clamp(p.y + 18, 8, Math.max(8, height - h - 8))}px`;
  }
  listen(root, 'pointerdown', activity);
  listen(root, 'pointerenter', activity);
  listen(root, 'pointermove', activity, { passive: true });
  listen(root, 'keydown', e => { activity(); if (e.key === 'Escape' && e.target !== canvas) { clearSelection(); if (root.classList.contains('graph-fullscreen')) { root.classList.remove('graph-fullscreen'); fullScreenChanged(); } } });
  listen(root, 'focusin', e => { activity(); const id = e.target.dataset?.item; if (id) { hovered = id; requestDraw(); } });
  listen(root, 'focusout', () => { hovered = null; requestDraw(); });
  listen(root, 'click', async e => {
    const button = e.target.closest('button, [data-open]'); if (!button) return;
    activity();
    if (button.dataset.mode) setMode(button.dataset.mode === 'flat');
    else if (button.hasAttribute('data-files')) folderView(!showAllFiles && !expandedFolder);
    else if (button.dataset.item) choose(button.dataset.item, !!button.closest('.graph-panel'));
    else if (button.dataset.kind) {
      const kind = button.dataset.kind; hidden.has(kind) ? hidden.delete(kind) : hidden.add(kind);
      button.setAttribute('aria-pressed', String(!hidden.has(kind)));
      if (kind === 'file') {
        showAllFiles = false; expandedFolder = null; autoFit = true; applyGraph();
      } else { updateVisible(); reheat(.35); }
      save();
    } else if (button.dataset.zoom) zoom(button.dataset.zoom === 'in' ? 1.25 : .8);
    else if (button.hasAttribute('data-arrange')) { reheat(1); }
    else if (button.hasAttribute('data-fit')) fit();
    else if (button.hasAttribute('data-clear')) { clearSelection(); canvas.focus({ preventScroll: true }); }
    else if (button.hasAttribute('data-release')) { for (const id of Object.keys(storedPins)) delete storedPins[id]; for (const i of items) i.pinned = false; pinsChanged(); details(); reheat(.5); }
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
  listen(search, 'input', () => { activity(); query = search.value.toLowerCase().trim(); labelTime = -Infinity; browse(); requestDraw(); });
  listen(search, 'keydown', e => {
    if (e.key !== 'Enter') return;
    const best = shown.filter(matches).sort((a, b) => {
      const rank = i => i.label.toLowerCase() === query ? 3 : i.label.toLowerCase().startsWith(query) ? 2 : 1;
      return rank(b) - rank(a) || b.degree - a.degree;
    })[0];
    if (best) { e.preventDefault(); choose(best.id, true); }
  });
  for (const input of root.querySelectorAll('[data-force]')) listen(input, 'input', () => { activity(); settings[input.dataset.force] = Number(input.value); reheat(.6); save(); });
  listen(root.querySelector('[data-colour]'), 'change', e => {
    settings.colour = e.target.value; activity(); updateLegend(); requestDraw(); save();
  });
  listen(root.querySelector('[data-idle]'), 'change', e => { settings.idle = !e.target.checked; activity(); save(); });
  listen(root.querySelector('[data-depth]'), 'input', e => { activity(); depth = Number(e.target.value); root.querySelector('[data-depth-value]').textContent = depth; updateVisible(); fit(); });
  listen(canvas, 'wheel', e => {
    e.preventDefault(); activity();
    const pixels = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? height : 1);
    if (e.shiftKey && !e.ctrlKey) { tween = null; spin.x = spin.y = 0; view.x -= e.deltaX || pixels; view.y -= e.deltaX ? pixels : 0; requestDraw(); }
    else zoom(Math.exp(-clamp(pixels, -250, 250) * .0025), point(e));
  }, { passive: false });
  listen(canvas, 'keydown', e => {
    let handled = true;
    if (e.key === '+' || e.key === '=') zoom(1.25);
    else if (e.key === '-' || e.key === '_') zoom(.8);
    else if (e.key === '0') fit();
    else if (e.key === 'Escape') { clearSelection(); if (root.classList.contains('graph-fullscreen')) { root.classList.remove('graph-fullscreen'); fullScreenChanged(); } }
    else if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
      const next = { ...targetView() };
      const horizontal = e.key === 'ArrowLeft' ? 1 : e.key === 'ArrowRight' ? -1 : 0;
      const vertical = e.key === 'ArrowUp' ? 1 : e.key === 'ArrowDown' ? -1 : 0;
      if (settings.flat || e.shiftKey) { const amount = e.shiftKey ? 120 : 48; next.x += horizontal * amount; next.y += vertical * amount; }
      else { next.yaw -= horizontal * .12; next.pitch = clamp(next.pitch - vertical * .1, -MAX_TILT, MAX_TILT); }
      moveView(next, 140);
    } else handled = false;
    if (handled) { e.preventDefault(); activity(); }
  });
  listen(canvas, 'pointerdown', e => {
    if (e.button !== 0 && e.button !== 2) return;
    activity(); canvas.focus({ preventScroll: true }); tween = null; glide.x = glide.y = spin.x = spin.y = 0;
    const p = point(e); pointers.set(e.pointerId, p); try { canvas.setPointerCapture(e.pointerId); } catch { /* capture is a nicety; selection must still work without it */ } tooltip.hidden = true;
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      if (drag?.moved && drag.id) { pinsChanged(); details(); }
      drag = null;
      pinch = { distance: Math.hypot(a.x - b.x, a.y - b.y), middle: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } }; return;
    }
    if (pointers.size > 2) return;
    const pan = e.shiftKey || e.button === 2;
    const secondTap = lastTap?.id && performance.now() - lastTap.time < 340 && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 12;
    // The first click may already have started centring the item under the card.
    const item = pan ? null : secondTap ? byId.get(lastTap.id) : hit(p);
    rotation(view, settings.flat, camera);
    const depth = item ? turnPoint(item, camera, inverse).z : 0;
    // Preserve the grab offset, including a point picked near the rim of an item.
    const grab = item ? unproject(p, depth, view, camera, focal, {}) : null;
    drag = { pointerId: e.pointerId, id: item?.id, mode: pan || settings.flat ? 'pan' : 'turn', button: e.button,
      depth, offset: item ? { x: item.x - grab.x, y: item.y - grab.y, z: item.z - grab.z } : null,
      last: p, origin: p, moved: false, time: performance.now(), velocity: { x: 0, y: 0 } };
  });
  listen(canvas, 'pointermove', e => {
    const p = point(e);
    if (!pointers.has(e.pointerId)) { showHover(hit(p), p); return; }
    pointers.set(e.pointerId, p);
    if (pointers.size >= 2 && pinch) {
      const [a, b] = [...pointers.values()], distance = Math.hypot(a.x - b.x, a.y - b.y), middle = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      // Preserve the world point under the old midpoint as both fingers move.
      const anchorX = (pinch.middle.x - view.x) / view.k, anchorY = (pinch.middle.y - view.y) / view.k;
      const k = clamp(view.k * distance / Math.max(1, pinch.distance), Math.min(fitScale(view).k, view.k), 6);
      view = { ...view, k, x: middle.x - anchorX * k, y: middle.y - anchorY * k }; pinch = { distance, middle }; requestDraw(); return;
    }
    if (!drag || drag.pointerId !== e.pointerId) return;
    const now = performance.now(), elapsed = Math.max(8, now - drag.time), dx = p.x - drag.last.x, dy = p.y - drag.last.y;
    if (Math.hypot(p.x - drag.origin.x, p.y - drag.origin.y) > 4) drag.moved = true;
    if (drag.moved && drag.id) {
      const i = byId.get(drag.id); if (!i) { drag.id = null; return; }
      const w = unproject(p, drag.depth, view, rotation(view, settings.flat, camera), focal, inverse);
      i.pinned = true; i.x = w.x + drag.offset.x; i.y = w.y + drag.offset.y; i.z = settings.flat ? 0 : w.z + drag.offset.z;
      if (settings.flat) i.spatialZ = 0;
      i.vx = i.vy = i.vz = 0;
      if (reduced) requestDraw(); else reheat(.3, i); canvas.style.cursor = 'grabbing';
    } else if (drag.moved) {
      if (drag.mode === 'turn') {
        view.yaw += dx * .006; view.pitch = clamp(view.pitch + dy * .006, -MAX_TILT, MAX_TILT);
        drag.velocity.x = clamp(dx / elapsed * 16.67 * .006, -.08, .08); drag.velocity.y = clamp(dy / elapsed * 16.67 * .006, -.08, .08);
      } else {
        view.x += dx; view.y += dy;
        drag.velocity.x = clamp(dx / elapsed * 16.67, -35, 35); drag.velocity.y = clamp(dy / elapsed * 16.67, -35, 35);
      }
      canvas.style.cursor = 'grabbing'; requestDraw();
    }
    drag.last = p; drag.time = now;
  });
  function release(e) {
    if (!pointers.has(e.pointerId)) return;
    const ending = drag, wasPinching = !!pinch; pointers.delete(e.pointerId);
    drag = null; pinch = null;
    if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
    canvas.style.cursor = 'grab';
    if (ending?.moved && ending.id) { pinsChanged(); details(); reheat(.3, byId.get(ending.id)); }
    else if (ending?.moved && e.type === 'pointerup' && performance.now() - ending.time < 100 && !reduced) { if (ending.mode === 'turn') spin = ending.velocity; else glide = ending.velocity; }
    if (ending && ending.button === 0 && !ending.moved && !wasPinching && e.type === 'pointerup') {
      const now = performance.now();
      const double = lastTap && now - lastTap.time < 340 && lastTap.id === ending.id && Math.hypot(ending.last.x - lastTap.x, ending.last.y - lastTap.y) < 12;
      const item = byId.get(double ? lastTap.id : ending.id);
      if (double) {
        lastTap = null;
        if (item) { item.pinned = false; pinsChanged(); details(); reheat(.4); }
        else fit(true, true);
      } else {
        lastTap = { id: ending.id, x: ending.last.x, y: ending.last.y, time: now };
        if (item) choose(item.id); else clearSelection();
      }
    }
    // A remaining finger after a pinch starts a fresh background pan, never a click.
    if (pointers.size === 1) { const [pointerId, p] = [...pointers][0]; drag = { pointerId, mode: 'pan', last: p, origin: p, moved: true, time: performance.now(), velocity: { x: 0, y: 0 } }; }
    activity(true); requestDraw();
  }
  listen(canvas, 'contextmenu', e => e.preventDefault());
  listen(canvas, 'pointerup', release); listen(canvas, 'pointercancel', release); listen(canvas, 'lostpointercapture', release);
  listen(canvas, 'pointerleave', () => { if (!drag) { hovered = null; tooltip.hidden = true; requestDraw(); } });
  function fullScreenChanged() {
    const full = document.fullscreenElement === root || root.classList.contains('graph-fullscreen'), button = root.querySelector('[data-full]');
    button.setAttribute('aria-pressed', String(full)); button.textContent = full ? 'Exit full screen' : 'Full screen';
    resize(); fit();
  }
  listen(document, 'fullscreenchange', fullScreenChanged);
  function suspend() {
    cancelAnimationFrame(frame); frame = 0; clearTimeout(idleTimer); wasIdle = false;
    if (drag?.id && drag.moved) pinsChanged();
    drag = pinch = null; pointers.clear(); glide = { x: 0, y: 0 }; spin.x = spin.y = 0; if (tween) view = tween.to; tween = null; tooltip.hidden = true; hovered = null;
  }
  listen(document, 'visibilitychange', () => { if (document.hidden) suspend(); else { lastFrame = 0; lastActivity = performance.now(); requestDraw(); armIdle(); } });
  listen(motion, 'change', () => {
    reduced = motion.matches; glide = { x: 0, y: 0 }; spin.x = spin.y = 0;
    if (reduced) { if (tween) view = tween.to; tween = null; if (alpha > .002) { for (let n = 0; n < (large ? 60 : 150) && alpha > .002; n++) simulate(); alpha = 0; } }
    updateMotionHint(); activity(); requestDraw();
  });
  listen(systemTheme, 'change', readColors);
  listen(window, 'resize', resize);
  const themeObserver = new MutationObserver(readColors); themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] });
  const resizeObserver = new ResizeObserver(resize); resizeObserver.observe(canvas);
  const intersectionObserver = new IntersectionObserver(entries => {
    onScreen = entries[0].isIntersecting;
    if (!onScreen) suspend(); else { lastFrame = 0; lastActivity = performance.now(); if (autoFit) { resize(); } requestDraw(); armIdle(); }
  }); intersectionObserver.observe(canvas);

  function applyGraph(first = false) {
    lastActivity = performance.now();
    const filesHidden = hidden.has('file');
    const grouped = !filesHidden && graphData.nodes.length > groupedGraphSize;
    const data = filesHidden ? { nodes: graphData.nodes.filter(i => i.kind !== 'file'), edges: graphData.edges }
      : grouped && !showAllFiles ? groupGraphFiles(graphData, expandedFolder) : graphData;
    folderControls.hidden = !grouped;
    filesButton.textContent = showAllFiles || expandedFolder ? 'Group files by folder' : 'Show all files';
    root.querySelector('#graph-folder-hint').textContent = showAllFiles
      ? 'Showing every file may slow down the graph.'
      : expandedFolder ? 'Showing files from one folder. Group files to close it.'
        : 'Choose a folder to see its files. Showing all files may be slow.';
    const previous = byId;
    rememberPins();
    items = data.nodes.filter(i => kinds[i.kind]).map((item, n) => {
      const old = previous.get(item.id), pin = storedPins[item.id];
      const validPin = Array.isArray(pin) && (pin.length === 2 || pin.length === 3) && pin.every(v => Number.isFinite(v) && Math.abs(v) < 1e6);
      const angle = n * 2.399963, radius = 25 * Math.sqrt(n + 1), latitude = 1 - 2 * (n + .5) / data.nodes.length;
      const ring = Math.sqrt(Math.max(0, 1 - latitude * latitude));
      const z = old ? (settings.flat ? old.spatialZ : old.z) : validPin ? (pin[2] ?? 0) : Math.sin(angle) * radius * ring;
      const i = { ...item,
        x: old?.x ?? (validPin ? pin[0] : Math.cos(angle) * radius * (settings.flat ? 1 : ring)),
        y: old?.y ?? (validPin ? pin[1] : settings.flat ? Math.sin(angle) * radius : latitude * radius),
        z: settings.flat ? 0 : z, spatialZ: z, vx: 0, vy: 0, vz: 0, pinned: old?.pinned ?? validPin, radius: 5, degree: 0, phase: angle };
      i.searchText = `${i.label} ${i.detail ?? ''}`.toLowerCase();
      if (i.kind === 'task') {
        i.area = areas.byTask.get(i.id);
        i.tones = taskTones(i, areas.colours.get(i.area) ?? otherAreaToken);
      }
      i.progress = i.kind === 'task' && progressStates.has(i.state); i.shortLabel = shortName(i) + (i.fileCount ? ` (${i.fileCount})` : ''); i.screen = { item: i, order: n, labelSide: old?.screen.labelSide };
      return i;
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
    for (let n = 0; n < links.length; n++) { const c = links[n]; c.screen = { link: c, order: items.length + n, a: {}, b: {}, control: {} }; }
    neighborSelected = neighborHovered = undefined; labelTime = -Infinity;
    const maxDegree = items.reduce((max, i) => Math.max(max, adjacent.get(i.id).size), 1);
    for (const i of items) { i.degree = adjacent.get(i.id).size; i.radius = 5 + 17 * Math.sqrt(i.degree / maxDegree); }
    if (!byId.has(selected)) selected = null;
    if (!byId.has(localRoot)) localRoot = null;
    hovered = null; tooltip.hidden = true;
    for (const kind of Object.keys(kinds)) root.querySelector(`[data-kind-count="${kind}"]`).textContent = (kind === 'file' && filesHidden ? graphData.nodes : items).filter(i => i.kind === kind).length;
    status.className = ''; details(); updateVisible(); pinsChanged();
    alpha = 1;
    if (reduced) {
      for (let n = 0; n < (large ? 60 : 150); n++) simulate();
      alpha = 0;
    }
    if (first || autoFit) {
      resize(); fit(false);
      if (!reduced) { const fitted = { ...view }; view = { ...fitted, k: fitted.k * .93, x: width / 2 + (fitted.x - width / 2) * .93, y: height / 2 + (fitted.y - height / 2) * .93 }; moveView(fitted, 550); }
    }
    requestDraw(); armIdle();
  }

  let pendingRefresh = false;
  function reload(changed = false) {
    if (disposed) return;
    if (loading && changed) pendingRefresh = true;
    return loading ??= loadGraph().finally(() => {
      loading = null;
      if (pendingRefresh) {
        pendingRefresh = false;
        return reload();
      }
    });
  }

  async function loadGraph() {
    try {
      const data = await api(`/api/projects/${encodeURIComponent(id)}/graph`);
      if (disposed || !host.isConnected) return;
      const signature = JSON.stringify([data.nodes, data.edges]); if (signature === fingerprint) return;
      const first = !fingerprint; fingerprint = signature;
      graphData = data; areas = graphAreas(data); updateLegend();
      applyGraph(first);
    } catch (error) {
      if (!disposed) { if (!fingerprint) canvas.setAttribute('aria-label', 'Project map unavailable'); status.textContent = `Could not load the map: ${error.message}`; status.className = 'inline-error'; }
    }
  }
  readColors(); resize(); reload();
  return { reload, unmount() {
    disposed = true; cancelAnimationFrame(frame); clearTimeout(idleTimer); clearTimeout(saveTimer); clearTimeout(fallbackDraw);
    // Flush final pin locations without retaining the detached graph through a timer.
    rememberPins();
    try { if (fingerprint) localStorage.setItem(storageKey, JSON.stringify({ ...settings, hidden: [...hidden], files: !hidden.has('file'), pins: storedPins })); } catch { /* Optional storage. */ }
    abort.abort(); resizeObserver.disconnect(); intersectionObserver.disconnect(); themeObserver.disconnect();
    if (document.fullscreenElement === root) document.exitFullscreen().catch(() => {});
  } };
}
