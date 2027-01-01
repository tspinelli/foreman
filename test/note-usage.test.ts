import test from 'node:test';
import assert from 'node:assert/strict';
import { recordNoteUsage } from '../src/core/note-usage.ts';

test('Claude counts successful exploration before the first successful edit and detects later note reads', () => {
  const tool = (id: string, name: string, input = {}) => ({ type: 'tool_use', id, name, input });
  const blocks = [tool('1', 'Glob'), tool('2', 'Edit'), { type: 'tool_result', tool_use_id: '2', is_error: true },
    tool('3', 'Read', { file_path: '/notes/map/assets.md' }), tool('4', 'Write'), tool('5', 'Bash', { command: 'cat map/layout.md .foreman/context/notes/known-issues.md' })];
  const transcript = blocks.map(b => JSON.stringify({ message: { content: [b] } })).join('\n');
  assert.deepEqual(recordNoteUsage({ prompt: 'Notes index (read files when relevant):\nmap/assets.md: Assets — /notes/map/assets.md\nbuild.md: Build — /notes/build.md', transcript }),
    { exploration: { reads: 1, searches: 1, edited: true }, notes_opened: ['known-issues.md'], notes_index_chars: 'build.md: Build — /notes/build.md'.length });
});

test('Codex counts shell commands up to a file change and ignores command output and failed commands', () => {
  const items = [
    { type: 'command_execution', command: "/bin/zsh -lc 'rg --files && cat /notes/research/layout.md'", exit_code: 0 },
    { type: 'commandExecution', command: 'head map/assets.md', exit_code: 1 },
    { type: 'file_change' }, { type: 'commandExecution', command: 'ls', exit_code: 0, aggregated_output: 'cat map/assets.md' },
  ];
  const transcript = items.map(item => JSON.stringify({ type: 'item.completed', item })).join('\n');
  assert.deepEqual(recordNoteUsage({ prompt: '', transcript }),
    { exploration: { reads: 1, searches: 1, edited: true }, notes_opened: ['research/layout.md'], notes_index_chars: 0 });
});
