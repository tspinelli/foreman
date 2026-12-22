import { readFile, rm } from 'node:fs/promises';
import { atomicWrite, safePath } from '../core/files.ts';
import { processIdentity } from '../worker/runner.ts';

type Owner = { pid: number; identity: string; port: number };
const marker = (data: string) => safePath(data, 'logs', 'server.json');

async function readOwner(data: string): Promise<Owner | undefined> {
  try {
    const owner = JSON.parse(await readFile(await marker(data), 'utf8'));
    if (Number.isSafeInteger(owner?.pid) && owner.pid > 0 && typeof owner.identity === 'string' && owner.identity &&
        Number.isInteger(owner.port) && owner.port > 0 && owner.port <= 65535) return owner;
  } catch { /* Start when the record cannot be read. */ }
}

export async function otherDataOwner(data: string, port: number) {
  const owner = await readOwner(data);
  if (owner && owner.pid !== process.pid && owner.port !== port &&
      await processIdentity(owner.pid) === owner.identity) return owner;
}

export async function recordDataOwner(data: string, port: number) {
  const identity = await processIdentity(process.pid);
  if (!identity) return;
  try { await atomicWrite(await marker(data), JSON.stringify({ pid: process.pid, identity, port })); }
  catch { return; }
  return async () => {
    const owner = await readOwner(data);
    if (owner?.pid === process.pid && owner.identity === identity && owner.port === port) {
      await marker(data).then(path => rm(path, { force: true })).catch(() => {});
    }
  };
}
