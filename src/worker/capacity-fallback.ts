import type { ModelRule, Project, Settings, Step, Task } from '../core/types.ts';
import type { Category } from '../core/task-kinds.ts';
import { fallbackRule } from './config.ts';
import type { ProviderState } from './providers.ts';

export function capacityFallback(task: Task, settings: Settings, project: Project, step: Step, size: Task['size'],
  rule: ModelRule, availability: ProviderState, category?: Category): { use: ModelRule; why: string } | { stuck: string } | undefined {
  if (!task.worker?.capacity_fallback) return;
  const use = fallbackRule(settings, project, step, size, rule, category, true);
  const provider = availability[use.agent];
  const past = 'The model was still at capacity after retries at 1, 3 and 10 minutes';
  const next = 'Choose Try again later, or cancel the task.';
  if (use.agent === rule.agent) return { stuck: `${past}, and this project has no model from the other provider to use instead. ${next}` };
  if (provider.problem || provider.atCapacity) return { stuck: `${past}, and this project's model from the other provider is currently unavailable. ${next}` };
  return { use, why: `${past}. Running this step with ${[use.agent, use.model].filter(Boolean).join(' ')}.` };
}
