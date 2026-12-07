import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import test from 'node:test';
import { gitPodChanges, intersects, parseLock, parsePodfile, podChanges, podConflict, podModel, podReport, podsToMove, satisfies } from '../src/worker/pods.ts';

const fixture = (name: string) => readFile(new URL('./fixtures/pods/' + name, import.meta.url), 'utf8');

test('models lockfile requirements and selects only existing pods outside current ranges', async () => {
  const lock = parseLock(await fixture('Podfile.lock.before'));
  const podfile = parsePodfile("platform :ios, min_ios_version_supported\npod 'Other', '>= 1.0', '< 2.0'\npod 'Unknown', range\nuse_native_modules!\n", "def self.min_ios_version_supported\n  '15.1'\nend");
  assert.equal(lock.versions.get('PostHog'), '3.92.7');
  assert.equal(lock.specs.find(spec => spec.name === 'posthog-react-native')?.owner, 'posthog-react-native (posthog-react-native)');
  assert.deepEqual(podfile.direct, [{ name: 'Other', range: '>= 1.0, < 2.0' }, { name: 'Unknown', range: undefined }]);
  assert.equal(podfile.target, '15.1');
  assert.equal(podfile.unknown, true);
  const model = podModel({ lock, podfile, specs: [{ name: 'new-podspec', owner: 'new-package (new-podspec)', dependencies: [{ name: 'PostHog', range: '~> 3.98.1' }, { name: 'AnotherNewPod', range: '2.0' }] }] });
  assert.deepEqual(podsToMove(model), ['PostHog']);
  assert.equal(model.find(row => row.name === 'PostHog')?.lockOnly, true);
  assert.equal(satisfies('3.98.10', '~> 3.98.1, != 3.98.3'), true);
  assert.equal(satisfies('3.99.0', '~> 3.98.1'), false);
  assert.equal(satisfies('3.98.3', '~> 3.98.1, != 3.98.3'), false);
  assert.equal(satisfies('3.98.1', 'dynamic_range'), undefined);
  assert.equal(intersects('>= 2.0', '< 2.0'), false);
  assert.equal(intersects('~> 2.0', '>= 2.1'), true);
});

test('reports version changes with lockfile evidence and flags moves without it', async () => {
  const changes = podChanges(await fixture('Podfile.lock.before'), await fixture('Podfile.lock.after'));
  assert.match(changes.find(c => c.pod === 'PostHog')?.why ?? '', /posthog-react-native .* requires ~> 3\.98\.1/);
  assert.equal(changes.find(c => c.pod === 'posthog-react-native')?.why, undefined);
});

test('credits pods added by task manifests and still flags unexplained moves', async () => {
  const before: Partial<Record<string, string>> = {
    'ios/Podfile.lock': 'PODS: [Moved (1), Stable (1)]',
    'modules/new/NewSpec.podspec': "s.name = 'NewSpec'",
    'package.json': '{}',
  };
  const after: Partial<Record<string, string>> = {
    'ios/Podfile.lock': `PODS:
  - Moved (2)
  - Stable (1)
  - LocalModule (1)
  - NewSpec (1):
    - SpecDependency
  - SpecDependency (1)
  - OtherSpec (1)
  - Unrelated (1)
EXTERNAL SOURCES:
  LocalModule:
    :path: ../modules/local/ios
`,
    'package.json': '{"dependencies":{"local-module":"file:modules/local"}}',
    'modules/new/NewSpec.podspec': "s.name = 'NewSpec'\ns.dependency 'SpecDependency'",
    'modules/other/OtherSpec.podspec': "s.name = 'OtherSpec'",
  };
  const run = async (args: string[]) => {
    if (args[0] === 'diff') return args.at(-1)?.endsWith('Podfile.lock') ? 'ios/Podfile.lock\0' : Object.keys(after).slice(1).join('\0');
    const [ref, file] = args[2].split(':');
    const value = (ref === 'before' ? before : after)[file];
    if (value === undefined) throw new Error('Missing file');
    return value;
  };
  const changes = await gitPodChanges(run, 'before', 'after');
  assert.deepEqual(changes.map(c => [c.pod, c.why]), [
    ['LocalModule', 'added by this task'], ['Moved', undefined],
    ['NewSpec', undefined], ['OtherSpec', 'added by this task'],
    ['SpecDependency', 'added by this task'], ['Unrelated', undefined],
  ]);
  assert.match(podReport(changes), /Flag for the owner: no reason was found for Moved, NewSpec, Unrelated\.$/);
});

test('classifies CocoaPods conflicts from evidence', async () => {
  const lock = parseLock(await fixture('Podfile.lock.before'));
  const spec = { name: 'Reporter', owner: 'reporter (Reporter)', dependencies: [{ name: 'PostHog', range: '~> 3.98.1' }] };
  const second = { name: 'Analytics', owner: 'analytics (Analytics)', dependencies: [{ name: 'PostHog', range: '< 3.95' }] };
  const resolver = 'CocoaPods could not find compatible versions for pod "PostHog":\nIn Podfile:\nReporter depends on PostHog\nAnalytics depends on PostHog';
  const conflict = podConflict(resolver, { model: podModel({ lock, specs: [spec, second] }), specs: [], target: '15.1' });
  assert.equal(conflict?.kind, 'ranges');
  assert.match(conflict!.message, /reporter.*~> 3\.98\.1.*analytics.*< 3\.95/);
  const overlaps = { ...second, dependencies: [{ name: 'PostHog', range: '>= 3.98' }] };
  const model = podModel({ lock, specs: [spec, overlaps] });
  assert.equal(podConflict(resolver, { model, specs: [], target: '15.1' })?.kind, 'unclear');
  const snapshot = resolver + '\nIn snapshot (Podfile.lock):\nPostHog (= 3.92.7)\nSpecs were found, but they required a higher minimum deployment target.';
  assert.equal(podConflict(snapshot, { model, specs: [], target: '15.1' })?.kind, 'pinned');
  assert.match(podConflict(snapshot, { model, specs: [{ name: 'PostHog', owner: 'PostHog', minimum: '16.0', dependencies: [] }], target: '15.1' })!.message, /PostHog needs iOS 16\.0.*project targets iOS 15\.1.*owner/);
  assert.equal(podConflict(snapshot, { model: [], specs: [], target: undefined })?.kind, 'unclear');
  assert.equal(podConflict('CDN: trunk Repo update failed', { model, specs: [], target: undefined })?.kind, 'cdn');
});
