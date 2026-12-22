import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { checkWebTry, noBuildFailure, suggestWebTry } from '../src/core/web-try.ts';
import { fixture } from './context-fixture.ts';

const next = { dependencies: { next: '15' }, scripts: { dev: 'next dev', build: 'next build', start: 'next start' } };
const nextCommand = 'npm run build && npx next start -p {port}';
const viteCommand = 'npm run build && npx vite preview --port {port} --strictPort';

test('Next.js and Vite suggestions build before serving on the chosen port', () => {
  assert.equal(suggestWebTry(next)?.command, nextCommand);
  assert.equal(suggestWebTry({ scripts: { start: 'next start' } })?.command, 'npx next build && npx next start -p {port}');
  assert.equal(suggestWebTry({ devDependencies: { vite: '6' }, scripts: { build: 'tsc && vite build' } })?.command, viteCommand);
  assert.equal(suggestWebTry({ scripts: { preview: 'vite preview' } })?.command, 'npx vite build && npx vite preview --port {port} --strictPort');
});

test('other sites prefer preview and fall back to passing PORT to start', () => {
  assert.equal(suggestWebTry({ scripts: { preview: 'serve', start: 'node server.js' } })?.command, 'npm run preview -- --port {port}');
  assert.equal(suggestWebTry({ scripts: { start: 'node server.js' } })?.command, 'PORT={port} npm start');
});

test('saving a project requires a port for new or changed web targets only', async t => {
  const { store, repo } = await fixture(t);
  const project = await store.getProject('trial');
  const old = { name: 'Site', full: 'npm run start' };
  assert.deepEqual(await checkWebTry({ ...project, try: [old] }, []), {});
  await writeFile(join(repo, 'package.json'), JSON.stringify(next));
  assert.equal((await checkWebTry(project)).try_suggestion?.command, nextCommand);
  await assert.rejects(store.saveProject({ try: [old] }, project.id), /has no \{port\}/);
  await store.writeProject({ ...project, try: [old] });
  const saved = await store.saveProject({ name: 'Renamed', try: [old] }, project.id);
  const advice = await checkWebTry(saved);
  assert.match(advice.try_warning!, /has no \{port\}/);
  assert.equal(advice.try_suggestion?.target, 'Site');
  await assert.rejects(store.saveProject({ try: [{ ...old, full: 'node server.js' }] }, project.id), /has no \{port\}/);
  const native = [{ name: 'Phone', full: 'install {device}' }, { name: 'Simulator', full: 'build', fast: 'reload' },
    { name: 'App', full: 'build', native: ['app/'] }, { name: 'Android', full: 'npx expo run:android' }];
  for (const target of native) assert.deepEqual(await checkWebTry({ ...project, try: [target] }), {}, target.name);
  const fixed = await store.saveProject({ try: [...native, { ...old, full: nextCommand }] }, project.id);
  assert.deepEqual(await checkWebTry(fixed), {});
});

test('production servers warn on save unless a build runs first, including inside npm scripts', async t => {
  const { store, repo } = await fixture(t);
  await writeFile(join(repo, 'package.json'), JSON.stringify({ scripts: { ...next.scripts, preview: 'vite preview', serve: 'npm run build && next start' } }));
  const save = async (full: string) => checkWebTry(await store.saveProject({ try: [{ name: 'Site', full }] }, 'trial'));
  for (const command of ['npm run start -- -p {port}', 'PORT={port} npm start', 'npx next start -p {port} && npm run build', 'npm run preview -- --port {port}']) {
    const advice = await save(command);
    assert.match(advice.try_warning!, /nothing builds first\. Add npm run build && before it/);
    assert.equal(advice.try_suggestion?.command, command.includes('preview') ? viteCommand : nextCommand);
  }
  assert.deepEqual(await save('npm run serve -- -p {port}'), {});
  assert.deepEqual(await save(viteCommand), {});
});

test('known Next.js and Vite missing builds explain the failure and offer the matching command', async t => {
  const { repo } = await fixture(t);
  await writeFile(join(repo, 'package.json'), JSON.stringify(next));
  const failure = await noBuildFailure("Could not find a production build in the '.next' directory", repo);
  assert.match(failure!.message, /Build the site before starting it/);
  assert.equal(failure?.command, nextCommand);
  assert.equal((await noBuildFailure('https://nextjs.org/docs/messages/production-start-no-build-id', repo))?.command, nextCommand);
  assert.equal((await noBuildFailure('The directory "dist" does not exist. Did you build your project?', repo))?.command, viteCommand);
  assert.equal(await noBuildFailure('Port already in use', repo), undefined);
});
