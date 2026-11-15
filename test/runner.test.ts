import test from 'node:test';
import assert from 'node:assert/strict';
import { EventParser, subscriptionEnvironment, classifyFailure } from '../src/worker/runner.ts';

test('Claude observed auth failure pauses even with a success subtype; cumulative usage is not doubled', () => {
  const parser = new EventParser('claude');
  parser.push({ type: 'assistant', session_id: 'c1', error: 'authentication_failed', message: { content: [{ type: 'text', text: 'Not logged in · Please run /login' }], usage: { input_tokens: 10, output_tokens: 2 } } });
  parser.push({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login', session_id: 'c1', usage: { input_tokens: 10, cache_creation_input_tokens: 3, cache_read_input_tokens: 7, output_tokens: 2 } });
  assert.equal(parser.pause?.kind, 'auth');
  assert.equal(parser.sessionId, 'c1');
  assert.deepEqual(parser.tokens, { input: 20, cached: 7, output: 2 });
});

test('exec events produce final JSON, session, tokens and readable tool activity without treating tool text as a limit', () => {
  const parser = new EventParser('codex');
  parser.push({ type: 'thread.started', thread_id: 'x1' });
  assert.match(parser.push({ type: 'item.started', item: { type: 'command_execution', command: 'node --test' } })!.text, /Running the tests/);
  assert.match(parser.push({ type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'tiny.js' }] } })!.text, /Editing tiny.js/);
  parser.push({ type: 'item.completed', item: { type: 'command_execution', aggregated_output: 'usage limit reached', exit_code: 0 } });
  assert.equal(parser.pause, undefined);
  parser.push({ type: 'item.completed', item: { type: 'agent_message', text: '{"summary":"Fixed"}' } });
  parser.push({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 5 } });
  assert.equal(parser.final, '{"summary":"Fixed"}');
  assert.equal(parser.sessionId, 'x1');
  assert.deepEqual(parser.tokens, { input: 100, cached: 40, output: 5 });
  parser.push({ type: 'turn.failed', error: { message: 'Usage limit reached', resets_at: '2026-11-15T12:00:00Z' } });
  assert.equal(parser.pause?.kind, 'limit');
  assert.equal(parser.pause?.until, Date.parse('2026-11-15T12:00:00Z'));
});

test('tool activity hides shell syntax and paths outside the project', () => {
  const parser = new EventParser('codex', '/tmp/task');
  for (const [command, text] of [
    [`/bin/zsh -lc "sed -n '1860,1898p' /tmp/task/src/answer.ts"`, 'Reading src/answer.ts'],
    [`/bin/zsh -lc "rg answer /tmp/task/src"`, 'Looking through the code'],
    ['git status --short', 'Looking through the code'],
    ['npx tsc --noEmit', 'Running the type check'],
    ['npm run lint', 'Running the linter'],
    ['npx jest answer.test.ts', 'Running the tests'],
    ['node /tmp/scratch.js', 'Working in the terminal'],
    [`python /tmp/edit.py`, 'Working in the terminal'],
  ]) assert.equal(parser.push({ type: 'item.started', item: { type: 'command_execution', command } })!.text, text);
  for (const [path, text] of [['/tmp/task/src/answer.ts', 'Editing src/answer.ts'], ['/tmp/scratch.ts', 'Preparing an edit']]) {
    assert.equal(parser.push({ type: 'item.completed', item: { type: 'file_change', changes: [{ path }] } })!.text, text);
  }
  const claude = new EventParser('claude', '/tmp/task');
  assert.equal(claude.push({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/tmp/task/src/answer.ts' } }] } })!.text, 'Reading src/answer.ts');
  const subproject = new EventParser('codex', '/tmp/task/app', '/tmp/task');
  assert.equal(subproject.push({ type: 'item.completed', item: { type: 'file_change', changes: [{ path: '../shared.ts' }] } })!.text, 'Editing ../shared.ts');
});

test('child environment strips credential and alternate billing selectors without changing the parent', () => {
  const env = { PATH: '/bin', HOME: '/tmp/test-home', ANTHROPIC_API_KEY: 'test', ANTHROPIC_AUTH_TOKEN: 'test', OPENAI_API_KEY: 'test', CODEX_API_KEY: 'test', CLAUDE_CODE_USE_BEDROCK: '1', AWS_PROFILE: 'test', OPENAI_BASE_URL: 'test', CLAUDECODE: '1' };
  assert.deepEqual(subscriptionEnvironment(env), { PATH: '/bin', HOME: '/tmp/test-home' });
  assert.equal(env.OPENAI_API_KEY, 'test');
});

test('reported Claude reset clocks and rejected quota events supply a future resume time', () => {
  const pause = classifyFailure("You've hit your limit · resets 11:59pm (UTC)");
  assert.equal(pause?.kind, 'limit'); assert.ok(pause!.until! > Date.now());
  assert.equal(new Date(pause!.until!).getUTCHours(), 23); assert.equal(new Date(pause!.until!).getUTCMinutes(), 59);
  const parser = new EventParser('claude');
  parser.push({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 2000000000 } });
  assert.equal(parser.pause?.until, 2000000000000);
});
