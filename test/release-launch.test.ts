import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { releaseLaunchBuild } from '../src/worker/release-launch.ts';
import { fixture } from './context-fixture.ts';

const build = {
  command: "EXPO_PUBLIC_IBIRD_LOCAL_DEV_FEATURES=1 xcodebuild -workspace ios/birdapp.xcworkspace -scheme 'birdapp Local' -configuration ReleaseLocal -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build",
  source: 'detected',
};

async function app(t: TestContext) {
  const { repo, store } = await fixture(t);
  await mkdir(join(repo, 'ios/birdapp.xcworkspace'), { recursive: true });
  await writeFile(join(repo, 'package.json'), JSON.stringify({ scripts: {
    'ios:local': 'EXPO_PUBLIC_IBIRD_LOCAL_DEV_FEATURES=1 expo run:ios --scheme "birdapp Local" --configuration ReleaseLocal --no-bundler',
  } }));
  const project = await store.saveProject({ try: [
    { name: 'Phones', full: "zsh -lic 'npm run ios:local -- --device {device}'" },
  ] }, 'trial');
  return { repo, store, project };
}

test('detects an unsigned release simulator build from a Try it npm script', async t => {
  const { repo, project } = await app(t);
  assert.deepEqual(await releaseLaunchBuild(project, repo), build);
});

test('a web project gets a reason with no build command', async t => {
  const { repo, store } = await fixture(t);
  const project = { ...await store.getProject('trial'), try: [{ name: 'Web', full: 'npm start' }] };
  assert.deepEqual(await releaseLaunchBuild(project, repo), { reason: 'This project has no app Try it target.' });
});

test('two iOS workspaces get a reason with no build command', async t => {
  const { repo, project } = await app(t);
  await mkdir(join(repo, 'ios/other.xcworkspace'));
  const result = await releaseLaunchBuild(project, repo);
  assert.ok(typeof result.reason === 'string');
  assert.match(result.reason, /more than one.*workspace/i);
});

test('a saved release launch command wins over detection', async t => {
  const { repo, store } = await app(t);
  const command = './scripts/build-release-simulator.sh';
  await store.saveProject({ release_launch_command: command }, 'trial');
  assert.deepEqual(await releaseLaunchBuild(await store.getProject('trial'), repo), { command, source: 'setting' });
});

test('saving an empty release launch command removes the override', async t => {
  const { repo, store } = await app(t);
  await store.saveProject({ release_launch_command: './build.sh' }, 'trial');
  await assert.rejects(store.saveProject({ release_launch_command: 42 }, 'trial'), /command.*text/i);
  await store.saveProject({ release_launch_command: '' }, 'trial');
  const project = await store.getProject('trial');
  assert.equal(Object.hasOwn(project, 'release_launch_command'), false);
  assert.deepEqual(await releaseLaunchBuild(project, repo), build);
});
