import type { ModelTable } from './model-table.ts';
import { isCategory } from './task-kinds.ts';
import type { Settings } from './types.ts';

const rows = [['plan', 'plan'], ['code', 'execute'], ['review', 'review'], ['research', 'research']] as const;
type StoredRules = Pick<Settings, 'model_rules_small' | 'model_rules_by_category'> & Partial<Pick<Settings, 'model_rules'>>;

export function storedTable(source: StoredRules): ModelTable {
  const table: ModelTable = {};
  const stored = source.model_rules;
  for (const [row, key] of rows) {
    const large = Array.isArray(stored) ? stored.find(rule => rule.step === row) : stored?.[key];
    const small = source.model_rules_small?.[key];
    if (small || large) table[row] = { ...(small && { small }), ...(large && { large }) };
  }
  for (const [kind, storedKind] of Object.entries(source.model_rules_by_category ?? {})) {
    if (!isCategory(kind)) continue;
    for (const [row, key] of rows) {
      if (row === 'research' || (kind === 'research' && row === 'code')) continue;
      const rule = storedKind?.[key];
      if (rule) ((table.kinds ??= {})[kind] ??= {})[row] = { small: rule, large: rule };
    }
  }
  return table;
}
