import type { Arbitration, ReviewRecord, Ruling } from './types.ts';

export const arbitrationChoices = [
  { label: 'Fix the open findings once more', effect: 'Give the coder one extra round limited to the findings still open.' },
  { label: 'Land it with the open findings as follow-ups', effect: 'Move the open findings to the backlog and continue to Ready for acceptance.' },
];

export function arbitrationChoice(note?: string) {
  return arbitrationChoices.findIndex(({ label, effect }) => note === label || note === label + ' — ' + effect);
}

export function parseRulings(answer: any, record: ReviewRecord): Ruling[] {
  const entries = answer?.rulings;
  const seen = new Set<number>();
  if (!Array.isArray(entries) || entries.length !== record.findings.length) throw new Error('The arbiter must rule once on every open finding.');
  return entries.map(item => {
    const n = item?.finding;
    const original = Number.isInteger(n) && record.findings[n - 1];
    const kind = item?.kind;
    const fields = ['reason', ...(kind === 'must-fix' ? ['fix'] : kind === 'foreman' || kind === 'follow-up' ? ['title', 'request'] : [])];
    if (!original || seen.has(n) || !['must-fix', 'foreman', 'follow-up', 'wrong'].includes(kind)
        || !fields.every(k => typeof item[k] === 'string' && item[k].trim())) throw new Error('The arbiter returned an incomplete or repeated ruling.');
    seen.add(n);
    return { id: original.id, text: original.text, kind, reason: item.reason.trim(),
      ...(kind === 'must-fix' ? { fix: item.fix.trim() } : {}),
      ...(kind === 'foreman' || kind === 'follow-up' ? { title: item.title.trim(), request: item.request.trim(), suggest: item.suggest === true } : {}) };
  });
}

export function rulingCounts(rulings: Ruling[]) {
  return ['must-fix', 'follow-up', 'foreman', 'wrong'].map(kind => rulings.filter(r => r.kind === kind).length + ' ' + kind).join(', ');
}

export function scopedFix(items: string[]) {
  return 'Final round, scope set by the arbiter. Fix these, and only these:\n' + items.map((s, i) => (i + 1) + '. ' + s).join('\n')
    + '\nResolve only these findings. Return test_updates if you changed a test.';
}

export function arbitrationReport(entry: Arbitration, open: ReviewRecord) {
  const groups = [['must-fix', 'Must fix now'], ['follow-up', 'Deferred'], ['foreman', 'Foreman or plan problems'], ['wrong', 'Ruled wrong']];
  return [...groups.map(([kind, label]) => {
    const items = entry.rulings.filter(r => r.kind === kind).map(r => {
      const id = entry.created[r.id];
      return '- ' + r.text + ' — ' + (r.fix ? r.fix + ' ' : '') + r.reason + (id ? ' [' + id + '](/t/' + id + ')' : '');
    });
    return '### ' + label + '\n\n' + (items.join('\n') || 'None.');
  }), '### Still open\n\n' + open.findings.map(f => '- ' + f.text).join('\n')].join('\n\n');
}
