// Suggestions stay in the form until the owner saves. Release commands always need an explicit choice.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const lines = (items) => (items || []).map(item => typeof item === 'string' ? item : item.path || item.command).join('\n');
export function buildStorageHtml(project, builds) {
  if (!builds) return '';
  const size = n => n >= 1073741824 ? (n / 1073741824).toFixed(1) + ' GB' : Math.round((n || 0) / 1048576) + ' MB';
  return `<div data-build-storage><h3>Build folders</h3><ul class="rows">${builds.copies.map(copy => `<li><span class="t">${esc(copy.name)}</span><span class="sub">Copy: ${size(copy.bytes)} · Xcode build folders: ${size(copy.build_bytes)}</span></li>`).join('')}<li>Prepared cache: ${size(builds.prepared)}</li><li>Your own checkout: ${size(builds.owner)}, not managed by Foreman</li></ul><button type="button" class="quiet" data-cleanup="${esc(project)}">Clean up now</button><p class="hint" aria-live="polite">Freed ${((builds.last?.freed || 0) / 1073741824).toFixed(2)} GB in the last sweep</p>${builds.last?.errors?.length ? `<p class="hint">Some folders were kept: ${builds.last.errors.map(esc).join('; ')}</p>` : ''}</div>`;
}
export function retentionField(project) {
  return `<div><label for="pf-keep-finished">Keep finished copies for N days</label><input id="pf-keep-finished" type="number" min="0" max="30" step="1" value="${esc(project.keep_finished_days ?? 1)}"><p class="hint">Ready and Stuck copies stay available to Try. Accepted and cancelled copies are cleaned up immediately.</p></div>`;
}
export function setupProject(check) {
  const s = check.suggestion;
  return { name: check.name, base: s.base || check.current, setup: s.setup || '', checks: (s.checks || []).map(c => typeof c === 'string' ? c : c.command), gates: { ...s.gates, sensitive: s.sensitive || [] }, prepare: s.prepare || {}, share: (s.share || []).map(p => typeof p === 'string' ? p : p.path), try: (s.try || []).map(({ name, full, fast, native }) => ({ name, full, ...(fast ? { fast } : {}), ...(native ? { native } : {}) })), agent: 'codex', rules: '' };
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
export function mountSetup(host, { api, folder, project, initial, adding = false }) {
  host.innerHTML = `<h2>${adding ? 'What Foreman found' : "Check this project's setup"}</h2><p class="hint">Looking again is free. Asking an agent uses one read-only agent run. Nothing is saved until you save the project.</p><div class="actions"><button type="button" data-setup="look">Look again</button><button type="button" data-setup="agent">${adding ? 'Ask an agent to work out the setup' : 'Ask an agent'}</button></div><div data-preparation-info></div><div data-setup-result aria-live="polite"></div>`;
  if (project) api(`/api/projects/${encodeURIComponent(project)}/preparation`).then(info => {
    const out = host.querySelector('[data-preparation-info]'); if (!out || !host.isConnected) return;
    const size = n => n >= 1073741824 ? (n / 1073741824).toFixed(1) + ' GB' : Math.round(n / 1048576) + ' MB';
    out.innerHTML = `<ul class="rows"><li>Package folders: ${esc(info.packages.join(', ') || 'None detected')}</li><li>CocoaPods folders: ${esc(info.pods.join(', ') || 'None detected')}</li><li>Generated output: ${esc(info.generated.join(', ') || 'None detected')}</li><li>Native inputs: <code>${esc(info.native.join(', '))}</code></li>${(info.try || []).map(target => `<li>${esc(target.name)} fast command: <code>${esc(target.fast || 'None configured')}</code></li><li>${esc(target.name)} full command: <code>${esc(target.full)}</code></li>`).join('')}<li>Build folder: <code>${esc(info.build_dir)}</code></li><li>Prepared files: ${size(info.bytes)}. Build folder: ${size(info.build_bytes)}. Build copy: ${size(info.copy_bytes || 0)}.${info.last_full_build_ms != null ? ` Last full build took ${Math.max(1, Math.round(info.last_full_build_ms / 60000))} min.` : ''}</li></ul><p class="hint">Foreman prepares these before agents run. Each lockfile key is reused across copies; unused keys are removed after 14 days. Edit folders and commands under Advanced below. Dependency sections of package.json count as native inputs; changes to scripts or descriptions alone do not.</p><button type="button" data-clear-prepared="${esc(project)}">Clear prepared files</button><button type="button" data-clear-build="${esc(project)}">Clear this project’s build folder</button>`;
    for (const hint of info.speed_hints || []) {
      const card = document.createElement('div'); card.className = 'card';
      card.innerHTML = `<p class="hint">${esc(hint.text)}</p><button type="button">Create a task to change this</button>`;
      const button = card.querySelector('button');
      button.onclick = async () => {
        button.disabled = true;
        try {
          const result = await api(`/api/projects/${encodeURIComponent(project)}/tasks`, { method: 'POST', body: { title: hint.title, request: hint.request, backlog: true } });
          location.href = `/t/${encodeURIComponent(result.task.id)}`;
        } catch (error) { button.disabled = false; button.textContent = error.message; }
      };
      out.append(card);
    }
    api(`/api/projects/${encodeURIComponent(project)}/release/storage`).then(storage => { if (out.isConnected) out.insertAdjacentHTML('beforeend', buildStorageHtml(project, storage.builds)); }).catch(() => {});
  }).catch(() => {});
  const out = host.querySelector('[data-setup-result]');
  let busy = false;
  const show = (s, agent = false) => {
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
      ${changes.length ? `<p class="hint">Review each difference. Use this puts it in the form; Save keeps it.</p>${changes.map((f, i) => `<div class="form inset-top"><h3>${esc(f.label)}</h3><div class="two"><div><p class="hint">Current</p><pre class="setup-value">${esc(document.getElementById(f.id).value || 'Empty')}</pre></div><div><p class="hint">Suggestion</p><pre class="setup-value">${esc(f.value || 'Empty')}</pre></div></div><p class="hint">${esc(f.why)}</p><div class="actions compact"><button type="button" data-setup-use="${i}">Use this</button></div></div>`).join('')}` : !adding ? '<p>No differences found.</p>' : ''}
      ${(s.questions || []).length ? `<h3>Things only you can answer</h3><ul>${s.questions.map(q => `<li>${esc(q)}</li>`).join('')}</ul>` : ''}
      ${notes.map(n => `<p class="hint">${esc(n)}</p>`).join('')}`;
    out.querySelectorAll('[data-setup-use]').forEach(button => button.onclick = () => {
      const f = changes[Number(button.dataset.setupUse)], input = document.getElementById(f.id);
      // A select may need an option for a branch suggested by a fresh inspection.
      if (input.tagName === 'SELECT' && ![...input.options].some(o => o.value === f.value)) input.add(new Option(f.value, f.value));
      input.value = f.value; hint(f); button.disabled = true; button.textContent = 'In the form. Save to keep it.';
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
