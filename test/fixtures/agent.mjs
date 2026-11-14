import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const args = process.argv.slice(2);
const claude = args.includes('-p');
const prompt = claude ? args.at(-1) : readFileSync(0, 'utf8');
const step = prompt.match(/FOREMAN_STEP: (\w+)/)?.[1];
const request = prompt.match(/Request:\n([\s\S]*?)\n\nApproved plan:/)?.[1] ?? '';
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
if (!claude) emit({ type: 'thread.started', thread_id: `codex-${Date.now()}` });
const usage = { input_tokens: 100, cached_input_tokens: 20, output_tokens: 10 };
const done = value => {
  if (claude) emit({ type: 'result', session_id: `claude-${Date.now()}`, result: JSON.stringify(value), usage: { input_tokens: 80, cache_read_input_tokens: 20, output_tokens: 10 }, is_error: false });
  else { emit({ type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify(value) } }); emit({ type: 'turn.completed', usage }); }
};
if (step === 'improve') {
  done({ notes: [{ file: 'stale.md', content: '# Current note\nUse project checks.\n' }], proposals: [{ kind: 'rule-add', title: 'Use project checks', why: 'Two corrections asked for the project check.', after: 'Use the project check.', tasks: ['trial-0002', 'trial-0003'] }] });
} else if (step === 'plan') {
  if (request.includes('questions-needed') && !prompt.includes('Answer: 42')) { done({ questions: ['Which answer should it return?', 'Should the existing check pass?'] }); process.exit(0); }
  if (request.includes('auth-plan')) { emit({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login', usage: {}, session_id: 'signed-out' }); process.exit(1); }
  done({ size: request.includes('approval-needed') ? 'medium' : 'small', steps: request.includes('review-needed') ? ['code', 'check', 'review'] : ['code', 'check'], plan_markdown: 'Fix answer.js and run node --test.', done_when: 'The answer test passes.' });
} else if (step === 'review') {
  const blocking = request.includes('blocking-review') && !existsSync('.fake-reviewed');
  if (blocking) writeFileSync('.fake-reviewed', '1');
  done({ blocking: blocking ? ['Please finish the requested edge case.'] : [], summary: 'Reviewed against the plan.' });
} else {
  if (step === 'fix' && request.includes('pause-fix') && !existsSync('.fake-paused-fix')) {
    writeFileSync('.fake-paused-fix', '1');
    emit({ type: 'turn.failed', error: { message: 'Usage limit reached', resets_at: new Date(Date.now() + 150).toISOString() } }); process.exit(1);
  }
  if (request.includes('pause-once') && !existsSync('.fake-paused')) {
    writeFileSync('.fake-paused', '1');
    emit({ type: 'turn.failed', error: { message: 'Usage limit reached', resets_at: new Date(Date.now() + 250).toISOString() } }); process.exit(1);
  }
  if (/\bhang\b/.test(request) && !prompt.includes('Owner notes:\ntry now')) {
    emit({ type: 'thread.started', thread_id: 'hanging-session' });
    if (request.includes('token-budget')) emit({ type: 'turn.completed', usage: { input_tokens: 9999, cached_input_tokens: 0, output_tokens: 9999 } });
    setInterval(() => {}, 1000);
  } else if (prompt.includes('Owner notes:\nno-op') || request.includes('no-change') && !prompt.includes('Owner notes:\ntry now')) {
    done({ summary: 'No changes', how_to_test: 'node --test', learned: [] });
  } else {
    const answer = request.includes('always-wrong') || request.includes('fix-round') && step === 'code' ? 1 : 42;
    writeFileSync('answer.js', `export const answer = ${answer};\n`);
    execFileSync('git', ['add', 'answer.js']);
    try { execFileSync('git', ['commit', '-qm', 'Fix the answer']); } catch {}
    emit(claude ? { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'answer.js' } }] } } : { type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'answer.js' }] } });
    done({ summary: 'Corrected the answer.', how_to_test: 'Run node --test.', learned: ['The answer fixture uses ES modules.', 'The answer fixture uses ES modules.'] });
  }
}
