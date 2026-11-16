// Read-only usage interpretation. Every bar also states its value in words.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const number = (n) => Number(n || 0).toLocaleString();
const share = (n) => `${Math.round((n || 0) * 100)}%`;
const stepName = (s) => ({ code: 'Coding', plan: 'Planning', check: 'Checks', review: 'Review', security: 'Security review', research: 'Research', chat: 'Chat' })[s] || s;
function bars(rows, steps = false) {
  return `<ul class="ins-bars">${rows.map(r => `<li><div><span>${esc(steps ? stepName(r.label) : r.label)}</span><span>${share(r.share)}, ${number(r.new_tokens)} tokens</span></div><div class="ins-track" aria-hidden="true"><span style="width:${Math.max(0, Math.min(100, r.share * 100))}%"></span></div></li>`).join('')}</ul>`;
}
export function insightsHtml(data) {
  if (!data) return '';
  const r = data.rework;
  return `<section class="stack insights" aria-label="Where the tokens went"><div class="card form"><h2>Where the tokens went</h2><p>${number(data.totals.new_tokens)} new tokens over ${number(data.totals.runs)} runs. ${share(data.totals.cached_share)} of input was cached.</p></div>
    ${data.totals.runs ? `<div class="ins-breakdowns">${[['By step', data.by_step, true], ['By model', data.by_model], ['By project', data.by_project]].map(([title, rows, steps]) => `<div class="card"><h3>${title}</h3>${bars(rows, steps)}</div>`).join('')}</div><div class="card"><h3>First pass and rework</h3>${bars([{ label: 'First pass', share: r.first_pass_share, new_tokens: r.first_pass_tokens }, { label: 'Fixes and owner changes', share: r.share, new_tokens: r.new_tokens }])}<p class="hint">Fixes follow recorded check failures. Owner changes count until the task is ready again. Retries alone do not count as rework.</p></div>` : '<p class="empty">Start a task to see its token breakdowns here.</p>'}
    <h2>Suggestions</h2>${data.suggestions.length ? `<div class="ins-suggestions">${data.suggestions.map(s => `<article class="card prose"><h3>${esc(s.title)}</h3><p>${esc(s.why)}</p>${s.saving_estimate ? `<p class="hint">${esc(s.saving_estimate)}</p>` : ''}${s.action?.href ? `<a href="${esc(s.action.href)}">Review settings</a>` : ''}</article>`).join('')}</div>` : '<p class="empty">Suggestions appear here once agent runs provide enough evidence.</p>'}</section>`;
}
