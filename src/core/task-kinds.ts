import type { Task } from './types.ts';

export const TASK_CATEGORIES = {
  ui: 'UI and styling', logic: 'App logic', native: 'Native iOS and build configuration',
  deps: 'Dependency updates', data: 'Data and database', tests: 'Tests',
  refactor: 'Refactor with no behaviour change', research: 'Research and reports', foreman: "Foreman's own worker and state logic",
} as const;
export type Category = keyof typeof TASK_CATEGORIES;
export const isCategory = (value: unknown): value is Category =>
  typeof value === 'string' && Object.hasOwn(TASK_CATEGORIES, value);

type CategoryInput = Partial<Pick<Task, 'kind' | 'title' | 'request' | 'plan' | 'files' | 'category' | 'category_source'>>;

const patterns: [Category, RegExp][] = [
  ['deps', /\b(dependenc(?:y|ies)|lockfiles?|npm package|podfile|package(?:-lock)?\.json|yarn\.lock)\b/i],
  ['tests', /\b(test suite|unit tests?|integration tests?|specs?|fixtures?|coverage)\b/i],
  ['research', /\b(research|reports?|investigate|compare|survey)\b/i],
  ['refactor', /\b(refactor(?:ing)?|deduplicate|restructure)\b/i],
  ['native', /\b(native|xcode|ios|android|swift|gradle|build system)\b/i],
  ['data', /\b(database|schema|migrations?|storage|sql|sqlite|postgres)\b/i],
  ['ui', /\b(ui|ux|layout|buttons?|screens?|stylesheets?|css|interface|sidebar)\b/i],
  ['foreman', /\b(foreman|src\/worker|worker queue|task orchestration)\b/i],
];

export function guessCategory(text: string, files: string[] = []): Category {
  const match = (value: string) => patterns.find(([, pattern]) => pattern.test(value))?.[0];
  return match(text) ?? match(files.join('\n')) ?? (/\btests?\b/i.test(text + ' ' + files.join(' ')) ? 'tests' : 'logic');
}

export function taskCategory(task: CategoryInput) {
  if (task.category) return { category: task.category, source: task.category_source ?? 'guess' as const };
  if (task.kind === 'research') return { category: 'research' as const, source: 'research' as const };
  return { category: guessCategory([task.title, task.request, task.plan].join('\n'), task.files), source: 'guess' as const };
}

export function plannedCategory(task: CategoryInput, category: unknown) {
  if (task.category_source === 'owner' || !isCategory(category)) return {};
  return { category, category_source: 'plan' as const };
}
