import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ForemanStore } from '../src/core/store.ts';
import type { Project, Settings } from '../src/core/types.ts';
import { ModelRecommendations, catalogEvents, configuredRules, parseModelResearch } from '../src/server/model-recommendations.ts';
import { recordProviderProbe } from '../src/worker/providers.ts';

const old = { id: 'old', name: 'Old model' };
const next = { id: 'next', name: 'Next model' };
const from = { agent: 'codex', model: old.id } as const;
const to = { agent: 'codex', model: next.id } as const;
const coding = { field: 'model_rules', step: 'execute', from } as const;

const fast = { id: 'research-fast', name: 'Research model' };
const catalogs = { codex: [old, fast, next] };
const switchAnswer = `JSON.stringify({ decision: 'change', purpose: 'Coding.', benchmarks: 'Coding scores.',
  planLimits: 'Usage unknown.', recommendation: 'Switch.', sources: ['https://example.com/evidence'],
  changes: rules.flatMap((rule, index) => rule.from.model === 'old' && rule.step === 'execute'
    ? [{ index, agent: 'codex', model: 'next', why: 'Better fit.' }] : []) })`;

/** A store whose Codex CLI logs each call and replies with the given JavaScript expression. */
async function researchStore(cache: string, web: boolean, answer: string) {
  const root = join(cache, String(web));
  const log = join(cache, `calls-${web}`);
  const cli = `
    import { appendFileSync, readFileSync } from 'node:fs';
    const prompt = readFileSync(0, 'utf8');
    const { rules } = JSON.parse(prompt.split(' as data: ')[1].split('\\n')[0].slice(0, -1));
    appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(1), cwd: process.cwd(), prompt }) + '\\n');
    const text = ${answer};
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }));
  `;
  const settings = {
    providers: { claude: { off: true } }, ceilings: { codex: null },
    model_rules: { execute: from },
    worker: { executables: { codex: { command: process.execPath, args: ['--input-type=module', '--eval', cli, '--'] } } },
  } as Settings;
  const projects = [
    { id: 'foreman', research_web: web, model_rules: { research: from },
      model_rules_by_category: { research: { plan: { agent: 'codex', model: fast.id } } } },
    { id: 'other', repo: '/private/project-checkout', rules: 'Private project instructions.', research_web: !web,
      model_rules: { execute: from }, model_rules_by_category: { logic: { execute: from } } },
  ] as Project[];
  const store = {
    root, changes: new EventEmitter(),
    async path(part: string) { return part === 'cache' ? cache : join(root, part); },
    async readSettings() { return settings; },
    async listProjects() { return projects; },
    async listTasks() { return []; },
    async chatPauses() { return {}; },
    async readAllowance() { return {}; },
    async clearChatAuth() {},
  } as unknown as ForemanStore;
  await recordProviderProbe(store, settings, 'codex', { installed: true, signed_in: true });
  const calls = async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  return { store, calls };
}

test('one research run takes Foreman’s web setting and covers rules across projects', { timeout: 10_000 }, async t => {
  assert.deepEqual(catalogEvents('codex', [old], undefined), []);
  assert.deepEqual(catalogEvents('codex', [next], [old, next]), []);
  const cache = await mkdtemp(join(tmpdir(), 'foreman-model-research-'));
  t.after(() => rm(cache, { recursive: true, force: true }));
  const gone = { id: 'gone', name: 'Withdrawn model' };
  for (const web of [true, false]) {
    const { store, calls: read } = await researchStore(cache, web, switchAnswer);
    const queued = new ModelRecommendations(store, false, () => {});
    await queued.detect('codex', [...catalogs.codex, gone], [old, fast]);
    // The second check repeats the new model and no longer lists the other one.
    await queued.detect('codex', catalogs.codex, [old, fast]);
    const done = Promise.withResolvers<void>();
    const cards = new ModelRecommendations(store, true, done.resolve);
    cards.start(catalogs);
    cards.start(catalogs);
    await done.promise;
    const open = await cards.view();
    assert.deepEqual(open.map(card => card.id), ['codex:new:next']);
    const [card] = open;
    assert.deepEqual(card.changes.map(({ project, category }) => [project, category]), [
      [undefined, undefined], ['other', undefined], ['other', 'logic'],
    ]);
    const calls = await read();
    assert.equal(calls.length, 1);
    const [{ args, cwd, prompt }] = calls;
    assert.equal(args[args.indexOf('--model') + 1], fast.id);
    assert.ok(args.includes(`web_search="${web ? 'live' : 'disabled'}"`));
    assert.ok(args.includes('permissions.foreman.filesystem={":root"="deny"}'));
    assert.ok(!args.some((arg: string) => arg.includes('research_files')));
    assert.match(cwd, /[/\\]model-research-/);
    assert.doesNotMatch(prompt, /Private project instructions|project-checkout/);
  }
});

test('a malformed research answer becomes a card that is never researched again', { timeout: 10_000 }, async t => {
  const { modelCards } = await import('../src/ui/model-recommendation.js');
  const cache = await mkdtemp(join(tmpdir(), 'foreman-model-research-'));
  t.after(() => rm(cache, { recursive: true, force: true }));
  // Unreadable text, an object with no sources, and a switch to a model that is not the new one.
  const answers = ["'I could not decide.'", "'{}'", switchAnswer.replace("model: 'next'", "model: 'old'")];
  for (const [index, answer] of answers.entries()) {
    const { store, calls } = await researchStore(join(cache, String(index)), index === 0, answer);
    const cards = new ModelRecommendations(store, true, () => {});
    await cards.detect('codex', catalogs.codex, [old, fast]);
    await cards.start(catalogs);
    await cards.start(catalogs);
    assert.equal((await calls()).length, 1);
    const open = await cards.view();
    assert.deepEqual(open.map(card => [card.id, card.failed, card.retryAt]), [['codex:new:next', true, undefined]]);
    const html = modelCards(open);
    assert.match(html, /New Codex model: Next model[\s\S]*Could not get a recommendation[\s\S]*href="\/settings\?section=agents">See Next model in Settings/);
    assert.doesNotMatch(html, /Suggested rule changes|Review and change rules yourself/);
  }
});

test('Suggestions presents the recommendation, named switch, sources and owner actions', async t => {
  const { boardNotices } = await import('../src/ui/notice-row.js');
  const path = join(tmpdir(), `foreman-recommendations-${randomUUID()}.json`);
  t.after(() => unlink(path));
  const event = { agent: 'codex', model: next } as const;
  const rules = configuredRules({ model_rules: { plan: { agent: 'claude', model: 'opus', effort: 'high' } } },
    [{ id: 'other', model_rules_by_category: { logic: { execute: from } } } as Project]);
  const report = {
    decision: 'change', purpose: 'A coding model.', benchmarks: 'Terminal-Bench scores.',
    planLimits: 'Five-hour window.', recommendation: 'Switch planning and logic work.',
    sources: ['https://example.com/evidence'],
    changes: rules.map((_, index) => ({ index, ...to, why: 'Stronger coding evidence.' })),
  };
  const id = 'codex:new:next';
  const result = parseModelResearch(JSON.stringify(report), event, rules, { codex: [next] });
  await writeFile(path, JSON.stringify([{ id, ...event, ...result }]));
  const cards = new ModelRecommendations({ async path() { return path; } } as unknown as ForemanStore, false, () => {});
  const html = boardNotices([], Date.now(), await cards.view()).suggestions;
  assert.match(html, /Suggestions from Foreman[\s\S]*New Codex model: Next model/);
  assert.match(html, /A coding model\.[\s\S]*Switch planning and logic work/);
  assert.match(html, /Global, plan: Claude opus to Codex next\. Stronger coding evidence/);
  assert.match(html, /other, logic, code: Codex old to Codex next/);
  assert.match(html, /Terminal-Bench scores\. Five-hour window/);
  assert.match(html, /href="https:\/\/example\.com\/evidence"/);
  assert.match(html, /href="\/settings\?section=agents"/);
  assert.deepEqual([...html.matchAll(/data-model-action="([^"]+)"/g)].map(match => match[1]), ['snooze', 'dismiss']);
  assert.doesNotMatch(html, /Apply these changes/);
  await assert.rejects(cards.action(id, 'apply'), /Choose Not now or Dismiss/);
  await cards.action(id, 'dismiss');
  assert.deepEqual(await cards.view(), []);
});
