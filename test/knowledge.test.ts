import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './context-fixture.ts';
import { searchKnowledge } from '../src/core/knowledge.ts';

test('knowledge ranks exact phrases, links finished tasks and refreshes edited notes', async t => {
  const { store } = await fixture(t);
  await store.writeNote('trial', 'research/weather.md', '# Forecast\n\nExpect a lunar eclipse tonight.');
  await store.writeNote('trial', 'map/calendar.md', '# Calendar\n\nThe lunar calendar lists each eclipse.');
  const task = await store.createTask('trial', { title: 'Update calendar', request: '' });
  await store.updateTask(task.id, current => ({ ...current, state: 'done', result: 'Calculated the solstice.' }));
  const search = (q: string) => searchKnowledge(store, { project: 'trial', q });
  const matches = await search('"lunar eclipse"');
  assert.deepEqual(matches.map(item => item.kind), ['research', 'map']);
  assert.equal(matches[0].href, '/p/trial/notes/research%2Fweather.md');
  assert.equal((await search('solstice'))[0].href, '/t/' + task.id);
  await store.writeNote('trial', 'research/weather.md', '# Weather\n\nSnow tomorrow.');
  assert.deepEqual((await search('snow')).map(item => item.doc), ['research/weather.md']);
  assert.deepEqual((await search('eclipse')).map(item => item.kind), ['map']);
});

test('knowledge search can include stuck tasks with titles, states and matching snippet offsets', async t => {
  const { store } = await fixture(t);
  const task = await store.createTask('trial', { title: 'Fix the calendar', request: 'Handle repeated eclipses.' });
  assert.ok((await store.transition(task.id, 'stuck')).ok);
  assert.deepEqual(await searchKnowledge(store, { q: 'eclipse', project: 'trial' }), []);
  const [match] = await searchKnowledge(store, { q: 'eclipse', project: 'trial', includeStuck: true });
  assert.equal(match.title, task.title);
  assert.equal(match.state, 'stuck');
  assert.deepEqual(match.matches.map(([start, end]) => match.snippet.slice(start, end)), ['eclipses']);
});

test('finished research keeps task and report passages in the saved note group', async t => {
  const { store } = await fixture(t);
  const note = 'research/calendar.md';
  await store.writeNote('trial', note, '# Calendar\n\nThe solstice is in December.');
  const task = await store.createTask('trial', { kind: 'research', title: 'Check the date', request: '' });
  await store.updateTask(task.id, current => ({ ...current, state: 'done', result: 'Confirmed the winter solstice.', research: { note } }));
  const matches = await searchKnowledge(store, { project: 'trial', q: 'solstice' });
  assert.deepEqual(new Set(matches.map(item => item.doc)), new Set([note, 'task:' + task.id]));
  assert.ok(matches.every(item => item.group === note));
});
