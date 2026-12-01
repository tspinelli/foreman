import { realpath, readdir, readFile, stat } from 'node:fs/promises';
import { resolve, relative, isAbsolute, sep, extname, dirname, basename } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { looksSecret } from '../core/secrets.ts';

const privatePath = (path: string) => looksSecret(path) || path.split(/[\\/]/).some(p => /^(?:\.git|\.ssh|\.aws|\.env.*|\.xcode\.env.*|\.netrc|\.npmrc|\.pypirc|.*\.(?:pem|key|p8|p12|pfx|mobileprovision|keystore)|.*credentials.*|id_rsa.*|api_key.*\.json|google-services.*\.json|GoogleService-Info.*\.plist|auth\.json|hosts\.yml|\.docker|tokens?\.json)$/i.test(p)) || /(?:^|\/)docs\/agent-handoff\.md$/.test(path);
export const blocked = (path: string) => privatePath(path) || /(?:^|[\\/])node_modules(?:[\\/]|$)/i.test(path);
const dependencyFolder = (name: string) => /^(?:node_modules|Pods)$/i.test(name);
const inside = (root: string, path: string) => { const rel = relative(root, path); return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel); };

type ReferenceLink = { link: string; target: string };

/** The research CLI can inspect only these roots, with read-only access to reference links. */
export async function researchFiles(roots: string[], tool: string, input: { path?: string; query?: string; start_line?: number; end_line?: number }, withheld: string[] = [], references: ReferenceLink[] = []) {
  // Notes and attachments folders may not exist until the first file is saved.
  const codeRoot = roots[0];
  roots = (await Promise.all(roots.map(async root => {
    try { await stat(root); return root; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  }))).filter((root): root is string => root !== undefined);
  const allowed = await Promise.all(roots.map(r => realpath(r)));
  const links = await Promise.all(references.map(async ({ link, target }) => ({
    link: resolve(await realpath(dirname(link)), basename(link)), target,
  })));
  const code = allowed[roots.indexOf(codeRoot)];
  const unavailable = (path: string) => (code && inside(code, path) ? privatePath(path) : blocked(path)) || withheld.some(name => path.endsWith('/' + name) || path.includes('/' + name + '/'));
  const checked = async (name: string) => {
    const alias = isAbsolute(name) ? roots.findIndex(root => inside(resolve(root), resolve(name))) : -1;
    const path = alias >= 0 ? resolve(allowed[alias], relative(resolve(roots[alias]), resolve(name))) : resolve(allowed[0], name);
    if (unavailable(path) || !allowed.some(root => inside(root, path))) throw new Error('That path is not available to research.');
    const canonical = await realpath(path);
    // A listed folder can be a real container with links to its individual entries.
    const referenceLink = links.some(({ link, target }) => inside(link, path) && canonical === resolve(target, relative(link, path)));
    if ((canonical !== path && !referenceLink) || unavailable(canonical) || !allowed.some(root => inside(root, canonical))) throw new Error('Links and private files are not available to research.');
    return { path, canonical };
  };
  if (tool === 'read_file') {
    const { path, canonical } = await checked(input.path ?? '');
    const size = (await stat(canonical)).size;
    if (size > 5_000_000) throw new Error('Choose a file smaller than 5 MB.');
    const bytes = await readFile(canonical);
    const mimeType = ({ '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' } as Record<string, string>)[extname(path).toLowerCase()];
    if (mimeType) return { type: 'image' as const, data: bytes.toString('base64'), mimeType };
    if (bytes.includes(0)) throw new Error('Choose a text file.');
    const text = bytes.toString('utf8');
    // A large source file is read in line ranges, so a reviewer can still check it.
    const ranged = Number.isInteger(input.start_line) || Number.isInteger(input.end_line);
    if (size <= 256000 && !ranged) return text;
    const lines = text.split('\n'), first = Math.max(1, input.start_line ?? 1), last = Math.min(lines.length, input.end_line ?? first + 1499, first + 2999);
    return `[lines ${first}-${last} of ${lines.length}; pass start_line and end_line to read another range, at most 3000 lines at a time]\n` + lines.slice(first - 1, last).join('\n');
  }
  if (!['list_files', 'search_files'].includes(tool)) throw new Error('Unknown read-only tool.');
  if (tool === 'search_files' && (typeof input.query !== 'string' || !input.query)) throw new Error('Supply search text.');
  const start = input.path ? await checked(input.path) : undefined;
  const inDependency = start && code && inside(code, start.path) && relative(code, start.path).split(sep).some(dependencyFolder);
  const followReferenceLinks = start && links.some(({ link }) => inside(link, start.path));
  const output: string[] = [];
  let visited = 0;
  const file = async (path: string, canonical: string) => {
    if (tool === 'list_files') output.push(path);
    else if ((await stat(canonical)).size <= 5_000_000) {
      const bytes = await readFile(canonical);
      if (!bytes.includes(0)) bytes.toString('utf8').split('\n').forEach((line, i) => { if (output.length < 1000 && line.includes(input.query!)) output.push(`${path}:${i + 1}: ${line.slice(0, 500)}`); });
    }
  };
  const walk = async (dir: string, canonicalDir: string) => {
    for (const entry of await readdir(canonicalDir, { withFileTypes: true })) {
      if (++visited > 10000 || output.length >= 1000) return;
      const path = resolve(dir, entry.name);
      const canonical = resolve(canonicalDir, entry.name);
      if (!inDependency && dependencyFolder(entry.name) && (entry.isDirectory() || entry.isSymbolicLink())) continue;
      if (unavailable(path) || unavailable(canonical)) continue;
      if (entry.isSymbolicLink()) {
        if (!followReferenceLinks) continue;
        const linked = await checked(path).catch(() => undefined);
        if (linked) await visit(linked.path, linked.canonical);
      } else if (entry.isDirectory()) await walk(path, canonical);
      else if (entry.isFile()) await file(path, canonical);
    }
  };
  // Agents often name one file to search or list; that is as valid as a folder.
  const visit = async (path: string, canonical: string) => {
    const info = await stat(canonical);
    if (info.isFile()) await file(path, canonical);
    else if (info.isDirectory()) await walk(path, canonical);
  };
  if (start) {
    await visit(start.path, start.canonical);
  } else for (const root of allowed) {
    if (!root.split(sep).some(dependencyFolder) && !unavailable(root) && !links.some(({ target }) => root === target)) await visit(root, root);
  }
  return output.join('\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const withheld: string[] = JSON.parse(process.argv[2]);
  const references: ReferenceLink[] = JSON.parse(process.argv[3]);
  const roots = process.argv.slice(4);
  const referenceHelp = ' Linked reference folders are skipped unless you name one in path. Installed dependency folders (node_modules, Pods) are skipped unless you name a path inside one.';
  const tools = ['read_file', 'list_files', 'search_files'].map(name => ({ name, description: `Read-only project research: ${name}. Paths may be absolute or relative to the code root.${name === 'read_file' ? ' Files over 256 KB come back in line ranges: pass start_line and end_line.' : referenceHelp}`,
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, ...(name === 'read_file' ? { start_line: { type: 'integer' }, end_line: { type: 'integer' } } : {}), ...(name === 'search_files' ? { query: { type: 'string' } } : {}) }, required: name === 'read_file' ? ['path'] : name === 'search_files' ? ['query'] : [], additionalProperties: false } }));
  for await (const line of createInterface({ input: process.stdin })) {
    let request: any;
    try {
      request = JSON.parse(line);
      if (request.id === undefined) continue;
      const content = request.method === 'tools/call' ? await researchFiles(roots, request.params.name, request.params.arguments ?? {}, withheld, references) : undefined;
      const result = request.method === 'initialize' ? { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'foreman-research-files', version: '1' } } : request.method === 'ping' ? {} : request.method === 'tools/list' ? { tools } : request.method === 'tools/call' ? { content: [typeof content === 'string' ? { type: 'text', text: content } : content] } : undefined;
      if (!result) throw new Error('Unsupported read-only request.');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\n');
    } catch (error) {
      // Say why, so the agent can correct the request. System errors carry paths, so those get a plain line.
      const message = error instanceof Error && !/^E[A-Z]+:/.test(error.message) ? error.message : 'That file or folder could not be read. Check the path; use list_files to see what is there.';
      if (request?.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32602, message: message + (request.method === 'tools/call' ? ' Say in your result what you could not read and carry on.' : '') } }) + '\n');
    }
  }
}
