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
