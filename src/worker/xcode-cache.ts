import { lstat, mkdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { atomicWrite, component, missing, withLock } from '../core/files.ts';
import type { ForemanStore, Project } from '../core/index.ts';
import { erase, insideRoot, measuredBytes, protectedOwner, type StorageItem } from './cleanup.ts';
import { simulatorTarget } from './try-simulator.ts';

export const cacheRetryMarker = 'Xcode reported a failed build with the compilation cache on, so Foreman built it once more with the cache off.';
const preparingOrRunning = new Set<string>();
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

export async function simulatorCommand(command: string, project: Project, cwd: string) {
  if (/\{device\}|(?:^|[\s"'])--udid(?=$|[\s="';&|])|(?:^|[\s"'])-sdk(?:["']?\s+|=)["']?iphoneos[\d.]*\b|platform=iOS\b(?![ \t]+Simulator\b)/i.test(command)) return false;
  const target = project.try?.find(target => target.full === command);
  if (target) return Boolean(await simulatorTarget(target, cwd));
  if (/(?:^|[\s"'])--device(?=$|[\s="';&|])/.test(command)) return false;
  return /(?:^|[\s"'])-sdk(?:["']?\s+|=)["']?iphonesimulator[\d.]*\b|platform=iOS[ \t]+Simulator\b/i.test(command);
}

export function cacheRetryTracker(store: ForemanStore, projectId: string, onEvent: (text: string) => Promise<void>) {
  let pending = '', retriedAt: number | undefined, reported: Promise<void> | undefined;
  const report = (success: boolean) => reported ??= (async () => {
    let text = cacheRetryMarker;
    if (success) {
      try {
        const folder = await store.path('cache', 'xcode-cas', projectId);
        await withLock(folder, async () => {
          const cas = await store.path('cache', 'xcode-cas', projectId, 'cas');
          if (!await insideRoot(store.cacheRoot, cas) || await protectedOwner(store, cas)) {
            throw new Error('The compilation cache is outside a managed folder or overlaps a project checkout.');
          }
          await rm(cas, { recursive: true, force: true });
        });
        text += " That build worked, so Foreman cleared this project's compilation cache.";
      } catch (error) {
        store.changes.emit('warning', String(error));
      }
    }
    await onEvent(text);
  })().catch(error => { store.changes.emit('warning', String(error)); });
  return {
    get retriedAt() { return retriedAt; },
    feed(chunk: string) {
      if (reported) return reported;
      const lines = (pending + chunk).split(/[\r\n]/);
      pending = lines.pop()!.slice(-4096);
      for (const raw of lines) {
        const line = stripVTControlCharacters(raw).trim();
        if (line === cacheRetryMarker) retriedAt ??= Date.now();
        else if (retriedAt !== undefined && /^(?:\*\* BUILD SUCCEEDED \*\*(?: \[[^\]]+\])?|(?:› )?Build Succeeded(?: \([^)]+\))?)$/.test(line)) return report(true);
      }
    },
    finish(exit: number) { return retriedAt === undefined ? undefined : report(exit === 0); },
  };
}

async function inUse(folder: string) {
  if (preparingOrRunning.has(folder)) return true;
  try {
    const marker = join(folder, 'in-use');
    if (!(await lstat(marker)).isFile()) return true;
    const pid = Number(await readFile(marker, 'utf8'));
    if (Number.isSafeInteger(pid) && pid > 0) { process.kill(pid, 0); return true; }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return true;
    if (!missing(error) && (error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
  return false;
}

type CacheRun = { command: string; env: NodeJS.ProcessEnv; reason?: string; release?: () => void };
export async function xcodeCacheRun(store: ForemanStore, project: Project, command: string, env: NodeJS.ProcessEnv, simulator: boolean, cwd: string): Promise<CacheRun> {
  if (!simulator || project.xcode_cache === false) return { command, env };
  if (/XCODE_XCCONFIG_FILE|-xcconfig/.test(command)) return { command, env, reason: 'Skipped the Xcode compilation cache because this command supplies its own Xcode configuration.' };
  const folder = await store.path('cache', 'xcode-cas', project.id);
  return withLock(folder, async () => {
    const path = (name: string) => store.path('cache', 'xcode-cas', project.id, name);
    const [config, cas, pid, log] = await Promise.all(['foreman.xcconfig', 'cas', 'in-use', 'last-attempt.log'].map(path));
    const original = env.XCODE_XCCONFIG_FILE;
    const include = original && resolve(cwd, original);
    if (await protectedOwner(store, folder)) return { command, env, reason: 'Skipped the Xcode compilation cache because its folder overlaps a project checkout.' };
    if (include === config || /["\r\n]/.test((include ?? '') + cas)) return { command, env, reason: 'Skipped the Xcode compilation cache because the configuration path cannot be included safely.' };
    if (await inUse(folder)) return { command, env, reason: 'Skipped the Xcode compilation cache because another build is using it.' };
    await mkdir(cas, { recursive: true });
    await atomicWrite(config, (include ? `#include "${include}"\n` : '') +
      `COMPILATION_CACHE_ENABLE_CACHING[sdk=iphonesimulator*] = YES\nCOMPILATION_CACHE_CAS_PATH[sdk=iphonesimulator*] = ${cas}\n`);
    // Use a separate shell for each attempt so exec, exit and directory changes stay local.
    const attempt = '/bin/sh -c ' + quote(command);
    const wrapped = [
      'set -o pipefail',
      `echo "$$" > ${quote(pid)} || exit 1`,
      `trap ${quote('rm -f ' + quote(pid))} EXIT`,
      `${attempt} 2>&1 | tee ${quote(log)}`, 'status=$?',
      '[ "$status" -ne 0 ] || exit 0',
      `grep -Eq '[^[:space:]]:[0-9]+(:[0-9]+)?: (fatal )?error:' ${quote(log)} && exit "$status"`,
      `grep -Eq '(^|[[:space:]])error: (CAS cannot be initialized from the specified |CAS missing expected root-id |caching backend error:|CAS error encountered during )' ${quote(log)} || exit "$status"`,
      `echo ${quote(cacheRetryMarker)}`,
      original === undefined ? 'unset XCODE_XCCONFIG_FILE' : 'export XCODE_XCCONFIG_FILE=' + quote(original),
      attempt + ' 2>&1',
    ].join('\n');
    preparingOrRunning.add(folder);
    return { command: wrapped, env: { ...env, XCODE_XCCONFIG_FILE: config }, release: () => { preparingOrRunning.delete(folder); } };
  });
}

export async function xcodeCacheItem(store: ForemanStore, id: string, measure = measuredBytes): Promise<StorageItem | undefined> {
  const folder = await store.path('cache', 'xcode-cas', component(id));
  const entry = await lstat(folder).catch(error => { if (!missing(error)) throw error; });
  if (!entry?.isDirectory()) return;
  const row = { item: 'xcode-cache', name: 'Xcode compilation cache', paths: [folder] };
  if (await inUse(folder)) return { ...row, why: 'A build is using it' };
  if (await protectedOwner(store, folder)) return { ...row, why: 'Overlaps a project checkout' };
  const manual = await measure(folder).catch(() => 0) < 10e9;
  return { ...row, manual, why: manual ? 'Kept for faster simulator builds' : 'Reached the 10 GB limit',
    clean: () => withLock(folder, async () => {
      const entry = await erase(store.cacheRoot, folder, async () => !await inUse(folder) && !await protectedOwner(store, folder));
      return entry ? [entry] : [];
    }) };
}
