import type { ModelTable } from './model-table.ts';
import { isCategory } from './task-kinds.ts';
import type { ModelRules, Settings } from './types.ts';

const rows = [['plan', 'plan'], ['code', 'execute'], ['review', 'review'], ['research', 'research']] as const;
type StoredRules = Pick<Settings, 'model_rules_small' | 'model_rules_by_category'> & Partial<Pick<Settings, 'model_rules'>>;

function storedRule(stored: Settings['model_rules'] | undefined, row: typeof rows[number][0], key: keyof ModelRules) {
  return Array.isArray(stored) ? stored.find(rule => rule.step === row) : stored?.[key];
}

export function storedModelRules(stored: Settings['model_rules'] | undefined): ModelRules | undefined {
  if (!Array.isArray(stored)) return stored;
  const rules: ModelRules = {};
  for (const [row, key] of rows) {
    const rule = storedRule(stored, row, key);
    if (rule) {
      const { agent, model, effort } = rule;
      rules[key] = { agent, model, ...(effort && { effort }) };
    }
  }
  return rules;
}

export function storedTable(source: StoredRules): ModelTable {
  const table: ModelTable = {};
  const stored = source.model_rules;
  for (const [row, key] of rows) {
    const large = storedRule(stored, row, key);
    const small = source.model_rules_small?.[key];
    if (small || large) table[row] = { ...(small && { small }), ...(large && { large }) };
  }
  for (const [kind, storedKind] of Object.entries(source.model_rules_by_category ?? {})) {
    if (!isCategory(kind)) continue;
    for (const [row, key] of rows) {
      if (row === 'research') continue;
      const rule = storedKind?.[key];
      if (rule) ((table.kinds ??= {})[kind] ??= {})[row] = { small: rule, large: rule };
    }
  }
  return table;
}
