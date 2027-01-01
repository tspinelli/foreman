import assert from 'node:assert/strict';
import test from 'node:test';
import { bindTaskJira, jiraCompletion, jiraTaskState } from '../src/ui/page-task-jira.js';

test('a completed Jira note leaves the newer draft from a reopened task in storage', async t => {
  const saved = new Map<string, string>();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: (key: string) => saved.get(key),
    setItem: (key: string, text: string) => saved.set(key, text),
    removeItem: (key: string) => saved.delete(key),
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original);
    else Reflect.deleteProperty(globalThis, 'sessionStorage');
  });
  const pending = Promise.withResolvers<Response>();
  const bodies: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (_: string, options: RequestInit) => {
    bodies.push(JSON.parse(String(options.body)));
    return (await pending.promise).clone();
  });
  const task = { id: 'demo-0001', jira_key: 'HELP-95' };
  let shown: ReturnType<typeof jiraTaskState>;
  function open() {
    const state = shown = jiraTaskState(task.id);
    const fields: Record<string, any> = {
      '#jira-note-text': { value: state.draft.text },
      '#jira-note-visibility': { value: 'internal' },
      '#jira-note-assign': { checked: true, dataset: { accountId: 'owner', assigneeName: 'Mitch' } },
      '#jira-note-audience': {}, '#jira-note-preview': {}, '#jira-note-empty': {}, '[type="submit"]': {},
    };
    const form: any = { querySelector: (selector: string) => fields[selector] };
    const root = { querySelector: (selector: string) => selector === '#jira-note form' ? form : null };
    bindTaskJira(root, null, task, state, {
      bind(node: Record<string, unknown> | null | undefined, event: string, handler: (event: { preventDefault(): void }) => unknown) {
        if (node) node[event] = handler;
      },
      paint() {}, saved() {}, refresh() {}, active: () => shown === state,
    });
    return { input: fields['#jira-note-text'], send: () => form.submit({ preventDefault() {} }) };
  }

  const first = open();
  first.input.value = 'First note';
  const sent = first.send();
  const second = open();
  second.input.value = 'New unsent draft';
  second.input.input();

  pending.resolve(Response.json({ text: 'Note posted.' }));
  await sent;
  assert.deepEqual(bodies, [{ text: 'First note', public: false, assign: { accountId: 'owner', name: 'Mitch' } }]);
  assert.deepEqual(jiraTaskState(task.id).draft.text, 'New unsent draft');
  await second.send();
  assert.equal(jiraTaskState(task.id).draft.text, '');
});

test('an unnumbered release locks the Jira choice while an unticked task still shows release waiting', () => {
  const task = { id: 'demo-0001', state: 'done', jira_key: 'HELP-95', project: 'demo', jira_released: true };
  const jira = { status: 'Open', done_status: 'Done', waiting: true };
  const state = jiraTaskState(task.id);
  const html = jiraCompletion(task, jira, { release: true }, '12', state);
  assert.match(html, /Goes out in build 12/);
  assert.match(html, /waiting for the next release build/);
  assert.doesNotMatch(html, /data-jira-keep-open|id="jira-sync"/);
});
