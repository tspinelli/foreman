import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { releaseLaunchBuild } from '../src/worker/release-launch.ts';
import { launchCommand } from '../src/worker/launch-gate.ts';
import { buildCopyPath } from '../src/worker/build-copy.ts';
import { fixture } from './context-fixture.ts';

const build = {
  command: "EXPO_PUBLIC_IBIRD_LOCAL_DEV_FEATURES=1 xcodebuild -workspace ios/birdapp.xcworkspace -scheme 'birdapp Local' -configuration ReleaseLocal -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build",
  source: 'detected',
};

async function app(t: TestContext) {
  const { root, repo, store } = await fixture(t);
  const settings = await store.readSettings();
  await store.writeSettings({ ...settings, worker: { ...settings.worker, worktree_root: join(root, 'worktrees') } });
  await mkdir(join(repo, 'ios/birdapp.xcworkspace'), { recursive: true });
  await writeFile(join(repo, 'package.json'), JSON.stringify({ scripts: {
    'ios:local': 'EXPO_PUBLIC_IBIRD_LOCAL_DEV_FEATURES=1 expo run:ios --scheme "birdapp Local" --configuration ReleaseLocal --no-bundler',
  } }));
  const project = await store.saveProject({ try: [
    { name: 'Phones', full: "zsh -lic 'npm run ios:local -- --device {device}'" },
  ] }, 'trial');
  return { root, repo, store, project };
}

test('detects an unsigned release simulator build from a Try it npm script', async t => {
  const { repo, project } = await app(t);
  assert.deepEqual(await releaseLaunchBuild(project, repo), build);
});

test('a web project gets a reason with no build command', async t => {
  const { repo, store } = await fixture(t);
  const project = { ...await store.getProject('trial'), try: [{ name: 'Web', full: 'npm start' }] };
  assert.deepEqual(await releaseLaunchBuild(project, repo), { reason: 'This project has no app Try it target.', no_app: true });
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
  await store.saveProject({ release_launch_command: `  ${command}  ` }, 'trial');
  assert.deepEqual(await releaseLaunchBuild(await store.getProject('trial'), repo), { command, source: 'setting' });
});

test('detects the release configuration in a just recipe from the main checkout', async t => {
  const { repo, project } = await app(t);
  await writeFile(join(repo, 'justfile'), `sim-release:\n    ${build.command}\n`);
  project.try = [{ name: 'iPhone simulator', full: 'just sim-release' }];
  assert.deepEqual(await releaseLaunchBuild(project, repo), build);
});

test('the exact iBird React command keeps its setting and uses the ReleaseLocal output path', async t => {
  const { store, project } = await app(t);
  const result = await launchCommand(store, { ...project, release_launch_command: build.command });
  assert.ok(result.command);
  assert.equal(result.configuration, 'ReleaseLocal');
  assert.equal(result.derivedData, await store.path('cache', 'launch-check', project.id, 'DerivedData'));
  assert.equal(result.command, build.command.replace('xcodebuild ', `xcodebuild -derivedDataPath '${result.derivedData}' `));
});

test('saved commands cannot switch to a device, enable signing, or change the release build action', async t => {
  const { store, project } = await app(t);
  const command = 'xcodebuild -configuration Release -sdk iphonesimulator';
  for (const invalid of [command.replace('iphonesimulator', 'iphoneos'), command + ' -allowProvisioningUpdates',
    command + " -destination 'platform=iOS Simulator,id=sim-id'", command + " -destination 'platform=iOS Simulator,platform=iOS'", command.replace('Release', 'Debug'),
    command.replace('-configuration Release ', ''), command + ' CODE_SIGNING_ALLOWED=YES', command + ' CODE_SIGN_IDENTITY=Developer',
    command + ' -configuration Release', command + ' -sdk iphonesimulator', command + ' archive', command + ' -exportArchive',
    command + ' -xcconfig custom.xcconfig', command + ' && xcodebuild', 'XCODE_XCCONFIG_FILE=custom.xcconfig ' + command]) {
    const result = await launchCommand(store, { ...project, release_launch_command: invalid });
    assert.equal(result.command, undefined, invalid);
    assert.match(result.reason ?? '', /^Foreman's check could not run:/, invalid);
  }
});

test('a saved relative output path is kept, signing is disabled, and owner DerivedData is refused', async t => {
  const { root, store, project } = await app(t);
  const command = 'xcodebuild -configuration Release -sdk iphonesimulator -derivedDataPath';
  const relative = await launchCommand(store, { ...project, release_launch_command: `${command} out build` });
  const cwd = join(await buildCopyPath(store, project), project.subdir);
  assert.equal(relative.command, `${command} out build CODE_SIGNING_ALLOWED=NO`);
  assert.equal(relative.derivedData, join(cwd, 'out'));
  const ownerOutput = join(homedir(), 'Library/Developer/Xcode/DerivedData');
  const result = await launchCommand(store, { ...project, release_launch_command: `${command} "${ownerOutput}/Foreman's copy" build` });
  assert.match(result.reason ?? '', /owner's Xcode DerivedData/);
  const alias = join(root, 'alias');
  await symlink(ownerOutput, alias);
  const linked = await launchCommand(store, { ...project, release_launch_command: `${command} '${alias}/Foreman' build` });
  assert.equal(linked.command, undefined);
});

test('saved output must avoid configured DerivedData and relative output must stay inside the build copy', async t => {
  const { root, store, project } = await app(t);
  const command = 'xcodebuild -configuration Release -sdk iphonesimulator';
  const configured = process.env.FOREMAN_DERIVED_DATA!;
  const cwd = await buildCopyPath(store, project);
  await mkdir(cwd, { recursive: true });
  await symlink(root, join(cwd, 'outside-link'));
  await symlink(configured, join(root, 'configured-link'));
  const select = (out: string) => launchCommand(store, { ...project, release_launch_command: `${command} -derivedDataPath '${out}' build` });
  for (const [path, reason] of [
    [join(configured, 'out'), /configured DerivedData/], [join(root, 'configured-link/out'), /configured DerivedData/],
    ['../../outside', /outside Foreman's build copy/], ['outside-link/out', /outside Foreman's build copy/],
    ['missing/../outside-link/out', /outside Foreman's build copy/],
  ] as const) {
    const result = await select(path);
    assert.match(result.reason ?? '', /^Foreman's check could not run:/, path);
    assert.match(result.reason ?? '', reason, path);
  }

  const fallback = await store.path('cache', 'launch-check', project.id, 'DerivedData');
  process.env.FOREMAN_DERIVED_DATA = dirname(fallback);
  try {
    assert.match((await select(fallback)).reason ?? '', /configured DerivedData/);
    const generated = await launchCommand(store, { ...project, release_launch_command: `${command} build` });
    assert.equal(generated.derivedData, fallback, generated.reason ?? 'The generated output path should be accepted.');
  } finally { process.env.FOREMAN_DERIVED_DATA = configured; }
});

test('saving an empty release launch command removes the override', async t => {
  const { repo, store } = await app(t);
  assert.equal(Object.hasOwn(await store.getProject('trial'), 'release_launch_check'), false);
  await store.saveProject({ release_launch_command: './build.sh', release_launch_check: true }, 'trial');
  await assert.rejects(store.saveProject({ release_launch_check: 'yes' }, 'trial'), /Choose whether to run the release build launch check/);
  await assert.rejects(store.saveProject({ release_launch_command: 42 }, 'trial'), /command.*text/i);
  await store.saveProject({ release_launch_command: '' }, 'trial');
  const project = await store.getProject('trial');
  assert.equal(Object.hasOwn(project, 'release_launch_command'), false);
  assert.equal(project.release_launch_check, true);
  assert.deepEqual(await releaseLaunchBuild(project, repo), build);
});
