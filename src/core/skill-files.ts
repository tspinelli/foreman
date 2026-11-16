import { createHash } from 'node:crypto';
import { ForemanError } from './types.ts';

export interface SkillFile { path: string; bytes: number; mode: number; sha256?: string; base64?: string; text?: string; can_run?: boolean; skipped?: string; before_sha256?: string | null; before_mode?: number }
export const fileHash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export function fileText(bytes: Buffer): string | undefined {
  if (bytes.includes(0)) return undefined;
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return undefined; }
}
export function skillFiles(files: SkillFile[]): SkillFile[] {
  if (!Array.isArray(files) || !files.length || files.length > 40) throw new ForemanError('A skill can contain at most 40 files.');
  let total = 0; const seen = new Set<string>();
  return files.map(file => {
    if (typeof file.path !== 'string' || file.path.length > 4096 || file.path.split('/').some(p => !p || p === '.' || p === '..' || ['.git', 'node_modules'].includes(p)) || /[\\\x00-\x1f\x7f]/.test(file.path) || seen.has(file.path)) throw new ForemanError('Invalid companion file path.');
    seen.add(file.path);
    if (typeof file.base64 !== 'string' || file.base64.length > 700000) throw new ForemanError('Missing or oversized companion file.');
    const bytes = Buffer.from(file.base64, 'base64'); total += bytes.length;
    if (bytes.length > 512 * 1024 || total > 2 * 1024 * 1024 || bytes.length !== file.bytes || fileHash(bytes) !== file.sha256 || ![0o644, 0o755].includes(file.mode)) throw new ForemanError('Invalid or oversized companion file.');
    const text = fileText(bytes);
    return { path: file.path, bytes: bytes.length, mode: file.mode, sha256: file.sha256, base64: bytes.toString('base64'), ...(text === undefined ? {} : { text }), can_run: file.mode === 0o755 || /\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|rb|pl|ps1)$/i.test(file.path) || Boolean(text?.startsWith('#!')) };
  });
}
