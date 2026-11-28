import assert from 'node:assert/strict';
import test from 'node:test';
import { tableFallback, tableLadder, tableRule, type ModelTable } from '../src/core/model-table.ts';
import type { ModelCatalog } from '../src/core/models.ts';
import { TASK_CATEGORIES, type Category } from '../src/core/task-kinds.ts';
import type { ModelRule, Project, Settings, Step, Task } from '../src/core/types.ts';
import { criticRule, escalationLadder, fallbackRule, modelRule, resolveEffort, reviewRule } from '../src/worker/config.ts';

const claude = (model: string, effort?: ModelRule['effort']): ModelRule => ({ agent: 'claude', model, ...(effort && { effort }) });
const codex = (model: string, effort?: ModelRule['effort']): ModelRule => ({ agent: 'codex', model, ...(effort && { effort }) });

// Model settings and reported catalog as of 2026-11-28 12:10Z.
const settings: Settings = {
  projects: [], budget: { minutes: 0, tokens: 0 },
  escalation: { ceiling: { claude: 'fable', codex: '' } },
  model_rules: { plan: claude('opus', 'auto'), execute: codex('gpt-6.1-sol', 'auto'), review: claude('opus', 'auto') },
  model_rules_small: {},
  model_rules_by_category: {
    deps: { plan: claude('sonnet'), execute: codex('gpt-6-astra'), review: claude('sonnet') },
    logic: { execute: codex('gpt-6.2-sol', 'auto') },
    research: { execute: codex('gpt-6.2-sol') },
  },
};
const projectModels = {
  model_rules: { execute: codex('gpt-6.2-astra', 'auto') },
  model_rules_small: { plan: claude('sonnet', 'auto'), execute: codex('gpt-6.2-sol', 'auto'), review: claude('sonnet', 'auto') },
};
const projectFixtures: Record<string, Partial<Project>> = {
  shared: {}, // db-manager, ibird, Natalie's Website and sleuth inherit the global rules.
  foreman: { ...projectModels, model_rules_by_category: {
    deps: { plan: claude('opus'), execute: codex('gpt-6.2-sol'), review: claude('sonnet') },
    foreman: { review: claude('opus', 'auto') },
  } },
  'ibird-react': { ...projectModels, model_rules_by_category: {
    deps: { plan: claude('opus', 'auto'), execute: codex('gpt-6.1-sol') },
  } },
};
const models = (ids: string[]) => ['', ...ids].map(id => ({ id, name: id, about: '' }));
const catalog: ModelCatalog = {
  claude: models(['fable', 'opus', 'sonnet']),
  codex: models(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6.1-sol', 'gpt-6-astra',
    'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']),
};

// Copy the cells independently from the legacy fixtures so each side can catch a wrong mapping.
const both = (rule: ModelRule) => ({ small: rule, large: rule });
const globalTable: ModelTable = {
  plan: { large: claude('opus', 'auto') },
  code: { large: codex('gpt-6.1-sol', 'auto') },
  review: { large: claude('opus', 'auto') },
  kinds: {
    deps: { plan: both(claude('sonnet')), code: both(codex('gpt-6-astra')), review: both(claude('sonnet')) },
    logic: { code: both(codex('gpt-6.2-sol', 'auto')) },
  },
};
const projectRows: ModelTable = {
  plan: { small: claude('sonnet', 'auto') },
  code: { small: codex('gpt-6.2-sol', 'auto'), large: codex('gpt-6.2-astra', 'auto') },
  review: { small: claude('sonnet', 'auto') },
};
const tables: Record<string, ModelTable> = {
  shared: {},
  foreman: { ...projectRows, kinds: {
    deps: { plan: both(claude('opus')), code: both(codex('gpt-6.2-sol')), review: both(claude('sonnet')) },
    foreman: { review: both(claude('opus', 'auto')) },
  } },
  'ibird-react': { ...projectRows, kinds: {
    deps: { plan: both(claude('opus', 'auto')), code: both(codex('gpt-6.1-sol')) },
  } },
};

// Full retry lists, before the worker removes a first rung that matches the current run.
// Values are in small, medium, large order. Codex IDs omit the gpt- prefix for readability.
const sharedRetries = {
  ordinary: [
    '6.1-sol low, 6.1-sol medium, 6.1-sol high, 6.2-astra high, opus high',
    '6.1-sol medium, 6.1-sol high, 6.2-astra high, opus high',
    '6.1-sol high, 6.2-astra high, opus high',
  ],
  logic: [
    '6.2-sol low, 6.2-sol medium, 6.2-sol high, 6.2-astra high, opus high',
    '6.2-sol medium, 6.2-sol high, 6.2-astra high, opus high',
    '6.2-sol high, 6.2-astra high, opus high',
  ],
};
const projectRetries = {
  ordinary: [
    '6.2-sol low, 6.2-sol medium, 6.2-sol high, 6.2-astra high, sonnet high',
    '6.2-astra medium, 6.2-astra high, opus high',
    '6.2-astra high, opus high',
  ],
  logic: [
    '6.2-sol low, 6.2-sol medium, 6.2-sol high, 6.2-astra high, sonnet high',
    '6.2-sol medium, 6.2-sol high, 6.2-astra high, opus high',
    '6.2-sol high, 6.2-astra high, opus high',
  ],
};
const researchRetries = '6.2-sol medium, 6.2-sol high, 6.2-astra high, opus high';
const smallProjectResearchRetries = '6.2-sol medium, 6.2-sol high, 6.2-astra high, sonnet high';
const depsRetries: Record<string, string> = {
  shared: '6-astra medium, 6-astra high, sonnet high',
  foreman: '6.2-sol medium, 6.2-sol high, 6.2-astra high, opus high',
  'ibird-react': '6.1-sol medium, 6.1-sol high, 6.2-astra high, opus high',
};
const ladderText = (rules: ModelRule[]) => rules.map(({ agent, model, effort }) => {
  const id = agent === 'claude' ? model : model.startsWith('gpt-') ? model.slice(4) : `${agent}/${model}`;
  return `${id} ${effort}`;
}).join(', ');

const sizes = ['small', 'medium', 'large'] as const;
const steps: Step[] = ['plan', 'research', 'code', 'check', 'review', 'security'];
const kinds = [...Object.keys(TASK_CATEGORIES) as Category[], undefined];
const available = { claude: { on: true }, codex: { on: true } };

const allowedDifferences = [
  ['shared', ['gpt-6.1-sol', 'gpt-6.1-sol', 'gpt-6.1-sol'], sharedRetries.ordinary],
  ['foreman', ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.2-astra'], projectRetries.ordinary],
  ['ibird-react', ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.2-astra'], projectRetries.ordinary],
] as const;

test('model table matches current routing except Research-kind Code and Check', () => {
  const differences: string[] = [];
  const compare = (label: string, before: string, after: string) => {
    if (before !== after) differences.push(`${label}: ${before} -> ${after}`);
  };
  for (const [scope, fixture] of Object.entries(projectFixtures)) {
    const project = fixture as Project;
    const table = tables[scope];
    const retrySnapshot = {
      ...(scope === 'shared' ? sharedRetries : projectRetries),
      deps: sizes.map(() => depsRetries[scope]),
      research: [scope === 'shared' ? researchRetries : smallProjectResearchRetries, researchRetries, researchRetries],
    };
    for (const kind of kinds) for (const [index, size] of sizes.entries()) {
      const task = { category: kind, size, title: 'Update an example' } as Task;
      const label = `${scope} ${kind ?? 'no kind'} ${size}`;
      const ruleText = (rule: ModelRule, step: Step | 'critic') =>
        `${rule.agent}/${rule.model} ${rule.effort ?? 'default'} (${resolveEffort(rule, project, task, step).requested ?? 'default'})`;
      for (const step of steps) {
        const before = modelRule(settings, project, step, size, kind);
        const after = tableRule(globalTable, table, step, size, kind);
        compare(`${label} ${step}`, ruleText(before, step), ruleText(after, step));
        compare(`${label} ${step} fallback`, ruleText(fallbackRule(settings, project, step, size, before, kind), step),
          ruleText(tableFallback(globalTable, table, step, size, after, kind), step));
      }
      const planner = modelRule(settings, project, 'plan', size, kind);
      const tablePlanner = tableRule(globalTable, table, 'plan', size, kind);
      for (const unavailable of [undefined, 'codex', 'claude'] as const) {
        const state = unavailable ? { ...available, [unavailable]: { on: false } } : available;
        const before = criticRule(settings, project, size, planner, state, catalog, kind);
        const after = { ...reviewRule(tablePlanner, tablePlanner, state, catalog), effort: 'low' } as const;
        compare(`${label} plan check (${unavailable ?? 'both on'})`, `${ruleText(before, 'critic')} ${before.independence}`,
          `${ruleText(after, 'critic')} ${after.independence}`);
      }
      const before = ladderText(escalationLadder(settings, project, size, catalog, kind && task));
      const after = ladderText(tableLadder(globalTable, table, settings, project, size, catalog, kind && task));
      if (kind) {
        const group = kind === 'deps' || kind === 'research' || kind === 'logic' ? kind : 'ordinary';
        assert.equal(before, retrySnapshot[group][index], `${label} recorded retry list`);
      }
      compare(`${label} retries`, before, after);
    }
  }

  assert.deepEqual(differences, allowedDifferences.flatMap(([scope, model, retries]) => sizes.flatMap((size, index) => {
    const label = `${scope} research ${size}`;
    const effort = ['low', 'medium', 'high'][index];
    const checkEffort = ['medium', 'medium', 'high'][index];
    const before = 'codex/gpt-6.2-sol default (default)';
    const beforeRetries = scope === 'shared' || size !== 'small' ? researchRetries : smallProjectResearchRetries;
    return [
      `${label} code: ${before} -> codex/${model[index]} auto (${effort})`,
      `${label} check: ${before} -> codex/${model[index]} auto (${checkEffort})`,
      `${label} retries: ${beforeRetries} -> ${retries[index]}`,
    ];
  })));
  assert.equal(tableRule(globalTable, tables.foreman, 'plan', 'small', 'deps').model, 'opus', 'project Deps beats global Deps');
  assert.equal(tableRule(globalTable, tables.foreman, 'code', 'medium', 'logic').model, 'gpt-6.2-sol', 'global Logic beats project Code');
  assert.equal(tableRule(globalTable, tables.foreman, 'review', 'small', 'foreman').model, 'opus', 'Foreman-kind Review beats small Review');
});
