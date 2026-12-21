import assert from 'node:assert/strict';
import test from 'node:test';
import { clearedRule, modelTableHtml } from '../src/ui/model-table.js';
import { storedTable } from '../src/core/model-table-load.ts';
import type { ModelTable } from '../src/core/model-table.ts';
import { defaultCodingModel, type ModelCatalog } from '../src/core/models.ts';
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

test('model settings show twelve summaries and edit one cell at a time', () => {
  const options = { catalog, global: settings };
  const summary = modelTableHtml(options);
  assert.doesNotMatch(summary, /<select/);
  assert.equal(summary.match(/data-change-cell=/g)?.length, 12);
  assert.match(summary, /Claude opus, auto<\/div>\s*<div class="hint">Same as medium or large<\/div><\/div>\s*<button[^>]+data-change-cell="model-small-plan"/);
  assert.match(summary, /Claude opus, auto<\/div>\s*<\/div>\s*<button[^>]+data-change-cell="model-large-plan"/);
  const project = modelTableHtml({ ...options, own: projectModels });
  assert.match(project, /Claude sonnet, auto <span class="hint">\(small\)<\/span><\/div>\s*<div>Claude opus, auto <span class="hint">\(medium or large\)<\/span>/);
  assert.match(project, /Deps tasks<\/strong>\s*<strong class="model-heading">Logic tasks<\/strong>\s*<strong>Plan<\/strong>/);
  const open = modelTableHtml({ ...options, open: 'model-large-code' });
  assert.equal(open.match(/<select/g)?.length, 2);
  assert.equal(open.match(/data-change-cell=/g)?.length, 11);
  assert.match(open, /data-done-cell="model-large-code"[^>]*>Done</);
});

// Copy the cells independently from the legacy fixtures so each side can catch a wrong mapping.
const both = (rule: ModelRule) => ({ small: rule, large: rule });
const globalTable: ModelTable = {
  plan: { large: claude('opus', 'auto') },
  code: { large: codex('gpt-6.1-sol', 'auto') },
  review: { large: claude('opus', 'auto') },
  kinds: {
    deps: { plan: both(claude('sonnet')), code: both(codex('gpt-6-astra')), review: both(claude('sonnet')) },
    logic: { code: both(codex('gpt-6.2-sol', 'auto')) },
    research: { code: both(codex('gpt-6.2-sol')) },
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

// Frozen resolvers from before routing used the table.
function beforeModelRule(settings: Settings, project: Project, step: Step, size?: Task['size'], category?: Category): ModelRule {
  const key = step === 'code' || step === 'check' ? 'execute' : step === 'security' ? 'review' : step === 'research' ? 'plan' : step;
  const override = category && (project.model_rules_by_category?.[category]?.[key] ?? settings.model_rules_by_category?.[category]?.[key]);
  if (override) return override;
  if (step === 'research') return project.model_rules?.research ?? (Array.isArray(settings.model_rules) ? settings.model_rules.find(r => r.step === 'research') : settings.model_rules.research) ?? beforeModelRule(settings, project, 'plan', size, category);
  const name = step === 'plan' ? 'plan' : step === 'review' || step === 'security' ? 'review' : 'execute';
  const defaults: ModelRule = name === 'execute' ? { agent: 'codex', model: 'gpt-6.1-sol' } : { agent: 'claude', model: 'opus' };
  const configured = Array.isArray(settings.model_rules) ? settings.model_rules.find(rule => rule.step === (name === 'execute' ? 'code' : name)) : settings.model_rules[name];
  if (size === 'small') return project.model_rules_small?.[name] ?? project.model_rules?.[name] ?? settings.model_rules_small?.[name] ?? configured ?? defaults;
  return project.model_rules?.[name] ?? configured ?? defaults;
}

function beforeFallbackRule(settings: Settings, project: Project, step: Step, size: Task['size'], from: ModelRule, category?: Category) {
  for (const candidate of [step, 'plan', 'review', 'research'] as Step[]) {
    const key = candidate === 'research' || candidate === 'plan' ? candidate : ['security', 'review'].includes(candidate) ? 'review' : 'execute';
    const global = Array.isArray(settings.model_rules) ? settings.model_rules.find(r => r.step === (key === 'execute' ? 'code' : key)) : settings.model_rules[key];
    const categoryKey = key === 'research' ? 'plan' : key;
    const rules = [category && project.model_rules_by_category?.[category]?.[categoryKey], category && settings.model_rules_by_category?.[category]?.[categoryKey], size === 'small' && project.model_rules_small?.[key], project.model_rules?.[key], size === 'small' && settings.model_rules_small?.[key], global];
    for (const rule of rules) if (rule && rule.agent !== from.agent) return rule;
  }
  return reviewRule(from, from.agent);
}

test('model table matches current routing except Research-kind Code and Check', () => {
  assert.deepEqual(storedTable(settings), globalTable);
  const legacyCode = { ...codex('gpt-6.1-sol', 'auto'), step: 'code' } as const;
  assert.equal(storedTable({ model_rules: [legacyCode, { ...codex('gpt-6.2-astra'), step: 'code' }] }).code?.large,
    legacyCode, 'legacy list keeps the first Code rule');
  const withoutResearchCode = { ...settings, model_rules_by_category: { ...settings.model_rules_by_category, research: {} } };
  const differences: string[] = [];
  const compare = (label: string, before: string, after: string) => {
    if (before !== after) differences.push(`${label}: ${before} -> ${after}`);
  };
  for (const [scope, fixture] of Object.entries(projectFixtures)) {
    const project = fixture as Project;
    assert.deepEqual(storedTable(project), tables[scope], `${scope} stored table`);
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
        const before = beforeModelRule(settings, project, step, size, kind);
        const after = modelRule(settings, project, step, size, kind);
        compare(`${label} ${step}`, ruleText(before, step), ruleText(after, step));
        compare(`${label} ${step} fallback`, ruleText(beforeFallbackRule(settings, project, step, size, before, kind), step),
          ruleText(fallbackRule(settings, project, step, size, after, kind), step));
      }
      const beforePlanner = beforeModelRule(settings, project, 'plan', size, kind);
      const planner = modelRule(settings, project, 'plan', size, kind);
      for (const unavailable of [undefined, 'codex', 'claude'] as const) {
        const state = unavailable ? { ...available, [unavailable]: { on: false } } : available;
        const before = { ...reviewRule(beforePlanner, beforePlanner, state, catalog), effort: 'low' } as const;
        const after = criticRule(settings, project, size, planner, state, catalog, kind);
        compare(`${label} plan check (${unavailable ?? 'both on'})`, `${ruleText(before, 'critic')} ${before.independence}`,
          `${ruleText(after, 'critic')} ${after.independence}`);
      }
      if (kind) {
        const after = escalationLadder(settings, project, size, catalog, task);
        const text = ladderText(after);
        const group = kind === 'deps' || kind === 'research' || kind === 'logic' ? kind : 'ordinary';
        assert.equal(text, retrySnapshot[group][index], `${label} recorded retry list`);
        if (kind === 'research') {
          const inherited = escalationLadder(withoutResearchCode, project, size, catalog, task);
          assert.equal(ladderText(inherited), retrySnapshot.ordinary[index], `${label} recorded retry list without a Research Coding rule`);
          assert.deepEqual(inherited, escalationLadder(settings, project, size, catalog, { ...task, category: 'ui' }), `${label} ordinary retry list`);
        }
      }
    }
  }

  assert.deepEqual(differences, []);
  const foreman = projectFixtures.foreman as Project;
  assert.equal(modelRule(settings, foreman, 'plan', 'small', 'deps').model, 'opus', 'project Deps beats global Deps');
  assert.equal(modelRule(settings, foreman, 'code', 'medium', 'logic').model, 'gpt-6.2-sol', 'global Logic beats project Code');
  assert.equal(modelRule(settings, foreman, 'review', 'small', 'foreman'), foreman.model_rules_by_category?.foreman?.review,
    'Foreman-kind Review beats small Review and keeps the stored rule object');
});

test('cleared cells show the rule routing uses', () => {
  const global = { ...settings, model_rules_small: { execute: codex('gpt-6-luna', 'low') } };
  assert.equal(clearedRule(global, projectFixtures.foreman, 'code', 'small').label, "Same as this project's medium or large");
  assert.equal(clearedRule(global, projectFixtures.shared, 'code', 'small').label, 'Same as global');
  for (const own of [undefined, ...Object.values(projectFixtures)]) {
    for (const row of ['plan', 'code', 'review'] as const) for (const size of sizes) {
      for (const kind of [undefined, 'deps', 'logic'] as const) {
        const column = size === 'small' ? 'small' : 'large';
        const key = row === 'code' ? 'execute' : row;
        const clearedGlobal = structuredClone(global);
        const clearedProject = structuredClone(own ?? {}) as Project;
        const source: Settings | Project = own ? clearedProject : clearedGlobal;
        const rules = kind ? source.model_rules_by_category?.[kind] : column === 'small' ? source.model_rules_small : source.model_rules;
        if (rules && !Array.isArray(rules)) delete rules[key];
        const { rule } = clearedRule(global, own, row, column, kind);
        assert.deepEqual(rule, modelRule(clearedGlobal, clearedProject, row, size, kind),
          `${own ? 'project' : 'global'} ${kind ?? 'ordinary'} ${row} ${size}`);
      }
    }
  }
});

test('stored Research model still routes the research step', () => {
  const configured: Settings = {
    ...settings,
    model_rules: { plan: codex('gpt-6.1-sol'), research: claude('opus', 'low') },
    model_rules_small: { research: claude('sonnet', 'high') },
    model_rules_by_category: { research: { plan: codex('gpt-6.2-sol'), execute: codex('gpt-6.1-sol', 'low') } },
  };
  const project = {
    model_rules: { research: claude('fable', 'medium') },
    model_rules_small: { research: claude('haiku') },
  } as Project;
  for (const scope of [project, {} as Project]) for (const size of sizes) for (const kind of kinds) for (const step of steps) {
    const label = `${scope === project ? 'project' : 'global'} ${size} ${kind ?? 'no kind'} ${step}`;
    assert.deepEqual(modelRule(configured, scope, step, size, kind), beforeModelRule(configured, scope, step, size, kind), label);
    for (const from of [claude('opus'), codex('gpt-6.2-sol')]) {
      assert.deepEqual(fallbackRule(configured, scope, step, size, from, kind), beforeFallbackRule(configured, scope, step, size, from, kind), `${label} fallback from ${from.agent}`);
    }
  }
});

test('fresh coding defaults use only reported Sol models and escalation prefers the newest listed Astra', () => {
  const codexModels = ['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6.3-astra', 'gpt-6.2-astra']
    .map(id => ({ id, name: id, about: '' }));
  for (const [reported, coding, escalation] of [
    [codexModels, 'gpt-6.2-sol', 'gpt-6.3-astra'],
    [codexModels.filter(model => !['gpt-6.2-sol', 'gpt-6.3-astra'].includes(model.id)), 'gpt-6.1-sol', 'gpt-6.2-astra'],
  ] as const) {
    assert.equal(defaultCodingModel(reported), coding);
    const fresh = { ...settings, model_rules: { execute: codex(coding) } };
    const ladder = escalationLadder(fresh, {} as Project, 'large', { claude: [], codex: reported });
    assert.equal(ladder.at(-1)?.model, escalation);
  }
  assert.equal(defaultCodingModel([]), '');
});
