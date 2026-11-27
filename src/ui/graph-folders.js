export const groupedGraphSize = 600;

export function groupGraphFiles(data, expanded) {
  const folders = new Map(), folderOf = new Map(), nodes = [];
  for (const item of data.nodes) {
    if (item.kind !== 'file') { nodes.push(item); continue; }
    const path = item.label.slice(0, Math.max(0, item.label.lastIndexOf('/')));
    const id = `folder:${path}`;
    if (id === expanded) { nodes.push(item); continue; }
    if (!folders.has(id)) folders.set(id, { id, kind: 'file', label: path || 'Project root', fileCount: 0 });
    folders.get(id).fileCount++;
    folderOf.set(item.id, id);
  }
  for (const folder of folders.values()) {
    folder.detail = `${folder.fileCount} ${folder.fileCount === 1 ? 'file' : 'files'}`;
    nodes.push(folder);
  }
  const seen = new Set(), edges = [];
  for (const edge of data.edges) {
    const from = folderOf.get(edge.from) ?? edge.from, to = folderOf.get(edge.to) ?? edge.to;
    if (from === to) continue;
    const key = JSON.stringify([from, to, edge.why]);
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ ...edge, from, to });
  }
  return { nodes, edges };
}
