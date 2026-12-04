import { taskCategory, type Category } from './task-kinds.ts';
import type { ModelCatalog } from './models.ts';
import type { Effort, ModelRule, Project, Settings, Step, Task } from './types.ts';
import { allowedRetry, resolveEffort, retryModels, retryTier, reviewRule } from '../worker/config.ts';

const stepRows = { plan: 'plan', research: 'plan', code: 'code', check: 'code', review: 'review', security: 'review' } as const;
type Row = typeof stepRows[Step];
type Column = 'small' | 'large'; // The large column covers medium and large tasks.
type Cells = Partial<Record<Column, ModelRule>>;
type Rows = Partial<Record<Row, Cells>>;
export type ModelTable = Rows & { research?: Cells; kinds?: Partial<Record<Category, Rows>> };

function cells(global: ModelTable, project: ModelTable, row: Row | 'research', size?: Task['size'], kind?: Category) {
  const column = size === 'small' ? 'small' : 'large';
  const kindRow = row === 'research' ? 'plan' : row;
  return [
    kind ? project.kinds?.[kind]?.[kindRow]?.[column] : undefined,
    kind ? global.kinds?.[kind]?.[kindRow]?.[column] : undefined,
    column === 'small' ? project[row]?.small : undefined,
    project[row]?.large,
    column === 'small' ? global[row]?.small : undefined,
    global[row]?.large,
  ];
}

export function tableRule(global: ModelTable, project: ModelTable, step: Step, size?: Task['size'], kind?: Category): ModelRule {
  const row = stepRows[step];
  const [projectKind, globalKind, ...rules] = cells(global, project, row, size, kind);
  // The legacy small Research cell was only used for fallback.
  const research = step === 'research' ? project.research?.large ?? global.research?.large : undefined;
  return projectKind ?? globalKind ?? research ?? rules.find(Boolean) ??
    (row === 'code' ? { agent: 'codex', model: 'gpt-6.1-sol' } : { agent: 'claude', model: 'opus' });
}

export function tableFallback(global: ModelTable, project: ModelTable, step: Step, size: Task['size'], from: ModelRule, kind?: Category, configuredOnly = false): ModelRule {
  for (const row of [step === 'research' ? 'research' : stepRows[step], 'plan', 'review', 'research'] as const) {
    const alternate = cells(global, project, row, size, kind).find(rule => rule && rule.agent !== from.agent);
    if (alternate) return alternate;
  }
  return configuredOnly ? from : reviewRule(from, from.agent);
}

export function tableLadder(global: ModelTable, projectTable: ModelTable, settings: Settings, project: Project, size: Task['size'], catalog: ModelCatalog, task?: Task) {
  const category = task && taskCategory(task).category;
  const base = task?.trial_arm?.step === 'code' ? task.trial_arm.rule : tableRule(global, projectTable, 'code', size, category);
  const effort = task ? resolveEffort(base, project, task, 'code').requested : base.effort;
  const start = effort === 'low' || effort === 'high' ? effort : 'medium';
  const ladder: (ModelRule & { effort: Effort })[] = [];
  const add = (rule: ModelRule, effort: Effort) => ladder.push({ agent: rule.agent, model: rule.model, effort });
  // An unfamiliar reported model can keep the owner's coding choice for effort-only retries.
  // An explicit ceiling still requires a known ordering.
  const unrankedBase = base.model && retryTier(base.agent, base.model) < 0 &&
    !settings.escalation?.ceiling?.[base.agent] && catalog[base.agent].some(m => m.id === base.model);
  if (unrankedBase || allowedRetry(settings, catalog, base)) {
    add(base, start);
    if (start === 'low') add(base, 'medium');
    if (start !== 'high') add(base, 'high');
  }
  // Prefer the newest allowed generation in each stronger tier.
  const stronger = new Map<number, string>();
  const baseTier = retryTier(base.agent, base.model);
  for (const model of retryModels(catalog, base.agent)) {
    const tier = retryTier(base.agent, model);
    if (baseTier >= 0 && tier > baseTier && allowedRetry(settings, catalog, { ...base, model })) stronger.set(tier, model);
  }
  for (const model of stronger.values()) add({ ...base, model }, 'high');
  const alternate = tableFallback(global, projectTable, 'code', size, base, category);
  if (allowedRetry(settings, catalog, alternate)) add(alternate, 'high');
  return ladder;
}
