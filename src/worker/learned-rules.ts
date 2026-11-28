import type { ForemanStore } from '../core/store.ts';
import type { Alerts } from '../server/alerts.ts';

export const runAloneRule = 'learned-run-alone';
const services = new WeakMap<ForemanStore, Pick<Alerts, 'inEffect' | 'report'>>();

export function useLearnedRules(store: ForemanStore, alerts: Pick<Alerts, 'inEffect' | 'report'>) {
  services.set(store, alerts);
}

export async function learnedRuleInEffect(store: ForemanStore, id: string) {
  return services.get(store)?.inEffect(id) ?? false;
}

export async function recordLearnedRule(store: ForemanStore, id: string, value: string, text: string) {
  await services.get(store)?.report(id, { firing: true, value, text });
}
