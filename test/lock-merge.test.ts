import assert from 'node:assert/strict';
import test from 'node:test';
import { compareLock, lockEntries, mergePackageJson } from '../src/worker/lock-merge.ts';

function npmLock(b: string, c = false, integrity = b) {
  return lockEntries('package-lock.json', JSON.stringify({ lockfileVersion: 3, packages: {
    '': { dependencies: { b, ...(c ? { c: '1' } : {}) } },
    'node_modules/b': { version: b, integrity },
    ...(c ? { 'node_modules/c': { version: '1' } } : {}),
  } }));
}

function podLock(b: string, c = false, checksum = 'base') {
  return lockEntries('ios/Podfile.lock', `PODS:
  - B (${b}):
    - A (1)
${c ? '  - C (1)\n' : ''}DEPENDENCIES:
  - B (${b})
${c ? '  - C (1)\n' : ''}SPEC REPOS:
  trunk:
    - B
${c ? '    - C\n' : ''}SPEC CHECKSUMS:
  B: hash${b}
${c ? '  C: hashC\n' : ''}PODFILE CHECKSUM: ${checksum}
COCOAPODS: 1.16.2
`);
}

test('a version bump and an adjacent addition are a clean union in npm and CocoaPods locks', () => {
  for (const lock of [npmLock, podLock]) {
    assert.deepEqual(compareLock(lock('1'), lock('2'), lock('1', true), lock('2', true)), { kind: 'clean', entries: [] });
  }
});

test('choosing a side when both change an entry requires review', () => {
  assert.deepEqual(compareLock(npmLock('1'), npmLock('2'), npmLock('3'), npmLock('3')), {
    kind: 'review', entries: ['packages[""].dependencies.b', 'packages["node_modules/b"]'],
  });
  const incoming = podLock('3', true);
  assert.deepEqual(compareLock(podLock('1'), podLock('2'), incoming, incoming), {
    kind: 'review', entries: ['PODS B', 'DEPENDENCIES B', 'SPEC CHECKSUMS B'],
  });
});

test('new integrity data and a checksum other than the merged Podfile hash are unexplained', () => {
  assert.deepEqual(compareLock(npmLock('1'), npmLock('2'), npmLock('1', true), npmLock('2', true, 'unexpected')), {
    kind: 'unexplained', entries: ['packages["node_modules/b"]'],
  });
  const sides = [podLock('1'), podLock('2'), podLock('1', true)] as const;
  assert.equal(compareLock(...sides, podLock('2', true, 'merged')).kind, 'unexplained');
  assert.deepEqual(compareLock(...sides, podLock('2', true, 'merged'), 'merged'), {
    kind: 'review', entries: ['PODFILE CHECKSUM'],
  });
});

test('package.json merges adjacent dependency edits and names a clashing key', () => {
  const manifest = (dependencies: Record<string, string>) => JSON.stringify({ name: 'test', dependencies }, null, '\t') + '\n';
  const base = manifest({ b: '1' }), ours = manifest({ b: '2', 'b-addon': '1' });
  assert.deepEqual(mergePackageJson(base, ours, manifest({ b: '1', c: '1' })), {
    text: manifest({ b: '2', 'b-addon': '1', c: '1' }),
  });
  assert.deepEqual(mergePackageJson(base, ours, manifest({ b: '3' })), { conflict: 'dependencies.b' });
  assert.deepEqual(mergePackageJson('{"scripts":{"test":"old"}}', '{"scripts":{"test":"one"}}', '{"scripts":{"test":"two"}}'), {
    conflict: 'scripts.test',
  });
});
