const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function imagePreview(url, name) {
  return `<button type="button" class="image-preview" data-image-preview title="View at original size" aria-label="View ${esc(name)} at original size"><img loading="lazy" src="${esc(url)}" alt="${esc(name)}"></button>`;
}

export function fitText(t) {
  t.style.height = 'auto';
  t.style.height = `${t.scrollHeight + t.offsetHeight - t.clientHeight}px`;
}

export function buildTime(ms) {
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** @param {Pick<import("../core/types.ts").Project, "gates">} project */
export function fullSuite(project) {
  const template = project.gates?.tests?.trim();
  if (!template?.includes('{files}')) return;
  return project.gates?.tests_full?.trim() || template.replace(/--findRelatedTests\b|\b(vitest)\s+related\b/g, '$1').replaceAll('{files}', '').trim();
}

export function boardMac(o) {
  const { tests = 0, agents = 0 } = o.mac || {};
  const older = ["available", "restart-pending"].includes(o.self_update?.state) && !o.self_update.recovery;
  const counts = `${tests} test run${tests === 1 ? "" : "s"}, ${agents} agent${agents === 1 ? "" : "s"}`;
  return [counts,
    older ? "Foreman is running older code" : ""].filter(Boolean).join(". ");
}
