import type { Agent, Allowance, ForemanStore, Settings } from '../core/index.ts';
import { ceilings, probeCodex } from './allowance.ts';

const hour = 3600000, refreshEvery = 30000;

export function allowanceLine(settings: Settings, reading: Allowance | undefined, agent: Agent, now: number) {
  const ceiling = ceilings(settings)[agent];
  if (ceiling === null || reading?.percent === undefined || reading.percent < ceiling) return;
  const until = reading.resets_at ?? reading.checked + hour;
  if (until <= now) return;
  const name = agent === 'codex' ? 'Codex' : 'Claude';
  const when = reading.resets_at ? 'it resets at' : 'Foreman checks again at';
  return { until, why: `${name} has used ${reading.percent}% of its allowance (your limit is ${ceiling}%). New ${name} steps wait until ${when} ${new Date(until).toLocaleString()}.` };
}

export async function allowanceHold(store: ForemanStore, agent: Agent) {
  let current: { line: ReturnType<typeof allowanceLine>; nextCheck: number };
  let refreshing = false;
  async function refresh() {
    const [settings, readings] = await Promise.all([store.readSettings(), store.readAllowance()]);
    const reading = readings[agent], now = Date.now();
    const line = allowanceLine(settings, reading, agent, now);
    const codex = agent === 'codex' && ceilings(settings).codex !== null;
    // Hold an expired reading without a reset time while the hourly Codex probe refreshes it.
    const beforeProbe = codex && reading && !reading.resets_at ? allowanceLine(settings, reading, agent, reading.checked) : undefined;
    const snapshot = current = { line: line ?? beforeProbe, nextCheck: Math.min(line?.until ?? Infinity, now + refreshEvery) };
    if (codex) void probeCodex(store, settings, '').catch(() => reading).then(fresh => {
      snapshot.line = allowanceLine(settings, fresh, agent, Date.now());
      snapshot.nextCheck = Math.min(snapshot.nextCheck, snapshot.line?.until ?? Infinity);
    });
  }
  await refresh();
  return () => {
    if (!refreshing && Date.now() >= current.nextCheck) {
      refreshing = true;
      current.nextCheck = Date.now() + refreshEvery;
      void refresh().catch(() => store.changes.emit('warning', 'Foreman could not refresh the allowance wait.')).finally(() => { refreshing = false; });
    }
    return current.line?.why;
  };
}
