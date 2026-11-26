const areaNames = [
  'accounts', 'alerts', 'archive', 'assets', 'billing', 'calendar', 'catalog', 'charts',
  'clients', 'config', 'content', 'controls', 'devices', 'dispatch', 'editor', 'events',
  'exports', 'feeds', 'forms', 'history', 'imports', 'inbox', 'jobs', 'library',
  'maps', 'media', 'messages', 'metrics', 'orders', 'people', 'profiles', 'reports',
  'search', 'settings', 'sharing', 'storage', 'support', 'sync', 'teams', 'themes',
];
const states = ['running', 'done', 'ready', 'stuck', 'queued', 'checking'] as const;

export function livingMapData(fileCount = 1500, now = Date.now()) {
  const names = areaNames.slice(0, fileCount);
  const weights = names.map((_, index) => 2 + (index * 11) % 7);
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let allocated = 0, cumulative = 0;
  const files = names.flatMap((name, index) => {
    cumulative += weights[index];
    const end = Math.floor(cumulative * (fileCount - names.length) / total);
    const count = 1 + end - allocated;
    allocated = end;
    return Array.from({ length: count }, (_, i) => {
      const label = `${name}/module-${i + 1}.ts`;
      return { id: `file:${label}`, label };
    });
  });
  let linked = 0;
  const tasks = Array.from({ length: 300 }, (_, index) => {
    const from = Math.floor(linked * files.length / 250);
    if ((index * 7) % 300 >= 50) linked++;
    const to = Math.floor(linked * files.length / 250);
    return {
      id: `task:demo-${index + 1}`,
      title: `Update field guide module ${index + 1}`,
      files: files.slice(from, to).map(file => file.id),
      state: states[index % states.length],
      when: new Date(now - ((Math.floor(index / 6) + index % 6) % 12) * 86400000 - Math.floor(index / 12) * 60000).toISOString(),
    };
  });
  return { files, tasks };
}
