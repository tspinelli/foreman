import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { testsBudgetStop } from '../src/core/stuck-reasons.ts';
import { transition } from '../src/core/transitions.ts';
import { states, type Task } from '../src/core/types.ts';
import { COMMANDS } from '../src/integrations/telegram-presentation.ts';

const root = new URL('../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const codeItems = (text: string) => Array.from(text.matchAll(/`([^`]+)`/g), match => match[1]);

test('README facts match Foreman and its repository links resolve', () => {
  const readme = read('README.md');
  const stateLine = readme.match(/^Foreman records (\d+) task states: (.+)$/m);
  assert.ok(stateLine, 'Document the number and names of task states in README.md');
  assert.equal(Number(stateLine[1]), states.length, 'Task state count');
  assert.deepEqual(codeItems(stateLine[2]), [...states], 'Task state names');

  const { scripts } = JSON.parse(read('package.json'));
  const scriptCalls = [...readme.matchAll(/\bnpm[ \t]+(?:run[ \t]+([\w:-]+)|(start|stop|restart|test)\b)/g)];
  assert.ok(scriptCalls.length, 'Document the npm commands in README.md');
  for (const [, named, directCall] of scriptCalls) {
    const script = named ?? directCall;
    assert.ok(Object.hasOwn(scripts, script), `README.md uses an unknown npm script: ${script}`);
  }

  const commandLine = readme.match(/^Bot menu commands: (.+)$/m);
  assert.ok(commandLine, 'Document the Telegram bot menu in README.md');
  assert.deepEqual(codeItems(commandLine[1]), COMMANDS.map(({ command }) => '/' + command), 'Telegram bot menu');

  // Read the server entry point as text so the check never starts a server.
  const port = read('src/server/index.ts').match(/Number\(process\.env\.FOREMAN_PORT\s*\?\?\s*(\d+)\)/);
  assert.ok(port, 'Find the server default port in src/server/index.ts');
  assert.equal(readme.match(/The default port is `(\d+)`/)?.[1], port[1], 'Default port');
  assert.ok(readme.includes(`[http://127.0.0.1:${port[1]}](http://127.0.0.1:${port[1]})`), 'Board link uses the default port');

  const budget = { minutes: 1, tokens: 1 };
  const task: Task = {
    id: 'example-0001', project: 'example', title: 'Example', state: 'stuck', needs_you: true,
    needs_you_reason: 'Work ran out of budget.', source: 'direct', size: 'small', steps: ['code'],
    agent: 'codex', model: '', budget, created: '', updated: '', request: '', plan: '', result: '',
    owner_notes: '', attachments: [],
  };
  const more = transition(task, 'more-budget');
  assert.ok(more.ok);
  const taskBudget = readme.match(/More budget adds ([\d,]+) minutes and ([\d,]+) tokens to the task/);
  assert.ok(taskBudget, 'Document the more-budget amounts in README.md');
  assert.deepEqual(taskBudget.slice(1).map(amount => Number(amount.replaceAll(',', ''))),
    [more.task.budget.minutes - budget.minutes, more.task.budget.tokens - budget.tokens], 'Task budget increase');

  const testMinutes = 1;
  const moreTests = transition({ ...task, needs_you_reason: testsBudgetStop, tests_budget_minutes: testMinutes }, 'more-budget');
  assert.ok(moreTests.ok && moreTests.task.tests_budget_minutes !== undefined);
  const testsBudget = readme.match(/More budget adds (\d+) minutes to that gate/);
  assert.equal(testsBudget?.[1], String(moreTests.task.tests_budget_minutes - testMinutes), 'Tests gate budget increase');

  const links = [
    ...readme.matchAll(/\]\(\s*(?:<([^>\n]+)>|([^\s)]+))(?:[ \t]+"[^"]*")?\)/g),
    ...readme.matchAll(/^ {0,3}\[[^\]\n]+\]:[ \t]+(?:<([^>\n]+)>|(\S+))/gm),
  ];
  for (const [, angled, bare] of links) {
    const target = angled ?? bare;
    if (/^(?:[\w+.-]+:|\/\/|#)/.test(target)) continue;
    const path = target.split(/[?#]/, 1)[0].replace(/^\//, '');
    assert.ok(existsSync(new URL(path, root)), `README.md links to a missing repository path: ${target}`);
  }
});
