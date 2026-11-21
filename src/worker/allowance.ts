import { mkdtemp, readFile, readdir, realpath, rm, unlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Allowance, ForemanStore, Settings } from '../core/index.ts';
import { runProcess, subscriptionEnvironment } from './runner.ts';

function windowReading(percent: unknown, reset: unknown, minutes?: number) {
  if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) return;
  return { percent, ...(typeof reset === 'number' && reset > 0 ? { resets_at: reset * 1000 } : {}), ...(minutes ? { window_minutes: minutes } : {}) };
}

export function codexReading(limits: any) {
  return [limits?.primary, limits?.secondary].map(w => windowReading(w?.used_percent, w?.resets_at, w?.window_minutes))
    .filter(w => w !== undefined).sort((a, b) => b.percent - a.percent)[0];
}

export function claudeReading(info: any) {
  const reading = (w: any) => windowReading(typeof w?.utilization === 'number' ? Number((w.utilization * 100).toPrecision(15)) : undefined, w?.resetsAt ?? w?.resets_at);
  return Object.values(info?.unifiedWindows ?? {}).map(reading).filter(w => w !== undefined)
    .sort((a, b) => b.percent - a.percent)[0] ?? reading(info);
}

export function ceilings(settings: Settings) {
  return { codex: settings.ceilings?.codex === undefined ? 90 : settings.ceilings.codex, claude: settings.ceilings?.claude ?? null };
}

export function currentReading(reading?: Allowance) {
  return reading && (!reading.resets_at || reading.resets_at > Date.now()) ? reading : undefined;
}

async function probe(store: ForemanStore, settings: Settings, model: string) {
  const cli = settings.worker?.executables?.codex;
  const command = cli?.command ?? 'codex';
  const reading: Allowance = { source: 'probe', checked: Date.now() };
  let failure = 'Foreman could not start the Codex allowance check.';
  let cwd: string | undefined;
  try {
    cwd = await mkdtemp(join(tmpdir(), 'foreman-allowance-'));
    const options = { cwd, env: subscriptionEnvironment(), signal: AbortSignal.timeout(60000) };
    const which = await runProcess('/usr/bin/which', [command], options);
    reading.executable = await realpath(which.output.trim());
    failure = 'The Codex check did not report a session.';
    let stdout = '';
    const result = await runProcess(command, [...cli?.args ?? [], '-a', 'never', 'exec', '--json', '--skip-git-repo-check', '--ignore-user-config', '--disable', 'plugins', '--disable', 'shell_tool', '--disable', 'unified_exec', '-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"', '-c', 'forced_login_method="chatgpt"', '-c', 'model_reasoning_effort="low"', ...(model ? ['--model', model] : []), '-'], { ...options, input: 'Reply with the word ok.', stdout: chunk => { stdout += chunk; } });
    const events = stdout.split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
    const id = events.find(e => e?.type === 'thread.started')?.thread_id;
    if (typeof id !== 'string' || !/^[a-f\d-]{36}$/i.test(id)) throw Error();
    failure = 'The Codex session did not provide an allowance reading.';
    const sessions = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions');
    const dates = new Set([reading.checked, Date.now(), Date.now() - 86400000].flatMap(time => {
      const d = new Date(time);
      return [d.toISOString().slice(0, 10).replaceAll('-', '/'), [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, '0')).join('/')];
    }));
    for (const date of dates) {
      const dir = join(sessions, date);
      const file = (await readdir(dir, { withFileTypes: true }).catch(() => [])).find(f => f.isFile() && f.name.startsWith('rollout-') && f.name.endsWith('-' + id + '.jsonl'));
      if (!file) continue;
      const path = join(dir, file.name);
      try {
        for (const line of (await readFile(path, 'utf8')).split('\n').reverse()) {
          if (!line.trim()) continue;
          const e = JSON.parse(line);
          if (e.type !== 'event_msg' || e.payload?.type !== 'token_count') continue;
          const value = codexReading(e.payload.rate_limits);
          if (value && result.exit === 0) { Object.assign(reading, value); break; }
        }
      } finally {
        try { await unlink(path); } catch { failure = 'Foreman could not remove its Codex probe session.'; throw Error(failure); }
      }
      break;
    }
    if (reading.percent === undefined) throw Error();
  } catch {
    delete reading.percent;
    reading.error = failure + ' Foreman will try again in an hour.';
  } finally {
    if (cwd) await rm(cwd, { recursive: true, force: true }).catch(() => { reading.error = 'Foreman could not remove its temporary probe folder.'; });
  }
  await store.noteAllowance('codex', reading);
  return reading;
}

const probes = new Map<string, Promise<Allowance>>();
export async function probeCodex(store: ForemanStore, settings: Settings, model: string) {
  const saved = currentReading((await store.readAllowance()).codex);
  if (saved && Date.now() - saved.checked < 3600000) return saved;
  const running = probes.get(store.root);
  if (running) return running;
  const next = probe(store, settings, model).finally(() => probes.delete(store.root));
  probes.set(store.root, next);
  return next;
}
