import { buildTime } from "./ui-helpers.js";

// Suggestions stay in the form until the owner saves. Release commands always need an explicit choice.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const lines = (items) => (items || []).map(item => typeof item === 'string' ? item : item.path || item.command).join('\n');
export const storageSize = n => n >= 1e9 ? (n / 1e9).toFixed(1) + ' GB' : n > 0 && n < 1e6 ? 'under 1 MB' : Math.round((n || 0) / 1e6) + ' MB';
export function buildStorageHtml(project, builds, folderPath, { compact = false } = {}) {
  if (!builds) return '';
  const size = storageSize;
  const rows = builds.copies.map(copy => `<li><span class="t">${esc(copy.name)}</span><span class="sub">${size(copy.bytes)}, ${esc(copy.why)}</span>${(copy.paths || []).map(({ path, terminal }) => `<span class="sub">${folderPath(path, { terminal })}</span>`).join('')}${copy.removable && copy.removable_bytes >= 10_000_000 ? `<button type="button" class="quiet" data-cleanup="${esc(project)}" data-item="${esc(copy.item)}" aria-label="Clean up ${esc(copy.name)}">${copy.item === 'release-cache' ? 'Remove build cache' : 'Clean up now'} (${size(copy.removable_bytes)})</button>` : ''}</li>`).join('');
  const cleanup = builds.total_removable >= 10_000_000;
  const button = cleanup ? `<button type="button" class="quiet" data-cleanup="${esc(project)}">Clean up all (frees ${size(builds.total_removable)})</button>` : '';
  const used = builds.copies.reduce((total, copy) => total + copy.bytes, builds.owner || 0);
  return `<div data-build-storage>${compact ? `<div class="health-line"><span>${size(used)} used</span><span>${cleanup ? size(builds.total_removable) + ' can be freed' : 'Nothing to clean up'}</span>${button}</div>` : '<h3>Project storage</h3>'}
    <details class="adv"><summary>Storage items (${builds.copies.length})</summary>${rows ? `<ul class="rows">${rows}</ul>` : '<p class="empty">No working copies or caches yet. Run a task to create one.</p>'}<p class="hint">Xcode folders for your own checkout use ${size(builds.owner)}. You manage those in Xcode.</p></details>
    ${compact ? '' : cleanup ? button + '<p class="hint">Removes eligible items for this project. Open Storage items to see what will be kept.</p>' : '<p class="hint">Nothing to clean up</p>'}
    ${builds.last?.projects?.[project] > 0 ? `<p class="hint" role="status">Freed ${size(builds.last.projects[project])} in the last cleanup.</p>` : ''}
    ${compact ? '' : (builds.warnings || []).map(w => `<p class="hint">Cleanup warning: ${esc(w)}</p>`).join('')}</div>`;
}
export function readCacheFields() {
  return { keep_release_cache: document.getElementById("pf-keep-release-cache").checked, xcode_cache: document.getElementById("pf-xcode-cache").checked };
}
export function retentionField(project) {
  return `<div><label for="pf-keep-finished">Keep finished copies for N days</label><input id="pf-keep-finished" type="number" min="0" max="30" step="1" value="${esc(project.keep_finished_days ?? 1)}"><p class="hint">Remaining finished copies, their build logs and an idle chat copy without changes expire after this many days. Finished task build output is cleared immediately. Active, Ready, Stuck, release and fixed build copies stay available.</p><label><input id="pf-keep-release-cache" role="switch" type="checkbox" ${project.keep_release_cache !== false ? 'checked' : ''}> Keep the release build cache</label><p class="hint">Keeps Xcode’s release build files so the next release builds faster. Turn off to free the space after each release.</p>
    <label><input id="pf-xcode-cache" role="switch" type="checkbox" ${project.xcode_cache !== false ? 'checked' : ''}> Speed up simulator builds with Xcode's compilation cache</label>
    <p class="hint">Repeat Try it simulator builds can reuse compiled files. Foreman keeps them in its cache folder and clears the project cache when it reaches 10 GB. Turn this off to build without the cache.</p></div>`;
}
export function setupProject(check) {
  const s = check.suggestion;
  return { name: check.name, base: s.base || check.current, setup: s.setup || '', checks: (s.checks || []).map(c => typeof c === 'string' ? c : c.command), gates: { ...s.gates, sensitive: s.sensitive || [] }, prepare: s.prepare || {}, build_gate: s.build_gate, share: (s.share || []).map(p => typeof p === 'string' ? p : p.path), try: (s.try || []).map(({ name, full, fast, native }) => ({ name, full, ...(fast ? { fast } : {}), ...(native ? { native } : {}) })), agent: 'codex', rules: '' };
}
function fields(s) {
  const r = s.reasons || {}, fallback = 'The agent suggested this after reading the project files. See its notes below.';
  return [
    ['pf-name', 'Name', s.name, r.name],
    ['pf-base', 'Start new work from', s.base || undefined, r.base],
    ['pf-setup', 'Get it ready', s.setup, r.setup],
    ...['packages', 'pods', 'generated'].filter(key => s.prepare?.[key]).map(key => [`pf-${key}`, { packages: 'Package folders', pods: 'CocoaPods folders', generated: 'Generated native folders' }[key], s.prepare[key].join(', '), 'Detected from lockfiles and native dependencies.']),
    ['pf-checks', 'Checks', lines(s.checks), (s.checks || []).map(c => typeof c === 'string' ? r[c] : c.why).filter(Boolean).join(' ')],
    ...['types', 'lint', 'tests'].map(key => [`pf-g-${key}`, { types: 'Type check', lint: 'Lint', tests: 'Tests' }[key], s.gates?.[key] || '', r[`gates.${key}`]]),
    ['pf-g-tests_full', 'Full test suite', s.gates?.tests_full, r['gates.tests_full']],
    ['pf-try', 'Try it', (s.try || []).map(t => [t.name, t.full, t.fast || '', t.native?.join(', ') || ''].join(' | ')).join('\n'), (s.try || []).map(t => [t.why || r[`try.${t.name}`], t.needs].filter(Boolean).join(' ')).join(' ')],
    ['pf-share', 'Local files each task needs', lines(s.share), [...new Set((s.share || []).map(p => typeof p === 'string' ? r[`share.${p}`] : p.why))].join(' ')],
    ['pf-g-sens', 'Sensitive code', (s.sensitive || []).join(', '), [...new Set((s.sensitive || []).map(p => r[`sensitive.${p}`]).filter(Boolean))].join(' ')],
    ['pf-release', 'Release command', s.release?.command, s.release?.why],
    ['pf-rules', 'Rules for agents', s.rules ? lines(s.rules) : undefined, 'Short project rules suggested by the agent.'],
  ].filter(([, , value]) => value !== undefined).map(([id, label, value, why]) => ({ id, label, value, why: why || fallback }));
}
function hint(field, changed = false) {
  const input = document.getElementById(field.id); if (!input) return;
  document.getElementById(`${field.id}-found`)?.remove();
  const p = document.createElement('p'); p.id = `${field.id}-found`; p.className = 'hint';
  p.textContent = `${changed ? 'Changed by the agent. ' : ''}${field.why}`;
  input.insertAdjacentElement('afterend', p);
}
export const preparedSize = n => n >= 1073741824 ? (n / 1073741824).toFixed(1) + ' GB' : Math.round(n / 1048576) + ' MB';

export function showTrySuggestion(form, { try_suggestion: suggestion, try_warning: warning }) {
  const hint = form.querySelector('[data-try-suggestion]');
  const input = form.querySelector('#pf-try');
  hint.dataset.trySuggestion = 'loaded';
  hint.hidden = !suggestion && !warning;
  hint.textContent = warning || '';
  if (!suggestion) return;
  const { command, reason, target } = suggestion;
  hint.insertAdjacentHTML('beforeend', ` ${esc(reason)} <code>${esc(command)}</code>
    <button type="button" class="quiet">Use this</button> ${target ? `Saves this command for ${esc(target)}.` : 'Adds and saves a web target.'}`);
  hint.querySelector('button').onclick = () => {
    const rows = input.value.split('\n');
    const names = rows.map(row => row.split('|')[0].trim());
    const index = names.indexOf(target);
    if (index >= 0) {
      const fields = rows[index].split('|');
      fields[1] = ' ' + command + (fields.length > 2 ? ' ' : '');
      rows[index] = fields.join('|');
    } else {
      let name = 'Web';
      for (let n = 2; names.includes(name); n++) name = 'Web ' + n;
      rows.push(name + ' | ' + command);
    }
    input.value = rows.join('\n').trim();
    input.dispatchEvent(new Event('change', { bubbles: true }));
  };
}
export function mountSetup(host, { api, mountDiff, folder, project, initial, adding = false }) {
  host.innerHTML = `<h2>${adding ? 'What Foreman found' : "Check this project's setup"}</h2><p class="hint">Foreman checks how this project is built and tested, and suggests changes. Look again re-reads the files for free; Ask an agent uses one read-only agent run. ${adding ? "Suggestions are saved when you add the project." : "Choose Use this to save an individual suggestion."}</p><div class="actions"><button type="button" data-setup="look">Look again</button><button type="button" data-setup="agent">${adding ? 'Ask an agent to work out the setup' : 'Ask an agent'}</button></div><div data-setup-result aria-live="polite"></div><div class="form" data-preparation-info></div>`;
  const apply = (input, value) => {
    input.value = value;
    if (!adding) input.dispatchEvent(new Event("change", { bubbles: true }));
  };
  function testPickers(files) {
    for (const select of document.querySelectorAll('[data-test-picker]')) {
      select.replaceChildren(new Option('Choose a test to add…', ''));
      for (const file of files || []) select.add(new Option(file, file));
      select.hidden = !files?.length;
      select.onchange = () => {
        const list = document.getElementById(select.dataset.testPicker);
        apply(list, [...new Set([...list.value.split('\n').map(line => line.trim()), select.value].filter(Boolean))].join('\n'));
        select.value = '';
      };
    }
  }
  if (project) api(`/api/projects/${encodeURIComponent(project)}/preparation`).then(async info => {
    const { folderPath } = await import("./app.js");
    const out = host.querySelector('[data-preparation-info]'); if (!out || !host.isConnected) return;
    testPickers(info.test_files);
    const form = host.closest('form');
    // A save can finish before this initial inspection.
    if (form?.querySelector('[data-try-suggestion=""]')) showTrySuggestion(form, info);
    const android = host.closest('form')?.querySelector('[data-android-command]');
    if (android && info.android_command) {
      android.hidden = false;
      android.querySelector('input').placeholder = info.android_command;
      android.querySelector('[data-android-detected]').textContent = 'Detected command: ' + info.android_command + '.';
    }
    const gate = host.closest('form')?.querySelector('[data-build-gate]');
    if (gate) {
      const detected = info.build_gate_suggestion?.command;
      const button = gate.querySelector('button');
      button.disabled = !detected;
      button.onclick = () => apply(gate.querySelector('#pf-build-command'), detected);
      gate.querySelector('[data-build-detection]').textContent = detected ? 'Use the detected command to save it as the compile command.' : 'Foreman could not detect a compile command. Enter one to turn the gate on.';
      if (info.build_gate_ms != null) gate.querySelector('[data-build-time]').textContent = `The last gate build took ${buildTime(info.build_gate_ms)}. Turn this off if it costs more than it saves.`;
    }
    const launch = host.closest('form')?.querySelector('[data-release-launch]');
    if (launch && info.release_launch) {
      const { command, reason, no_app } = info.release_launch;
      const noIOS = Boolean(no_app && !launch.querySelector('#pf-release-launch-command').value.trim());
      launch.hidden = noIOS && !info.android_command;
      launch.querySelector('[data-ios-release-launch]').hidden = noIOS;
      const button = launch.querySelector('button');
      button.disabled = !command;
      button.onclick = () => apply(launch.querySelector('#pf-release-launch-command'), command);
      launch.querySelector('[data-release-launch-detection]').textContent = command ? `Detected command: ${command}`
        : `Foreman could not work out a release simulator build: ${reason} Enter a command, or leave this empty and the launch check is skipped.`;
    }
    const size = preparedSize;
    out.innerHTML = `<h3>What Foreman prepares before each task</h3><ul class="rows"><li><span class="t">Package folders</span><span class="sub"><code>${esc(info.packages.join(', ') || 'None detected')}</code></span></li>${info.pods.length ? `<li><span class="t">CocoaPods folders</span><span class="sub"><code>${esc(info.pods.join(', '))}</code></span></li>` : ''}${info.generated.length ? `<li><span class="t">Generated output</span><span class="sub"><code>${esc(info.generated.join(', '))}</code></span></li>` : ''}${info.pods.length || info.generated.length ? `<li><span class="t">Native inputs</span><span class="sub"><code>${esc(info.native.join(', '))}</code></span></li>` : ''}</ul><p class="hint">Foreman installs these once and reuses them across task copies. Unused ones are removed after 14 days. Change folders and commands under <a href="#pf-adv">Prepare a task copy</a>.</p>
      <div class="form" data-disk-use><h3>Disk use</h3><ul class="rows"><li><span class="t">Build folder</span><span class="actions flush"><button type="button" class="quiet" data-open-folder="${esc(project)}" data-folder="build">Open in Finder</button></span><span class="sub">${folderPath(info.build_dir, { terminal: false })}</span></li>
        <li><span class="hint">Prepared files: <span data-prepared-size>${size(info.bytes)}</span>. Build folder: <span data-build-size>${size(info.build_bytes)}</span>. Build copy: <span data-copy-size>${size(info.copy_bytes || 0)}</span>.${info.last_full_build_ms != null ? ` Last full build took ${Math.max(1, Math.round(info.last_full_build_ms / 60000))} min.` : ''}</span>
          <span class="actions flush"><button type="button" class="quiet" data-clear-prepared="${esc(project)}">Clear prepared files</button><button type="button" class="quiet" data-clear-build="${esc(project)}">Clear this project’s build folder</button></span></li></ul></div>`;
    out.querySelector('a[href="#pf-adv"]').onclick = event => {
      const advanced = document.getElementById('pf-adv'); if (!advanced) return;
      event.preventDefault(); event.stopPropagation(); advanced.open = true; advanced.scrollIntoView();
    };
    const disk = out.querySelector('[data-disk-use]');
    for (const hint of info.speed_hints || []) {
      const card = document.createElement('div'); card.className = 'card';
      card.innerHTML = `<p class="hint">${esc(hint.text)}</p><div class="actions"><button type="button">Create a task to change this</button></div>`;
      const button = card.querySelector('button');
      button.onclick = async () => {
        button.disabled = true;
        try {
          const result = await api(`/api/projects/${encodeURIComponent(project)}/tasks`, { method: 'POST', body: { title: hint.title, request: hint.request, backlog: true } });
          location.href = `/t/${encodeURIComponent(result.task.id)}`;
        } catch (error) { button.disabled = false; button.textContent = error.message; }
      };
      disk.append(card);
    }
    api(`/api/projects/${encodeURIComponent(project)}/release/storage`).then(storage => { if (disk.isConnected) disk.insertAdjacentHTML('beforeend', buildStorageHtml(project, storage.builds, folderPath)); }).catch(() => { if (disk.isConnected) disk.insertAdjacentHTML('beforeend', '<p class="hint">Storage could not be measured. Reopen project settings to try again.</p>'); });
  }).catch(() => {
    const form = host.closest('form');
    const hint = form?.querySelector('[data-build-detection]');
    if (hint) hint.textContent = 'Foreman could not check for a compile command. Reopen Project settings to try again, or enter a command below.';
    const launchHint = form?.querySelector('[data-release-launch-detection]');
    if (launchHint) launchHint.textContent = 'Foreman could not look for a release simulator build command. Reopen Project settings to try again, or enter a command below.';
  });
  const out = host.querySelector('[data-setup-result]');
  let busy = false;
  const show = (s, agent = false) => {
    if (s.test_files) testPickers(s.test_files);
    const proposals = fields(s), changes = [];
    for (const f of proposals) {
      const input = document.getElementById(f.id); if (!input) continue;
      if (adding && f.id !== 'pf-release') {
        const changed = input.value !== f.value;
        if (agent) input.value = f.value;
        if (f.value || agent && changed) hint(f, agent && changed);
      }
      if (input.value !== f.value && (f.value || !adding)) changes.push(f);
    }
    const notes = Array.isArray(s.notes) ? s.notes : s.notes ? [s.notes] : [];
    const found = proposals.filter(f => f.value && f.id !== 'pf-release');
    out.innerHTML = `${adding ? `<ul>${found.map(f => `<li><strong>${esc(f.label)}:</strong> ${esc(f.value)} <span class="soft">${esc(f.why)}</span></li>`).join('')}</ul>` : ''}
      ${Object.keys(s.prepare?.generated_from || {}).length ? `<ul class="rows"><li><strong>Generated files</strong><span class="sub">${Object.entries(s.prepare.generated_from).map(([path, sources]) => esc(path + ' from ' + sources.join(' + '))).join('<br>')}</span><span class="hint">Foreman regenerates these when their source changes.</span></li></ul>` : ''}
      ${changes.length ? `<p class="hint">Review each difference, then choose Use this to ${adding ? "fill in the form" : "save that setting"}.</p>${changes.map((f, i) => `<div class="form inset-top"><h3>${esc(f.label)}</h3><div data-setup-diff="${i}"></div><p class="hint">${esc(f.why)}</p><div class="actions compact"><button type="button" data-setup-use="${i}">Use this</button></div></div>`).join('')}` : !adding ? '<p>No differences found.</p>' : ''}
      ${(s.questions || []).length ? `<h3>Things only you can answer</h3><ul>${s.questions.map(q => `<li>${esc(q)}</li>`).join('')}</ul>` : ''}
      ${notes.map(n => `<p class="hint">${esc(n)}</p>`).join('')}`;
    out.querySelectorAll('[data-setup-diff]').forEach(slot => {
      const f = changes[Number(slot.dataset.setupDiff)];
      mountDiff(slot, { name: f.label, before: document.getElementById(f.id).value, after: f.value });
    });
    out.querySelectorAll('[data-setup-use]').forEach(button => button.onclick = () => {
      const f = changes[Number(button.dataset.setupUse)], input = document.getElementById(f.id);
      // A select may need an option for a branch suggested by a fresh inspection.
      if (input.tagName === 'SELECT' && ![...input.options].some(o => o.value === f.value)) input.add(new Option(f.value, f.value));
      hint(f);
      apply(input, f.value);
      if (adding) { button.disabled = true; button.textContent = "Added to the form"; }
    });
  };
  if (initial) show({ ...initial, name: adding ? document.getElementById('pf-name').value : undefined });
  host.querySelectorAll('[data-setup]').forEach(button => button.onclick = async () => {
    if (busy) return; busy = true;
    const agent = button.dataset.setup === 'agent', label = button.textContent;
    host.querySelectorAll('[data-setup]').forEach(b => b.disabled = true);
    button.textContent = agent ? 'Working out the setup…' : 'Looking…';
    try {
      const path = typeof folder === 'function' ? folder() : folder;
      const r = agent ? await api(project ? `/api/projects/${encodeURIComponent(project)}/setup-draft` : '/api/projects/setup-draft', { method: 'POST', body: { folder: path } }) : await api('/api/repo-check', { method: 'POST', body: { path } });
      if (!agent && !r.ok) throw new Error(r.error);
      const s = agent ? r : { ...r.suggestion, ...(adding ? { name: r.name } : {}) };
      // Free reinspection in Add also fills the form; settings always require Use this.
      if (adding && !agent) for (const f of fields(s)) if (f.id !== 'pf-release') { const input = document.getElementById(f.id); if (input) { if (input.tagName === 'SELECT' && ![...input.options].some(o => o.value === f.value)) input.add(new Option(f.value, f.value)); input.value = f.value; } }
      if (!host.isConnected) return;
      show(s, agent);
    } catch (e) { out.innerHTML = `<p class="inline-error" role="alert">${esc(e.message)}</p>`; }
    busy = false; button.textContent = label; host.querySelectorAll('[data-setup]').forEach(b => b.disabled = false);
  });
}
