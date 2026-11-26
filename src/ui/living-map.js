import { bindStageRail, stageRail } from './stage-rail.js';

const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const kinds = { task: 'Task', file: 'File', note: 'Note', skill: 'Skill', rules: 'Rules' };
const width = 960, height = 680;
const clusterCenters = {
  'Project root': [150, 105], 'src/core': [380, 135], 'src/server': [620, 120],
  'src/ui': [805, 250], 'src/worker': [300, 330], 'src/integrations': [145, 485],
  test: [580, 460], scripts: [815, 510], docs: [350, 540],
};
const activeStates = new Set(['planning', 'running', 'checking', 'landing']);
const tones = {
  landed: ['Landed', '--map-landed'],
  progress: ['In progress', '--map-progress'],
  waiting: ['Waiting on you', '--map-waiting'],
  stuck: ['Stuck', '--map-stuck'],
};
const stamp = value => Date.parse(value) || 0;
const hash = value => {
  let result = 2166136261;
  for (const char of value) result = Math.imul(result ^ char.codePointAt(0), 16777619);
  return (result >>> 0) / 4294967296;
};

export function graphState(task) {
  const key = task.state === 'done' && !task.unlanded && task.landed_work !== false ? 'landed'
    : task.state === 'stuck' ? 'stuck'
    : ['waiting', 'questions', 'plan-ready', 'ready', 'decision'].includes(task.state) ? 'waiting'
    : activeStates.has(task.state) ? 'progress' : 'quiet';
  const [label, color] = tones[key] ?? [{ done: 'Finished without landing', inbox: 'Inbox', queued: 'Queued', cancelled: 'Cancelled' }[task.state] || 'Pending', '--rail-ink'];
  return { key, label, color };
}

function fileArea(path) {
  const parts = path.split('/');
  return parts.length === 1 ? 'Project root' : parts[0] === 'src' && parts.length > 2 ? parts.slice(0, 2).join('/') : parts[0];
}

export function filePositions(paths) {
  const areas = [...new Set(paths.map(fileArea))].sort();
  const centers = new Map(Object.entries(clusterCenters));
  const occupied = new Set();
  const columns = 6, rowHeight = 180;
  // Reserve rows below the named clusters. Hash to a column and probe each row in order.
  for (const area of areas) {
    if (centers.has(area)) continue;
    const firstColumn = Math.floor(hash('area:' + area) * columns);
    let offset = 0;
    while (occupied.has(slotAt(offset))) offset++;
    const slot = slotAt(offset);
    occupied.add(slot);
    centers.set(area, [(slot % columns + .5) * width / columns, height + 90 + Math.floor(slot / columns) * rowHeight]);

    function slotAt(offset) {
      return Math.floor(offset / columns) * columns + (firstColumn + offset) % columns;
    }
  }
  return paths.map(path => {
    const area = fileArea(path);
    const [x, y] = centers.get(area);
    const angle = 2 * Math.PI * hash('angle:' + path);
    const radius = 66 * Math.sqrt(hash('radius:' + path));
    return { area, x: x + radius * Math.cos(angle), y: y + radius * Math.sin(angle), labelX: x, labelY: y + 80 };
  });
}

function taskPosition(task, files) {
  const centers = new Map(files.map(file => [file.area, file]));
  const groups = [...centers.values()];
  const centerX = groups.reduce((sum, file) => sum + file.labelX, 0) / groups.length;
  const centerY = groups.reduce((sum, file) => sum + file.labelY - 80, 0) / groups.length;
  const angle = hash('task:' + task.id) * 2 * Math.PI;
  const radius = groups.length === 1 ? 78 + 15 * hash(task.id) : 12 + 110 * hash(task.id);
  return { x: centerX + Math.cos(angle) * radius, y: centerY + Math.sin(angle) * radius };
}

export function unlinkedPositions(count, { x, y, width, height }) {
  const columns = Math.ceil(Math.sqrt(count * 2));
  const spacing = 32;
  return Array.from({ length: count }, (_, index) => {
    const column = index % columns;
    const rowSize = Math.min(columns, count - index + column);
    return {
      x: x + width / 2 + (column - (rowSize - 1) / 2) * spacing,
      y: y + height + 36 + Math.floor(index / columns) * spacing,
    };
  });
}

export function mapViewBox({ x, y, width, height }) {
  // Leave room for strokes and note markers, and limit magnification on sparse maps.
  const w = Math.max(320, width + 48), h = Math.max(200, height + 48);
  return [x + (width - w) / 2, y + (height - h) / 2, w, h];
}

const xy = point => `${point.x.toFixed(1)} ${point.y.toFixed(1)}`;
const linksPath = (from, files) => files.map(file => `M${xy(from)}L${xy(file)}`).join('');

export function mountGraph(host, { project, api, go }) {
  host.innerHTML = `<section class="project-graph living-graph stack" aria-label="Project map">
    <div class="graph-actions">
      <label>Period <select data-period><option value="today">Today</option><option value="fortnight" selected>14 days</option><option value="all">All time</option></select></label>
      <button class="primary" type="button" data-play>Play it back</button>
      <label>Playback position <input data-scrub type="range" min="0" max="1000" value="1000"><output class="hint" data-play-position aria-hidden="true">End of playback</output></label>
      <label><input data-notes type="checkbox"> Show notes</label>
    </div>
    <p class="hint">Choose a period for task activity. Play it back or move the slider to see tasks reach their files in order. Show notes adds squares beside the files they mention.</p>
    <ul class="living-legend" aria-label="Task states">${Object.entries(tones).map(([key, [label]]) => `<li data-tone="${key}">${label}</li>`).join('')}<li>Other states</li></ul>
    <div class="graph-stage living-stage">
      <svg viewBox="0 0 ${width} ${height}" role="img" aria-label="File clusters and task rings. Use the task buttons below to explore."></svg>
    </div>
    <p class="hint" data-status role="status">Loading the map…</p>
    <section class="card stack living-selection" tabindex="-1" data-selection aria-label="Selected item" hidden></section>
    <div class="graph-actions living-tasks" data-tasks role="group" aria-label="Tasks on the map"></div>
    <details class="adv" data-explorer><summary>Open the original graph explorer</summary><p class="hint">Search or browse every kind of item, focus on connections, or arrange and pin items in 3D.</p><div data-classic></div></details>
  </section>`;
  const root = host.firstElementChild;
  const get = key => root.querySelector(`[data-${key}]`);
  const svg = root.querySelector('svg'), panel = get('selection'), taskButtons = get('tasks');
  const play = get('play'), scrub = get('scrub'), status = get('status'), explorer = get('explorer');
  const playPosition = get('play-position');
  const dateLabel = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const abort = new AbortController();
  const on = (element, event, fn) => element.addEventListener(event, fn, { signal: abort.signal });
  let nodes = new Map(), positions = new Map(), neighbors = new Map(), tasks = [], rings = [];
  let files = [], notes = [], mappedFiles = new Set(), selection = null, hovered = null, shownItem = null, railRequest = 0;
  let graphData, fingerprint, disposed = false, generation = 0, classic, frame = 0, playing = false, previous = null;
  let fraction = 1, start = 0, end = 1, ready = false;

  function paintSelection() {
    const item = nodes.get(hovered ?? selection);
    if (shownItem === item) return;
    shownItem = item;
    railRequest++;
    panel.hidden = !item;
    if (!item) { panel.replaceChildren(); return; }
    const related = neighbors.get(item.id);
    const files = [...related.keys()].map(id => nodes.get(id)).filter(node => node.kind === 'file');
    const areas = [...new Set(files.map(file => positions.get(file.id).area))];
    const state = item.kind === 'task' ? graphState(item) : null;
    const id = item.id.slice(item.kind.length + 1);
    panel.innerHTML = `<div class="graph-panel-top"><span class="hint">${esc(state ? id : kinds[item.kind])}</span>
      <button class="quiet" type="button" data-clear aria-label="Clear selection">×</button></div>
      <h2>${esc(item.label)}</h2>
      ${state ? `<p class="state">${esc(state.label)}</p><p>${files.length ? `This task touched ${files.length} ${files.length === 1 ? 'file' : 'files'} in ${esc(areas.join(', '))}.` : 'No touched files are recorded for this task.'}</p>` : ''}
      ${item.href ? `<p><a href="${esc(item.href)}" data-open>Open ${state ? 'the task' : 'this item'}</a></p>` : ''}
      ${state ? '<details class="adv" data-progress><summary>Task progress</summary><div data-rail></div></details>' : ''}
      <details class="adv"><summary>Connections (${related.size})</summary>
      ${related.size ? `<ul class="rows">${[...related].map(([id, reasons]) => `<li><button class="quiet" type="button" data-select="${esc(id)}">${esc(nodes.get(id).label)}</button> <span class="hint">${esc([...reasons].join(', '))}</span></li>`).join('')}</ul>` : '<p class="empty">No connections are recorded for this item.</p>'}</details>`;
    const progress = panel.querySelector('[data-progress]');
    if (progress) on(progress, 'toggle', async () => {
      const rail = progress.querySelector('[data-rail]');
      if (!progress.open || rail.dataset.loaded) return;
      const request = ++railRequest;
      rail.textContent = 'Loading task progress…';
      try {
        const data = await api(`/api/tasks/${encodeURIComponent(id)}?view=brief`);
        if (disposed || request !== railRequest) return;
        rail.dataset.loaded = 'true';
        const page = { data, selectedStage: null, paint() {
          const failed = data.task.state === 'stuck' && data.task.needs_you_reason;
          rail.innerHTML = stageRail(data.task, this.selectedStage, { esc, reason: failed || '' })
            || '<p class="empty">No stage information is available. Open the task for details.</p>';
          bindStageRail(rail, this);
        } };
        page.paint();
      } catch {
        if (request === railRequest) rail.textContent = 'Could not load task progress. Reopen this section to retry.';
      }
    });
  }

  function highlight() {
    const item = hovered ?? selection;
    const related = neighbors.get(item);
    svg.dataset.highlight = String(Boolean(item));
    for (const element of svg.querySelectorAll('[data-node], [data-links]')) {
      const id = element.dataset.node ?? element.dataset.links;
      element.classList.toggle('is-lit', id === item || Boolean(related?.has(id)));
    }
    for (const button of taskButtons.children) button.setAttribute('aria-pressed', String(button.dataset.select === selection));
    paintSelection();
  }

  function renderNotes() {
    svg.querySelector('[data-note-layer]').innerHTML = get('notes').checked ? notes.filter(({ file }) => mappedFiles.has(file.id)).map(({ note, file, x, y }) =>
      `<path d="M${xy(file)}L${x} ${y}"/><rect data-node="${esc(note.id)}" x="${x - 3}" y="${y - 3}" width="6" height="6"><title>${esc(note.label)}</title></rect>`).join('') : '';
    highlight();
  }

  function renderTimeline() {
    const time = start + (end - start) * fraction;
    scrub.value = String(Math.round(fraction * 1000));
    const text = fraction === 1 ? 'End of playback' : fraction === 0 ? 'Start of playback' : dateLabel.format(time);
    if (scrub.getAttribute('aria-valuetext') !== text) {
      scrub.setAttribute('aria-valuetext', text);
      playPosition.textContent = text;
    }
    for (const ring of rings) {
      const visible = fraction === 1 || (fraction > 0 && time >= ring.appears);
      const settled = fraction === 1 || !ring.lands || time >= ring.lands;
      const reach = !visible ? 0 : motion.matches || fraction === 1 ? 1 : Math.min(1, (time - ring.appears) / ring.reach);
      if (ring.visible !== visible) {
        ring.marker.toggleAttribute('hidden', !visible);
        ring.lines?.toggleAttribute('hidden', !visible);
        ring.button.hidden = !visible;
        ring.visible = visible;
      }
      if (ring.settled !== settled) {
        const state = settled ? ring.state : { key: 'progress', label: tones.progress[0], color: tones.progress[1] };
        ring.marker.dataset.tone = state.key;
        ring.marker.style.setProperty('--ring', `var(${state.color})`);
        ring.marker.querySelector('title').textContent = `${ring.task.id.slice(5)} · ${ring.task.label} · ${state.label}`;
        ring.button.querySelector('.hint').textContent = `· ${state.label}`;
        ring.settled = settled;
      }
      if (visible && ring.lines && ring.lastReach !== reach) {
        if (reach === 1) ring.lines.removeAttribute('clip-path');
        else {
          ring.lines.setAttribute('clip-path', `url(#living-reach-${ring.index})`);
          ring.clip.setAttribute('r', (ring.distance * reach).toFixed(1));
        }
        ring.lastReach = reach;
      }
    }
  }

  function stop() {
    playing = false;
    cancelAnimationFrame(frame);
    previous = null;
    play.textContent = fraction > 0 && fraction < 1 ? 'Resume playback' : 'Play it back';
    svg.classList.remove('is-playing');
  }

  function tick(now) {
    if (previous !== null) fraction = Math.min(1, fraction + Math.min(64, now - previous) / 14000);
    previous = now;
    renderTimeline();
    if (fraction < 1) frame = requestAnimationFrame(tick);
    else stop();
  }

  function draw() {
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const range = get('period').value;
    if (range === 'fortnight') midnight.setDate(midnight.getDate() - 13);
    const cutoff = range === 'all' ? 0 : midnight.getTime();
    const activity = task => Math.max(stamp(task.created), stamp(task.started), stamp(task.updated), stamp(task.landed));
    const begins = task => stamp(task.started) || stamp(task.created) || activity(task);
    const visible = tasks.filter(task => activity(task) >= cutoff).sort((a, b) => begins(a) - begins(b) || a.id.localeCompare(b.id));
    start = visible.length ? Math.max(cutoff, begins(visible[0])) : cutoff;
    const last = visible.reduce((latest, task) => Math.max(latest, activity(task)), start);
    end = last + Math.max(1000, .08 * (last - start));
    rings = visible.map((task, index) => {
      const touched = [...neighbors.get(task.id).keys()].map(id => positions.get(id)).filter(Boolean);
      const appears = Math.max(start, begins(task)), lands = stamp(task.landed);
      const reach = Math.max(1, Math.min((end - start) / 25, lands > appears ? lands - appears : Infinity));
      const point = touched.length ? taskPosition(task, touched) : null;
      const distance = touched.reduce((max, file) => Math.max(max, Math.hypot(file.x - point.x, file.y - point.y)), 0);
      return { index, task, files: touched, point, distance, state: graphState(task), appears, lands, reach };
    });
    mappedFiles = new Set(range === 'all' ? files.map(file => file.id) : rings.flatMap(ring => ring.files.map(file => file.id)));
    const periodFiles = files.filter(file => mappedFiles.has(file.id));
    const clusters = new Map(periodFiles.map(file => [file.area, file]));
    const linked = rings.filter(ring => ring.point);
    const unlinked = rings.filter(ring => !ring.point);
    svg.innerHTML = `<g data-map-content><defs>${linked.map(({ index, point }) => `<clipPath id="living-reach-${index}"><circle cx="${point.x}" cy="${point.y}" r="0"/></clipPath>`).join('')}</defs>
      <g class="living-links">${linked.map(({ task, point, files }) => `<path data-links="${esc(task.id)}" d="${linksPath(point, files)}"/>`).join('')}</g>
      <g class="living-files">${periodFiles.map(file => `<circle data-node="${esc(file.id)}" cx="${file.x}" cy="${file.y}" r="2.7"><title>${esc(file.label)}</title></circle>`).join('')}</g>
      <g class="living-labels">${[...clusters.values()].map(({ area, labelX, labelY }) => `<text x="${labelX}" y="${labelY}">${esc(area)}</text>`).join('')}</g>
      <g class="living-notes" data-note-layer></g><g data-rings></g></g>`;
    const content = svg.querySelector('[data-map-content]');
    // A drawing surface that cannot measure itself is treated as filling the default view.
    const measure = () => typeof content.getBBox === 'function' ? content.getBBox() : { x: 0, y: 0, width, height };
    if (unlinked.length) {
      // Include linked ring and label extents when reserving the edge rows.
      const bounds = measure();
      const linkedBottom = linked.reduce((bottom, { point }) => Math.max(bottom, point.y + 13), bounds.y + bounds.height);
      const points = unlinkedPositions(unlinked.length, { x: bounds.x, y: bounds.y, width: bounds.width, height: linkedBottom - bounds.y });
      unlinked.forEach((ring, index) => { ring.point = points[index]; });
    }
    content.querySelector('[data-rings]').innerHTML = rings.map(({ task, point, state }) => `<g class="living-ring" data-node="${esc(task.id)}" transform="translate(${xy(point)})">
        <title>${esc(task.id.slice(5))} · ${esc(task.label)} · ${esc(state.label)}</title>
        <circle class="living-halo" r="12"/><circle class="living-hit" r="10"/><circle class="living-mark" r="6"/>
      </g>`).join('');
    svg.setAttribute('viewBox', mapViewBox(measure()).join(' '));
    const focused = taskButtons.contains(document.activeElement) ? document.activeElement.dataset.select : null;
    taskButtons.innerHTML = rings.map(({ task, state }) => `<button class="quiet" type="button" data-select="${esc(task.id)}" aria-pressed="false">${esc(task.id.slice(5))} · ${esc(task.label)} <span class="hint">· ${esc(state.label)}</span></button>`).join('');
    const markers = svg.querySelectorAll('.living-ring'), lines = svg.querySelectorAll('[data-links]');
    const clips = svg.querySelectorAll('clipPath circle');
    rings.forEach((ring, index) => Object.assign(ring, { marker: markers[index], button: taskButtons.children[index] }));
    linked.forEach((ring, index) => Object.assign(ring, { lines: lines[index], clip: clips[index] }));
    if (focused) rings.find(ring => ring.task.id === focused)?.button.focus({ preventScroll: true });
    if (!rings.some(ring => ring.task.id === hovered)) hovered = null;
    play.disabled = scrub.disabled = rings.length === 0;
    status.textContent = rings.length ? `${rings.length} ${rings.length === 1 ? 'task' : 'tasks'} in this period · ${periodFiles.length} mapped files`
      : 'No task activity in this period. Choose a longer period or open the original explorer to browse other items.';
    renderTimeline();
    renderNotes();
  }

  on(get('period'), 'change', () => {
    if (!ready) return;
    fraction = 1; stop(); selection = hovered = null; draw();
  });
  on(get('notes'), 'change', () => { if (ready) renderNotes(); });
  on(play, 'click', () => {
    if (playing) { stop(); return; }
    if (fraction === 1) fraction = 0;
    selection = hovered = null; highlight();
    playing = true; play.textContent = 'Pause playback'; svg.classList.add('is-playing');
    renderTimeline(); frame = requestAnimationFrame(tick);
  });
  on(scrub, 'input', () => {
    fraction = Number(scrub.value) / 1000;
    stop(); hovered = selection = null; highlight(); renderTimeline();
  });
  on(motion, 'change', () => { if (ready) renderTimeline(); });
  on(document, 'visibilitychange', () => { if (document.hidden && playing) stop(); });
  on(svg, 'pointermove', event => {
    if (event.pointerType === 'touch') return;
    const id = event.target.closest('[data-node]')?.dataset.node;
    const next = id && nodes.get(id)?.kind === 'task' ? id : null;
    if (next !== hovered && !panel.contains(document.activeElement)) { hovered = next; highlight(); }
  });
  // Keep the last hovered card available when the pointer leaves the map for its link.
  on(svg, 'click', event => {
    const id = event.target.closest('[data-node]')?.dataset.node;
    selection = id ?? null; hovered = null; highlight();
  });
  on(root, 'click', event => {
    if (explorer.contains(event.target)) return;
    const target = event.target.closest('[data-select], [data-open], [data-clear]');
    if (!target) return;
    if (target.hasAttribute('data-open')) {
      if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) { event.preventDefault(); go(target.getAttribute('href')); }
      return;
    }
    const fromPanel = panel.contains(target);
    const old = selection ?? hovered;
    selection = target.dataset.select ?? null; hovered = null; highlight();
    if (selection && taskButtons.contains(target) && event.detail === 0) panel.focus();
    if (fromPanel) {
      if (selection) panel.querySelector('[data-clear]')?.focus();
      else (rings.find(ring => ring.task.id === old && !ring.button.hidden)?.button || play).focus();
    }
  });
  on(explorer, 'toggle', async () => {
    if (!explorer.open) return;
    if (classic) { classic.reload(); return; }
    const legacy = await import('./graph.js');
    if (!disposed && explorer.open && !classic) {
      classic = legacy.mountGraph(get('classic'), { project, go, async api(path) {
        const data = graphData ?? await api(path);
        const files = data.nodes.filter(node => node.kind === 'file').slice(0, 60);
        const nodes = [...data.nodes.filter(node => node.kind !== 'file'), ...files];
        const ids = new Set(nodes.map(node => node.id));
        return { nodes, edges: data.edges.filter(edge => ids.has(edge.from) && ids.has(edge.to)) };
      } });
    }
  });

  async function reload() {
    const version = ++generation;
    try {
      const data = await api(`/api/projects/${encodeURIComponent(project)}/graph`);
      if (disposed || version !== generation || !host.isConnected) return;
      graphData = data;
      if (explorer.open) classic?.reload();
      const signature = JSON.stringify(data);
      if (fingerprint === signature) return;
      fingerprint = signature;
      nodes = new Map(data.nodes.map(node => [node.id, node]));
      tasks = data.nodes.filter(node => node.kind === 'task');
      const fileNodes = data.nodes.filter(node => node.kind === 'file');
      const layout = filePositions(fileNodes.map(node => node.label));
      files = fileNodes.map((node, index) => ({ ...node, ...layout[index] }));
      positions = new Map(files.map(file => [file.id, file]));
      neighbors = new Map(data.nodes.map(node => [node.id, new Map()]));
      function connect(from, to, why) {
        const related = neighbors.get(from);
        if (!related.has(to)) related.set(to, new Set());
        related.get(to).add(why);
      }
      for (const { from, to, why } of data.edges) { connect(from, to, why); connect(to, from, why); }
      notes = data.nodes.filter(node => node.kind === 'note').flatMap(note =>
        [...neighbors.get(note.id).keys()].map(id => positions.get(id)).filter(Boolean).map(file => {
          const angle = hash(note.id + file.id) * 2 * Math.PI;
          return { note, file, x: file.x + 10 * Math.cos(angle), y: file.y + 10 * Math.sin(angle) };
        }));
      ready = true;
      if (!nodes.has(selection)) selection = null;
      if (!nodes.has(hovered)) hovered = null;
      draw();
    } catch (error) {
      if (!disposed && version === generation) status.textContent = `Could not load the map. Reload the page to try again. ${error.message}`;
    }
  }

  play.disabled = scrub.disabled = true;
  reload();
  return { reload, unmount() { disposed = true; stop(); abort.abort(); classic?.unmount(); } };
}
