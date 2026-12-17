import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

export const nodeRuntimeChanges = new EventEmitter();
export const nodeRestartMessage = 'Foreman is still running on the removed version. Restart Foreman to finish.';
export class NodeRuntimeRemoved extends Error {
  constructor() { super('Node was upgraded while Foreman was running. ' + nodeRestartMessage); }
}

const launchDirectory = process.cwd();
function launchCandidates() {
  if (process.argv0.includes('/')) return [resolve(launchDirectory, process.argv0)];
  return (process.env.PATH ?? '').split(delimiter).filter(isAbsolute).map(dir => join(dir, process.argv0));
}

export const launchNode = process.argv0.includes('/') ? resolve(launchDirectory, process.argv0) : launchCandidates().find(path => existsSync(path));

function readVersion(path: string) {
  try { return execFileSync(path, ['--version'], { encoding: 'utf8', timeout: 2000, env: {} }).trim(); }
  catch { return ''; }
}

export function replacementNode(candidates = launchCandidates(), exists = existsSync, version = readVersion) {
  for (const path of candidates) {
    if (!exists(path)) continue;
    const match = /^v(\d+)\.\d+\.\d+$/.exec(version(path));
    if (match && Number(match[1]) >= 26) return { path, version: match[0].slice(1) };
  }
}

export function nodeExecutable(current = process.execPath, fallback = replacementNode) {
  if (existsSync(current)) return current;
  nodeRuntimeChanges.emit('removed');
  const replacement = fallback();
  if (replacement) return replacement.path;
  throw new NodeRuntimeRemoved();
}

export function removedNodeHelper(path: string, error?: unknown) {
  if (error && (error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
  if (existsSync(process.execPath) || existsSync(path)) return false;
  nodeRuntimeChanges.emit('removed');
  return true;
}
