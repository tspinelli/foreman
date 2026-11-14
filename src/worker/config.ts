import type { ModelRule, Project, Settings, Step } from '../core/index.ts';

export function modelRule(settings: Settings, project: Project, step: Step): ModelRule {
  const name = step === 'plan' ? 'plan' : step === 'review' ? 'review' : 'execute';
  const defaults: ModelRule = name === 'execute' ? { agent: 'codex', model: 'gpt-6.1-sol' } : { agent: 'claude', model: 'opus' };
  const configured = Array.isArray(settings.model_rules) ? settings.model_rules.find(rule => rule.step === (name === 'execute' ? 'code' : name)) : settings.model_rules[name];
  return project.model_rules?.[name] ?? configured ?? defaults;
}
