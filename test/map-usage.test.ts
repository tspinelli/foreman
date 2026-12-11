import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ForemanStore } from '../src/core/store.ts';
import { projectMapHtml } from '../src/ui/insights.js';
import { projectMapSummary, recordMapUsage } from '../src/core/map-usage.ts';

test('Claude counts successful exploration before the first successful edit and detects later note reads', () => {
  const tool = (id: string, name: string, input = {}) => ({ type: 'tool_use', id, name, input });
  const blocks = [tool('1', 'Glob'), tool('2', 'Edit'), { type: 'tool_result', tool_use_id: '2', is_error: true },
    tool('3', 'Read', { file_path: '/notes/map/assets.md' }), tool('4', 'Write'), tool('5', 'Bash', { command: 'cat map/layout.md .foreman/context/notes/known-issues.md' })];
  const transcript = blocks.map(b => JSON.stringify({ message: { content: [b] } })).join('\n');
  assert.deepEqual(recordMapUsage({ prompt: 'Notes index (read files when relevant):\nmap/assets.md: Assets — /notes/map/assets.md', transcript }),
    { exploration: { reads: 1, searches: 1, edited: true }, notes_opened: ['known-issues.md', 'map/assets.md', 'map/layout.md'], notes_index_chars: 'map/assets.md: Assets — /notes/map/assets.md'.length, map_notes_opened: ['map/assets.md','map/layout.md'], map_index: true });
});

test('Codex counts shell commands up to a file change and ignores command output and failed commands', () => {
  const items = [
    { type: 'command_execution', command: "/bin/zsh -lc 'rg --files && cat /notes/map/layout.md'", exit_code: 0 },
    { type: 'commandExecution', command: 'head map/assets.md', exit_code: 1 },
    { type: 'file_change' }, { type: 'commandExecution', command: 'ls', exit_code: 0, aggregated_output: 'cat map/assets.md' },
  ];
  const transcript = items.map(item => JSON.stringify({ type: 'item.completed', item })).join('\n');
  assert.deepEqual(recordMapUsage({ prompt: '', transcript }),
    { exploration: { reads: 1, searches: 1, edited: true }, notes_opened: ['map/layout.md'], notes_index_chars: 0, map_notes_opened: ['map/layout.md'], map_index: false });
});

test('mapping expense is separate from task medians and ten tasks are required per arm', async t => {
  const root = await mkdtemp(join(tmpdir(), 'foreman-map-usage-'));
  const priorData = process.env.FOREMAN_DATA, priorWorker = process.env.FOREMAN_WORKER;
  process.env.FOREMAN_DATA = root; process.env.FOREMAN_WORKER = 'off';
  t.after(async () => {
    if (priorData === undefined) delete process.env.FOREMAN_DATA; else process.env.FOREMAN_DATA = priorData;
    if (priorWorker === undefined) delete process.env.FOREMAN_WORKER; else process.env.FOREMAN_WORKER = priorWorker;
    await rm(root, { recursive: true, force: true });
  });
  const store = await ForemanStore.open(root, { watch: false });
  t.after(() => store.close());
  await store.writeProject({ id: 'demo', name: 'Demo', repo: root, agent: 'codex', subdir: '', setup: '', checks: [], rules: '', share: [] });
  const usage = { project: 'demo', run: 1, agent: 'codex' as const, model: '', step: 'code' as const, exit: 0, commits: [], session_id: '',
    started: '2026-01-01T12:00:00Z', ended: '2026-01-01T12:01:00Z', exploration: { reads: 2, searches: 1 }, map_notes_opened: [], tokens: { input: 10, cached: 0, output: 0 } };
  for (let i = 0; i < 19; i++) {
    const task = await store.createTask('demo', { title: 'Example', request: '', lane: 'full' });
    const day = i < 9 ? '01' : '03';
    await store.appendUsage({ ...usage, task: task.id, started: `2026-01-${day}T12:00:00Z`, ended: `2026-01-${day}T12:01:00Z` });
  }
  await store.appendUsage({ ...usage, task: 'map:demo:layout', step: 'mapping', started: '2026-01-01T10:00:00Z', ended: '2026-01-01T10:01:00Z', tokens: { input: 1000, cached: 0, output: 0 } });
  const mapPath = await store.path('projects', 'demo', 'map.json');
  await writeFile(mapPath, JSON.stringify({ status: 'approved', approved: true, approved_at: '2026-01-02T12:00:00Z' }));
  const result = await projectMapSummary(store, 'demo', -Infinity, Date.parse('2026-02-01'), new Set());
  const medium = result.groups.find(g => g.size === 'medium')!;
  assert.equal(medium.before.n, 9);
  assert.equal(medium.before.reason, 'not enough tasks yet');
  assert.equal(medium.before.comparison, null);
  assert.equal(medium.after.n, 10);
  assert.equal(medium.after.comparison?.tokens, 10);
  assert.equal(result.mapping_tokens, 1000);
  assert.equal(result.net, null);
  await writeFile(mapPath, JSON.stringify({ status: 'review' }));
  const draft = projectMapHtml(await projectMapSummary(store, 'demo', -Infinity, Date.parse('2026-02-01'), new Set()));
  assert.ok(draft.includes('No agent has been shown this map yet; approve it to start measuring'));
  assert.match(draft, /Mapping used <span title="1000">1K<\/span> new tokens/);
  assert.doesNotMatch(draft, /Before|After|Estimated net tokens saved/);
  await writeFile(mapPath, JSON.stringify({ status: 'approved', approved: true, approved_at: '2026-01-02T12:00:00Z' }));
  const approved = projectMapHtml(await projectMapSummary(store, 'demo', -Infinity, Date.parse('2026-02-01'), new Set()));
  assert.match(approved, /Before.*After/s);
  assert.match(approved, /Estimated net tokens saved/);
});
