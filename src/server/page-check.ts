import type { ForemanStore } from '../core/store.ts';
import { ForemanError } from '../core/types.ts';

export function savePageCheckVerdict(store: ForemanStore, id: string, input: { item?: unknown; verdict?: unknown }) {
  return store.updateTask(id, task => {
    const check = task.page_check;
    const { item, verdict } = input ?? {};
    if (typeof item !== 'string' || !check?.would_block.includes(item)) throw new ForemanError('Choose a problem from the current page check.');
    if (verdict !== 'real' && verdict !== 'false') throw new ForemanError('Choose Real fault or False alarm.');
    return { ...task, page_check: { ...check, verdicts: { ...check.verdicts, [item]: verdict } } };
  });
}
