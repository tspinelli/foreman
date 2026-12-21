import type { ReviewRecord, RunReceipt, Task, TaskEvent } from '../core/types.ts';
import { isManaged } from '../worker/managed-paths.ts';

function foremanPathFinding(text: string, generated: string[]) {
  // A defect in a generated file is still a real finding. Look for a scope or location objection.
  return text.split(/(?<=[.!?])\s+|\n/).some(sentence => {
    if (!/\b(unauthori[sz]ed|unrequested|unapproved|out[- ]of[- ]scope|not (?:approved|requested|authori[sz]ed|in scope)|wrong (?:folder|directory|location)|foreman[- ]owned|managed (?:path|folder)|read[- ]only|report (?:is )?missing|missing report)\b/i.test(sentence)) return false;
    const paths = sentence.match(/`[^`]+`|[\w./-]+/g) ?? [];
    return paths.some(word => {
      const path = word.replace(/^`|`$/g, '').replace(/[.]+$/, '').replace(/^\.\//, '');
      return generated.includes(path) || !path.includes('/') && generated.filter(p => p.endsWith('/' + path)).length === 1
        || (path.includes('/') || word.startsWith('`') || path.startsWith('.')) && isManaged(path);
    });
  });
}

const outcomes = ['fixed', 'arbiter-overruled', 'overruled', 'withdrawn', 'foreman', 'accepted', 'unresolved'] as const;
type Outcome = typeof outcomes[number];

export function findingOutcomes(records: ReviewRecord[], task: Task, events: TaskEvent[]) {
  const originals = records.filter(r => !r.reused_from).sort((a, b) => a.at.localeCompare(b.at));
  return originals.flatMap((record, i) => {
    const later = originals.slice(i + 1).filter(r => r.gate === record.gate);
    const next = later[0];
    const nextReview = originals[i + 1];
    const nextTransition = events.find(e => e.t >= record.at && (!nextReview || e.t < nextReview.at)
      && (typeof e.data.to === 'string' || ['replan', 'plan-wrong'].includes(e.type)));
    const replanned = nextTransition && ['replan', 'plan-wrong'].includes(nextTransition.type);
    return record.findings.map((finding, index) => {
      const references = (review: ReviewRecord) => review.previous_id === record.id;
      const withdrawn = later.some(r => references(r) && r.withdrawn?.includes(index + 1)
        || r.result === 'passed' && r.content_hash === record.content_hash && r.context_hash === record.context_hash
          && record.findings.some(f => f.correction?.kind === 'wrong' && f.correction.by === 'owner' && f.correction.at <= r.at));
      const fixed = later.some(r => references(r) && r.resolved?.includes(index + 1) && r.commit !== record.commit
        || r.result === 'passed' && r.content_hash !== record.content_hash && (['ready', 'done'].includes(task.state) || events.some(e => e.t >= r.at && e.type === 'ready')));
      let outcome: Outcome = 'unresolved';
      if (finding.correction?.kind === 'wrong' && finding.correction.by === 'arbiter') outcome = 'arbiter-overruled';
      else if (withdrawn) outcome = 'withdrawn';
      else if (finding.correction?.kind === 'wrong') outcome = 'overruled';
      else if (foremanPathFinding(finding.text, record.generated_paths ?? [])) outcome = 'foreman';
      else if (finding.correction?.kind === 'accepted' || events.some(e => e.type === 'landing'
        && Array.isArray(e.data.accepted_findings) && e.data.accepted_findings.includes(finding.id))) outcome = 'accepted';
      else if (record.result === 'plan-problem' || replanned) outcome = 'foreman';
      else if (fixed) outcome = 'fixed';
      else if (!next && task.gates?.some(g => g.key === record.gate && g.status === 'overridden')) outcome = 'accepted';
      return { record_id: record.id, finding_id: finding.id, outcome };
    });
  });
}

interface Sample {
  task: string;
  project: string;
  record: ReviewRecord;
  findings: Outcome[];
  fix?: { rounds: number; minutes: number | null };
}

export function reviewSamples(task: Task, records: ReviewRecord[], events: TaskEvent[], runs: RunReceipt[], since: number, until: number): Sample[] {
  const ordered = [...records].sort((a, b) => a.at.localeCompare(b.at));
  const findings = findingOutcomes(ordered, task, events);
  const fixesByReview = new Map<string, RunReceipt[]>();
  for (const run of runs) {
    if (!run.fix_gate || (run.step !== 'code' && run.chat_step !== 'code')) continue;
    const preceding = ordered.findLast(r => r.gate === run.fix_gate && r.at <= run.started);
    if (preceding?.result !== 'failed') continue;
    const id = preceding.reused_from ?? preceding.id;
    if (!fixesByReview.has(id)) fixesByReview.set(id, []);
    fixesByReview.get(id)!.push(run);
  }
  return ordered.flatMap(record => {
    const at = Date.parse(record.at);
    if (!(at >= since && at <= until)) return [];
    const sample: Sample = { task: task.id, project: task.project, record, findings: findings.filter(f => f.record_id === record.id).map(f => f.outcome) };
    if (!record.reused_from && record.result === 'failed') {
      const fixes = fixesByReview.get(record.id) ?? [];
      const minutes = fixes.every(r => r.ended) ? fixes.reduce((sum, r) => sum + (Date.parse(r.ended!) - Date.parse(r.started)) / 60000, 0) : null;
      // A subscription pause or owner message can split one fix round across several receipts.
      const rounds = new Set(fixes.map(run => run.fix_round == null ? 'run-' + run.run : run.fix_round)).size;
      sample.fix = { rounds, minutes };
    }
    return [sample];
  });
}

function median(numbers: number[]) {
  if (!numbers.length) return null;
  numbers.sort((a, b) => a - b);
  return (numbers[Math.floor((numbers.length - 1) / 2)] + numbers[Math.floor(numbers.length / 2)]) / 2;
}

function groups(samples: Sample[], by: (s: Sample) => string) {
  const grouped = new Map<string, Sample[]>();
  for (const sample of samples) {
    const key = by(sample);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key)!.push(sample);
  }
  return [...grouped.values()];
}

function summarize(samples: Sample[]) {
  const taskCount = (rows: Sample[]) => new Set(rows.map(row => row.task)).size;
  const findings = samples.reduce((n, s) => n + s.findings.length, 0);
  const reused = samples.filter(s => s.record.reused_from);
  const fixes = samples.filter(s => s.fix);
  const times = fixes.filter(s => s.fix!.minutes !== null);
  const counts = Object.fromEntries(outcomes.map(outcome => {
    const rows = samples.filter(s => s.findings.includes(outcome));
    const count = rows.reduce((sum, s) => sum + s.findings.filter(f => f === outcome).length, 0);
    return [outcome, { count, tasks: taskCount(rows), share: findings ? count / findings : 0 }];
  }));
  const tasks = taskCount(samples);
  return { tasks, enough: tasks >= 10, findings, finding_tasks: taskCount(samples.filter(s => s.findings.length)), outcomes: counts,
    reused: { count: reused.length, tasks: taskCount(reused) },
    fix_rounds: { median: median(fixes.map(s => s.fix!.rounds)), records: fixes.length, tasks: taskCount(fixes) },
    fix_minutes: { median: median(times.map(s => s.fix!.minutes!)), records: times.length, tasks: taskCount(times) } };
}

export function reviewReport(samples: Sample[]) {
  return {
    by_project: groups(samples, s => s.project).map(group => ({ project: group[0].project, ...summarize(group) })),
    by_model: groups(samples, s => JSON.stringify([s.record.agent, s.record.model, s.record.effort])).map(group => {
      const { agent, model, effort } = group[0].record;
      return { agent, model, effort, ...summarize(group) };
    }),
  };
}

export function reviewerUpholdShares(tasks: Task[]) {
  const models = new Map<string, { agent: string; model: string; upheld: number; decided: number }>();
  for (const task of tasks) {
    for (const { agent, model, outcome } of Object.values(task.review_outcomes ?? {})) {
      const key = JSON.stringify([agent, model]);
      const row = models.get(key) ?? { agent, model, upheld: 0, decided: 0 };
      row.decided++;
      if (outcome === 'upheld') row.upheld++;
      models.set(key, row);
    }
  }
  return [...models.values()].map(row => ({ ...row, share: row.upheld / row.decided }));
}
