import { atomicWrite, textFile } from '../src/core/files.ts';
import type { ForemanStore, ModelRule } from '../src/core/index.ts';

export async function seedTuning(store: ForemanStore, now: string) {
  const model = (agent: ModelRule['agent'], id: string) => ({ agent, model: id, effort: 'auto' as const });
  const coders = [model('codex', 'gpt-6.1-sol'), model('codex', 'gpt-6.2-sol')];
  const planners = [model('claude', 'opus'), model('claude', 'sonnet')];
  const agents = {
    codex: coders.map(({ model: id }) => ({ id, name: id, about: '' })),
    claude: planners.map(({ model: id }) => ({ id, name: id, about: '' })),
  };
  await atomicWrite(await store.path('models.json'), JSON.stringify({ checked: now, agents }));

  const settings = await store.readSettings();
  await store.writeTuningSettings({ model_rules_by_category: {
    ...settings.model_rules_by_category, research: { review: planners[1], execute: coders[0] },
  } });
  const history = await store.path('tuning.json');
  const journal = JSON.parse(await textFile(history));
  for (let i = 0; i < 3; i++) {
    journal.history.push({ id: 'demo-repeat-' + i, key: 'demo-research-review',
      when: new Date(Date.parse(now) - (3 - i) * 1000).toISOString(),
      title: 'Task-kind model settings', why: '', by: 'you', source: 'rules',
      changes: [{ scope: 'all', category: 'research', step: 'review', before: planners[1], after: planners[1], was: planners[0] }] });
  }
  await atomicWrite(history, JSON.stringify(journal));

  for (const [category, title] of [['research', 'Compare offline guide formats'], ['logic', 'Restore the last opened guide']] as const) {
    for (let i = 0; i < 10; i++) {
      const winner = i >= 5 ? 1 : 0;
      const task = await store.createTask('field-guide', { title: `${title} (example ${i + 1})`, request: title }, task => ({
        ...task, category, category_source: 'owner', size: 'medium', state: winner ? 'done' : 'cancelled',
      }));
      const started = new Date(Date.parse(now) - (i + 1) * 86_400_000).toISOString();
      for (const [step, rule] of [['plan', planners[winner]], ['code', coders[winner]]] as const) {
        await store.recordRun(task.id, { run: step === 'plan' ? 1 : 2, agent: rule.agent, model: rule.model, step,
          started, ended: started, exit: 0, effort_requested: 'medium', effort_source: 'auto',
          tokens: { input: 10, cached: 0, output: 5 }, commits: [], session_id: '' });
      }
    }
  }
}
