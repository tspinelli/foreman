import { hash, labelLine, labelSize, layoutMap } from './living-layout.js';
import { bindStageRail, stageRail } from './stage-rail.js';

const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const kinds = { task: 'Task', file: 'File', note: 'Note', skill: 'Skill', rules: 'Rules' };
const activeStates = new Set(['planning', 'running', 'checking', 'landing']);
const tones = {
  landed: ['Landed', '--map-landed'],
  progress: ['In progress', '--map-progress'],
  waiting: ['Waiting on you', '--map-waiting'],
  stuck: ['Stuck', '--map-stuck'],
};
const stamp = value => Date.parse(value) || 0;
export function graphState(task) {
  const key = task.state === 'done' && !task.unlanded && task.landed_work !== false ? 'landed'
    : task.state === 'stuck' ? 'stuck'
    : ['waiting', 'questions', 'plan-ready', 'ready', 'decision'].includes(task.state) ? 'waiting'
    : activeStates.has(task.state) ? 'progress' : 'quiet';
  const [label, color] = tones[key] ?? [{ done: 'Finished without landing', inbox: 'Inbox', queued: 'Queued', cancelled: 'Cancelled' }[task.state] || 'Pending', '--rail-ink'];
  return { key, label, color };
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
    <p class="hint">Choose a period for task activity. Play it back or move the slider to watch tasks appear in order. Select a task to see it reach its files. Show notes adds squares beside the files they mention.</p>
    <p class="hint" data-no-notes hidden>No notes mention files in this period. Try a longer period or visit the project’s Notes page.</p>
    <ul class="living-legend" aria-label="Task states">${Object.entries(tones).map(([key, [label]]) => `<li data-tone="${key}">${label}</li>`).join('')}<li>Other states</li></ul>
    <div class="graph-stage living-stage">
      <svg width="960" height="540" viewBox="0 0 960 540" role="img" aria-label="File clusters and task rings. Open Browse tasks on the map to explore with the keyboard."></svg>
    </div>
    <p class="hint" data-status role="status">Loading the map…</p>
    <section class="card stack living-selection" tabindex="-1" data-selection aria-label="Selected item" hidden></section>
    <details class="adv" data-task-list hidden><summary>Browse tasks on the map</summary><div class="graph-actions living-tasks" data-tasks role="group" aria-label="Tasks on the map"></div></details>
    <details class="adv" data-note-list hidden><summary>Browse notes on the map</summary><div class="graph-actions living-tasks" data-note-buttons></div></details>
  </section>`;
  const root = host.firstElementChild;
  const get = key => root.querySelector(`[data-${key}]`);
  const svg = root.querySelector('svg'), panel = get('selection'), taskButtons = get('tasks');
  const play = get('play'), scrub = get('scrub'), status = get('status');
  const playPosition = get('play-position');
  const dateLabel = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const abort = new AbortController();
  const on = (element, event, fn) => element.addEventListener(event, fn, { signal: abort.signal });
  let nodes = new Map(), positions = new Map(), neighbors = new Map(), tasks = [], rings = [];
  let files = [], notes = [], selection = null, hovered = null, shownItem = null, railRequest = 0;
  let fingerprint, disposed = false, generation = 0, frame = 0, playing = false, previous = null;
  let fraction = 1, start = 0, end = 1, ready = false, stageWidth = 0, activeRing;
  let links, focusFiles, clip, previousLinkReach;
  const stage = svg.parentElement;
  const metrics = document.createElement('canvas').getContext('2d');
  metrics.font = `600 ${labelSize}px ${getComputedStyle(root).getPropertyValue('--font-ui')}`;
  const measure = text => metrics.measureText(text).width;

  const observer = new ResizeObserver(([entry]) => {
    const width = Math.floor(entry.contentRect.width);
    if (width > 40 && width !== stageWidth) {
      stageWidth = width;
      if (ready) draw();
    }
  });
  observer.observe(stage);

  function paintSelection() {
    const item = nodes.get(hovered ?? selection);
    if (shownItem === item) return;
    shownItem = item;
    railRequest++;
    panel.hidden = !item;
    if (!item) { panel.replaceChildren(); return; }
    const related = neighbors.get(item.id);
    const files = [...related.keys()].map(id => nodes.get(id)).filter(node => node.kind === 'file');
    const areas = [...new Set(files.map(file => positions.get(file.id)?.area).filter(Boolean))];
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
    activeRing = rings.find(ring => ring.task.id === item);
    previousLinkReach = undefined;
    links.setAttribute('d', activeRing ? linksPath(activeRing.point, activeRing.touched) : '');
    if (activeRing) links.style.setProperty('--link-opacity', Math.min(.52, 3 / Math.sqrt(activeRing.touched.length)));
    focusFiles.innerHTML = activeRing ? activeRing.touched.map(file =>
      `<circle data-node="${esc(file.id)}" cx="${file.x}" cy="${file.y}" r="3"><title>${esc(file.label)}</title></circle>`).join('') : '';
    renderLinks();
    svg.dataset.highlight = String(Boolean(item));
    for (const element of svg.querySelectorAll('[data-node]')) {
      const id = element.dataset.node;
      element.classList.toggle('is-lit', id === item || Boolean(related?.has(id)));
    }
    for (const button of taskButtons.children) button.setAttribute('aria-pressed', String(button.dataset.select === selection));
    paintSelection();
  }

  function renderNotes() {
    const shown = get('notes').checked;
    svg.querySelector('[data-note-layer]').innerHTML = shown ? notes.map(({ note, file, x, y }) =>
      `<path d="M${xy(file)}L${x} ${y}"/><rect data-node="${esc(note.id)}" x="${x - 3}" y="${y - 3}" width="6" height="6"><title>${esc(note.label)}</title></rect>`).join('') : '';
    const distinct = new Map(notes.map(({ note }) => [note.id, note]));
    get('no-notes').hidden = !shown || distinct.size > 0;
    get('note-list').hidden = !shown || distinct.size === 0;
    get('note-buttons').innerHTML = shown ? [...distinct.values()].map(note =>
      `<button class="quiet" type="button" data-select="${esc(note.id)}">${esc(note.label)}</button>`).join('') : '';
    highlight();
  }

  function renderLinks() {
    const ring = activeRing;
    const reach = ring?.visible ? ring.lastReach : 0;
    if (reach === previousLinkReach) return;
    previousLinkReach = reach;
    links.toggleAttribute('hidden', reach === 0);
    focusFiles.toggleAttribute('hidden', reach === 0);
    for (const layer of [links, focusFiles]) {
      if (reach > 0 && reach < 1) layer.setAttribute('clip-path', 'url(#living-reach)');
      else layer.removeAttribute('clip-path');
    }
    if (reach > 0 && reach < 1) {
      clip.setAttribute('cx', ring.point.x);
      clip.setAttribute('cy', ring.point.y);
      clip.setAttribute('r', ring.distance * reach);
    }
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
        ring.button.hidden = !visible;
        ring.visible = visible;
      }
      if (ring.settled !== settled) {
        const state = settled ? ring.state : { key: 'progress', label: tones.progress[0], color: tones.progress[1] };
        ring.marker.dataset.tone = state.key;
        ring.marker.style.setProperty('--ring', `var(${state.color})`);
        ring.marker.querySelector('title').textContent = `${ring.task.label} (${state.label})`;
        ring.button.querySelector('.hint').textContent = `(${state.label})`;
        ring.settled = settled;
      }
      ring.lastReach = reach;
    }
    renderLinks();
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
    rings = visible.map(task => ({
      task,
      files: [...neighbors.get(task.id).keys()].filter(id => nodes.get(id).kind === 'file'),
      state: graphState(task), appears: Math.max(start, begins(task)), lands: stamp(task.landed),
    }));
    const mapped = new Set(rings.flatMap(ring => ring.files));
    const periodFiles = range === 'all' ? files : files.filter(file => mapped.has(file.id));
    const width = stageWidth ||= Math.floor(svg.getBoundingClientRect().width) || 960;
    const narrow = Math.max(0, Math.min(1, (800 - width) / 320));
    const height = width * (9 / 16 + narrow * (1.45 - 9 / 16));
    const layout = layoutMap(periodFiles, rings, { width, height }, measure);
    positions = layout.positions;
    notes = [...nodes.values()].filter(node => node.kind === 'note').flatMap(note =>
      [...neighbors.get(note.id).keys()].map(id => positions.get(id)).filter(Boolean).map(file => {
        const angle = hash(note.id + file.id) * 2 * Math.PI;
        return { note, file, x: file.x + 6 * Math.cos(angle), y: file.y + 6 * Math.sin(angle) };
      }));
    rings.forEach((ring, index) => {
      ring.point = layout.points[index];
      ring.touched = ring.files.map(id => positions.get(id));
      ring.distance = ring.touched.reduce((max, file) => Math.max(max, Math.hypot(file.x - ring.point.x, file.y - ring.point.y)), 0);
      ring.reach = Math.max(1, Math.min((end - start) / 25, ring.lands > ring.appears ? ring.lands - ring.appears : Infinity));
    });
    svg.setAttribute('viewBox', `0 0 ${width} ${layout.bounds.height}`);
    svg.setAttribute('width', width);
    svg.setAttribute('height', layout.bounds.height);
    svg.innerHTML = `<defs><clipPath id="living-reach"><circle r="0"/></clipPath></defs>
      <g class="living-files">${layout.areas.map(area => {
        const radius = area.files.length > 20 ? 1.15 : 1.9;
        const marks = area.files.map(file =>
          `M${xy(positions.get(file.id))}h.01`).join('');
        return `<path d="${marks}" stroke-width="${radius * 2}"/>`;
      }).join('')}</g>
      <g class="living-links"><path data-links/></g>
      <g class="living-files" data-focus-files></g>
      <g class="living-labels" font-size="${labelSize}">${layout.areas.map(area =>
        `<text>${area.lines.map((line, index) => `<tspan x="${area.x}" y="${area.y + labelLine * index}">${esc(line)}</tspan>`).join('')}</text>`).join('')}</g>
      <g class="living-notes" data-note-layer></g>
      <g>${rings.map(({ task, point, state }) => `<g class="living-ring" data-node="${esc(task.id)}" transform="translate(${xy(point)})">
        <title>${esc(task.label)} (${esc(state.label)})</title>
        <circle class="living-halo" r="${layout.ringRadius}"/><circle class="living-hit" r="${layout.ringRadius}"/><circle class="living-mark" r="${layout.ringRadius - 1}"/>
      </g>`).join('')}</g>`;
    const focused = taskButtons.contains(document.activeElement) ? document.activeElement.dataset.select : null;
    taskButtons.innerHTML = rings.map(({ task, state }) => `<button class="quiet" type="button" data-select="${esc(task.id)}" aria-pressed="false">${esc(task.label)} <span class="hint">(${esc(state.label)})</span></button>`).join('');
    const markers = svg.querySelectorAll('.living-ring');
    rings.forEach((ring, index) => Object.assign(ring, { marker: markers[index], button: taskButtons.children[index] }));
    activeRing = null;
    links = svg.querySelector('[data-links]');
    focusFiles = svg.querySelector('[data-focus-files]');
    clip = svg.querySelector('clipPath circle');
    previousLinkReach = undefined;
    shownItem = null;
    if (focused) rings.find(ring => ring.task.id === focused)?.button.focus({ preventScroll: true });
    if (!rings.some(ring => ring.task.id === hovered)) hovered = null;
    if (nodes.get(selection)?.kind === 'task' && !rings.some(ring => ring.task.id === selection)) selection = null;
    if (nodes.get(selection)?.kind === 'file' && !positions.has(selection)) selection = null;
    get('task-list').hidden = rings.length === 0;
    play.disabled = scrub.disabled = rings.length === 0;
    status.textContent = rings.length ? `${rings.length} ${rings.length === 1 ? 'task' : 'tasks'} in this period, with ${periodFiles.length} mapped files`
      : 'No task activity in this period. Choose a longer period or return to the original graph to browse other items.';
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
    hovered = null; highlight();
    playing = true; play.textContent = 'Pause playback'; svg.classList.add('is-playing');
    renderTimeline(); frame = requestAnimationFrame(tick);
  });
  on(scrub, 'input', () => {
    fraction = Number(scrub.value) / 1000;
    stop(); hovered = null; highlight(); renderTimeline();
  });
  on(motion, 'change', () => { if (ready) renderTimeline(); });
  on(document, 'visibilitychange', () => { if (document.hidden && playing) stop(); });
  on(svg, 'pointermove', event => {
    if (!ready || event.pointerType === 'touch') return;
    const id = event.target.closest('[data-node]')?.dataset.node;
    const next = id && nodes.get(id)?.kind === 'task' ? id : null;
    if (next !== hovered && !panel.contains(document.activeElement)) { hovered = next; highlight(); }
  });
  on(svg, 'pointerleave', () => {
    if (hovered) { hovered = null; highlight(); }
  });
  on(svg, 'click', event => {
    if (!ready) return;
    const id = event.target.closest('[data-node]')?.dataset.node;
    selection = id ?? null; hovered = null; highlight();
  });
  on(root, 'click', event => {
    const target = event.target.closest('[data-select], [data-open], [data-clear]');
    if (!target) return;
    if (target.hasAttribute('data-open')) {
      if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) { event.preventDefault(); go(target.getAttribute('href')); }
      return;
    }
    const fromPanel = panel.contains(target);
    const old = selection ?? hovered;
    selection = target.dataset.select ?? null; hovered = null; highlight();
    if (selection && !fromPanel && event.detail === 0) panel.focus();
    if (fromPanel) {
      if (selection) panel.querySelector('[data-clear]')?.focus();
      else (get('task-list').open && rings.find(ring => ring.task.id === old && !ring.button.hidden)?.button || play).focus();
    }
  });
  async function reload() {
    const version = ++generation;
    try {
      const data = await api(`/api/projects/${encodeURIComponent(project)}/graph`);
      if (disposed || version !== generation || !host.isConnected) return;
      const signature = JSON.stringify(data);
      if (fingerprint === signature) return;
      nodes = new Map(data.nodes.map(node => [node.id, node]));
      tasks = data.nodes.filter(node => node.kind === 'task');
      files = data.nodes.filter(node => node.kind === 'file');
      neighbors = new Map(data.nodes.map(node => [node.id, new Map()]));
      function connect(from, to, why) {
        const related = neighbors.get(from);
        if (!related.has(to)) related.set(to, new Set());
        related.get(to).add(why);
      }
      for (const { from, to, why } of data.edges) { connect(from, to, why); connect(to, from, why); }
      ready = true;
      if (!nodes.has(selection)) selection = null;
      if (!nodes.has(hovered)) hovered = null;
      draw();
      fingerprint = signature;
    } catch (error) {
      if (!disposed && version === generation) status.textContent = `Could not load the map. Reload the page to try again. ${error.message}`;
    }
  }

  play.disabled = scrub.disabled = true;
  reload();
  return { reload, unmount() { disposed = true; stop(); abort.abort(); observer.disconnect(); } };
}
