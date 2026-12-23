import type { Task } from '../core/types.ts';
import type { openBrowser } from './devtools.ts';

type PageCheck = NonNullable<Task['page_check']>;
type Action = { label: string; pick: string; count: number; press: string };
export type PageActions = Record<string, Action>;
type ActionDemo = Pick<Awaited<ReturnType<typeof openBrowser>>, 'capture' | 'problems'> &
  Partial<Pick<Awaited<ReturnType<typeof openBrowser>>, 'press'>>;
const shortText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max && !!value.trim();

export function validActions(value: unknown, pagePaths: Record<string, string>): PageActions {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter(([page, action]) =>
    Object.hasOwn(pagePaths, page) && action && shortText(action.label, 80) &&
    shortText(action.pick, 200) && shortText(action.press, 200) &&
    Number.isInteger(action.count) && action.count >= 1 && action.count <= 10));
}

function pressScript({ pick, count, press }: Action) {
  return `(async () => {
    const boxes = [...document.querySelectorAll(${JSON.stringify(pick)})]
      .filter(box => box instanceof HTMLInputElement && box.type === 'checkbox' && !box.disabled).slice(0, ${count});
    if (boxes.length < ${count}) return 'too-few';
    for (const box of boxes) if (!box.checked) box.click();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const button = document.querySelector(${JSON.stringify(press)});
    if (!button || button.disabled) return 'no-button';
    button.click();
    return 'pressed';
  })()`;
}

export async function pressActions(check: PageCheck, side: 'before' | 'after', demo: ActionDemo,
  table: PageActions, baseline: { newPages: Set<string>; unavailable?: Set<string> }) {
  if (!demo.press) return;
  for (const page of check.pages) {
    if (!Object.hasOwn(table, page) || baseline.newPages.has(page) || baseline.unavailable?.has(page)) continue;
    const action = table[page];
    const path = check.screenshots.find(s => s.page === page && s.side === side)!.path;
    await demo.capture(path, 1280, 'light');
    demo.problems(); // Clear page-load problems before pressing.
    const result = await demo.press(pressScript(action));
    for (const problem of demo.problems()) check.problems!.push({ ...problem, side, page, text: 'After pressing ' + action.label + ': ' + problem.text });
    if (result === 'pressed') continue;
    const reason = result === 'too-few' ? `fewer than ${action.count} items to pick` :
      result === 'no-button' ? 'the button was missing or disabled' : 'the browser could not complete the action';
    const note = `Could not press ${action.label} on ${path} on the ${side === 'before' ? 'base' : 'task'} copy: ${reason}.`;
    if (!check.notes.includes(note)) check.notes.push(note);
  }
}
