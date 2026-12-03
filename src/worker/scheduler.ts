type Resources = { cores: number; memory: number };
export type SchedulerBudget = Resources & { hold?: string; criticalHold?: string };

export type SchedulerJob = Resources & {
  id: string;
  exclusive?: string;
  rank: 0 | 1 | 2 | 3 | 4 | 5;
  queuedAt: number;
  front?: boolean;
  allowOversize?: boolean;
  stalled?: boolean;
  pressure?: 'critical-only' | 'ignore';
  ownerTry?: boolean;
};

export type SchedulerDecision =
  | { id: string; start: true }
  | { id: string; start: false; reason: string };

const rankNames = ['Try it or release job', 'landing job', 'check', 'coding job', 'planning job', 'background job'];

// Memory is in GB. Timestamps and the starvation threshold are in milliseconds.
export function scheduleJobs(
  budget: SchedulerBudget,
  running: readonly SchedulerJob[],
  waiting: readonly SchedulerJob[],
  now: number,
  starvationMs = 3 * 60 * 1000,
  live = false,
): SchedulerDecision[] {
  let { cores, memory } = budget;
  const held = new Map<string, string>();
  for (const job of running) {
    cores -= job.cores;
    memory -= job.memory;
    if (job.exclusive !== undefined) held.set(job.exclusive, job.id);
  }

  const ordered = [...waiting].sort((a, b) =>
    Number(b.front === true) - Number(a.front === true) ||
    a.rank - b.rank || a.queuedAt - b.queuedAt);
  const reservations: SchedulerJob[] = [];

  return ordered.map(job => {
    const hold = job.pressure === 'ignore' ? undefined : job.pressure === 'critical-only' ? budget.criticalHold : budget.hold;
    if (hold) return { id: job.id, start: false, reason: hold };
    const holder = job.exclusive === undefined ? undefined : held.get(job.exclusive);
    const ownerTry = live && job.ownerTry === true;
    const oversized = job.allowOversize && budget.cores > 0 && budget.memory > 0
      && (job.cores > budget.cores || job.memory > budget.memory);
    const canExceedBudget = ownerTry || oversized && cores === budget.cores && memory === budget.memory
      || job.stalled && budget.cores > 0 && budget.memory > 0;
    let reason: string | undefined;
    if (!canExceedBudget && job.cores > cores) reason = `needs ${job.cores} cores, ${cores} free`;
    else if (!canExceedBudget && job.memory > memory) reason = `needs ${job.memory} GB of memory, ${memory} GB free`;
    else if (holder !== undefined) reason = `${job.exclusive} is in use by ${holder}`;

    if (reason !== undefined) {
      if ((!live || job.rank === 0) && now - job.queuedAt > starvationMs
          && (ownerTry || oversized || job.cores <= budget.cores && job.memory <= budget.memory)) {
        reservations.push(job);
      }
      return { id: job.id, start: false, reason };
    }

    for (const ahead of reservations) {
      const resource = cores - job.cores < Math.min(cores, ahead.cores) ? 'cores'
        : memory - job.memory < Math.min(memory, ahead.memory) ? 'memory' : undefined;
      if (!ownerTry && resource !== undefined) {
        return { id: job.id, start: false, reason: `saving ${resource} for a ${rankNames[ahead.rank]} (${ahead.id})` };
      }
    }

    cores -= job.cores;
    memory -= job.memory;
    if (job.exclusive !== undefined) held.set(job.exclusive, job.id);
    return { id: job.id, start: true };
  });
}
