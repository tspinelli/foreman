import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname } from 'node:path';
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

export function requireJson(req: IncomingMessage): void {
  const type = req.headers['content-type']?.split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') throw new ForemanError('Send the request as JSON.', 415);
}

export async function body(req: IncomingMessage): Promise<Record<string, any>> {
  const limit = 16 * 1024 * 1024;
  if (Number(req.headers['content-length']) > limit) { req.resume(); throw new ForemanError('The request must be 16 MB or smaller.', 413); }
  let size = 0; const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new ForemanError('The request must be 16 MB or smaller.', 413);
    chunks.push(chunk);
  }
  if (size || req.headers['content-type']) requireJson(req);
  if (!size) return {};
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new ForemanError('Send valid JSON in the request body.'); }
  if (!object(value)) throw new ForemanError('Send a JSON object in the request body.');
  return value;
}

export function matchesOrigin({ headers }: IncomingMessage): boolean {
  const origin = headers.origin?.toLowerCase(), host = headers.host?.toLowerCase();
  return origin === undefined || origin === 'http://' + host || origin === 'https://' + host;
}

export function guardHost(req: IncomingMessage): void {
  if (!/^(?:127\.0\.0\.1|localhost)(?::[0-9]{1,5})?$/i.test(req.headers.host || '')) throw new ForemanError('Open Foreman through localhost or 127.0.0.1.', 403, 'FORBIDDEN');
  if (!matchesOrigin(req)) throw new ForemanError('This request must come from a local Foreman page.', 403, 'FORBIDDEN');
}

const compress = promisify(gzip);

export async function staticFile(res: ServerResponse, files: ReadonlyMap<string, Buffer>, pathname: string, { head, version, immutable, acceptEncoding }: {
  head: boolean; version: string; immutable: boolean; acceptEncoding?: string;
}): Promise<void> {
  if (pathname.includes('\\') || pathname.includes('\0') || pathname.split('/').some(part => part.startsWith('.'))) throw new ForemanError('That file could not be found.', 404);
  const name = pathname.slice(1);
  const actual = files.has(name) || immutable || extname(name) ? name : 'index.html';
  let bytes = files.get(actual);
  if (!bytes) throw new ForemanError('That file could not be found.', 404);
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
}
