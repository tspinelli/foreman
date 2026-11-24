import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, relative, resolve, sep } from 'node:path';
import { readFile, realpath, stat } from 'node:fs/promises';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { ForemanError } from '../core/index.ts';
import { object } from '../core/validation.ts';

export const contentType = (name: string): string => ({
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.pdf': 'application/pdf', '.woff': 'font/woff', '.woff2': 'font/woff2', '.map': 'application/json; charset=utf-8',
  '.avif': 'image/avif', '.mp4': 'video/mp4', '.webm': 'video/webm', '.wasm': 'application/wasm',
}[extname(name).toLowerCase()] || 'application/octet-stream');

export function send(res: ServerResponse, value: unknown, status = 200, measure?: (bytes: number) => void): void {
  const json = JSON.stringify(value);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(json);
  if (measure) measure(json === undefined ? 0 : Buffer.byteLength(json));
}

export async function body(req: IncomingMessage): Promise<Record<string, any>> {
  const type = req.headers['content-type']?.split(';')[0].trim().toLowerCase();
  if (type && type !== 'application/json') throw new ForemanError('Send the request as JSON.', 415);
  const limit = 16 * 1024 * 1024;
  if (Number(req.headers['content-length']) > limit) { req.resume(); throw new ForemanError('The request must be 16 MB or smaller.', 413); }
  let size = 0; const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new ForemanError('The request must be 16 MB or smaller.', 413);
    chunks.push(chunk);
  }
  if (!size) return {};
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new ForemanError('Send valid JSON in the request body.'); }
  if (!object(value)) throw new ForemanError('Send a JSON object in the request body.');
  return value;
}

export function guardHost(req: IncomingMessage): void {
  if (!/^(?:127\.0\.0\.1|localhost)(?::[0-9]{1,5})?$/i.test(req.headers.host || '')) throw new ForemanError('Open Foreman through localhost or 127.0.0.1.', 403, 'FORBIDDEN');
  // JSON writes never need cross-site browser access. Host remains the primary rebinding guard.
  if (req.headers.origin) {
    try { const origin = new URL(req.headers.origin); if (!['http:', 'https:'].includes(origin.protocol) || !['localhost', '127.0.0.1'].includes(origin.hostname)) throw new Error(); }
    catch { throw new ForemanError('This request must come from a local Foreman page.', 403, 'FORBIDDEN'); }
  }
}

const compress = promisify(gzip);

export async function staticFile(res: ServerResponse, root: string, pathname: string, { head, version, immutable, acceptEncoding }: {
  head: boolean; version: string; immutable: boolean; acceptEncoding?: string;
}): Promise<void> {
  const candidate = resolve(root, '.' + pathname);
  const rel = relative(root, candidate);
  if (rel === '..' || rel.startsWith('..' + sep) || pathname.includes('\\') || pathname.includes('\0') || pathname.split('/').some(part => part.startsWith('.'))) throw new ForemanError('That file could not be found.', 404);
  let file = candidate;
  try { if (!(await stat(file)).isFile()) file = join(root, 'index.html'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && (error as NodeJS.ErrnoException).code !== 'ENOTDIR') throw error;
    if (extname(pathname)) throw new ForemanError('That file could not be found.', 404);
    file = join(root, 'index.html');
  }
  try {
    const actual = await realpath(file); const realRoot = await realpath(root); const inside = relative(realRoot, actual);
    if (inside === '..' || inside.startsWith('..' + sep)) throw new ForemanError('That file could not be found.', 404);
    let bytes = await readFile(actual);
    const extension = extname(actual);
    if (extension === '.html') {
      bytes = Buffer.from(bytes.toString('utf8').replaceAll('/assets/UI_VERSION/', `/assets/${version}/`));
    }
    const compressible = ['.html', '.js', '.css'].includes(extension);
    const encodings = (acceptEncoding ?? '').toLowerCase().split(',').map(value => value.trim().split(/\s*;\s*/));
    const encoding = encodings.find(([name]) => name === 'gzip') ?? encodings.find(([name]) => name === '*');
    const zipped = compressible && encoding && (!encoding[1] || Number(encoding[1].replace(/^q=/, '')) > 0);
    if (zipped) bytes = await compress(bytes);
    res.writeHead(200, {
      'Content-Type': contentType(actual),
      'Cache-Control': immutable && (extension === '.js' || extension === '.css') ? 'public, max-age=31536000, immutable' : 'no-cache',
      'Content-Length': bytes.length,
      ...(compressible ? { Vary: 'Accept-Encoding' } : {}),
      ...(zipped ? { 'Content-Encoding': 'gzip' } : {}),
    });
    res.end(head ? undefined : bytes);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ForemanError('The UI files are not available yet.', 404);
    throw error;
  }
}
