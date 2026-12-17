import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { writeFile, readFile, realpath, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Screenshot } from '../src/core/types.ts';
import { transition } from '../src/core/transitions.ts';
import { fixture } from './worker-fixture.ts';

for (const outcome of ['passes', 'confirmation fails', 'full check fails', 'untargeted project', 'wrapper passes', 'wrapper extra file', 'new commit', 'same commit']) test('scenario: db-0008 screenshot update, ' + outcome, async t => {
  const f = await fixture(t, 'db-0008', true);
  const automatic = outcome === 'new commit' || outcome === 'same commit';
  const wrapper = outcome.startsWith('wrapper');
  const wrongProject = outcome === 'untargeted project', confirmFails = outcome === 'confirmation fails';
  const client = join(f.repo, 'client'), spec = 'e2e/layout.spec.ts', snapshots = wrapper ? 'public/help-images' : spec + '-snapshots';
  const images = ['overview-chromium.png', 'billing-chromium.png'].map(name => snapshots + '/' + name);
  images.push(snapshots + '/overview-viewport-dark-' + (wrongProject ? 'firefox' : 'chromium') + '-' + process.platform + '.png');
  const titles = ['overview layout', 'billing layout'];
  const oldPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
  const newPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  await mkdir(join(client, 'e2e'), { recursive: true });
  await mkdir(join(client, snapshots), { recursive: true });
  for (const path of images) await writeFile(join(client, path), Buffer.from(oldPng, 'base64'));
  await writeFile(join(client, 'screen.css'), '.screen { display: block; }\n');
  await writeFile(join(client, spec), '\n'.repeat(7) + titles.map(title => 'test("' + title + '", async () => {});\n').join(''));
  await writeFile(join(client, 'package.json'), JSON.stringify({ scripts: { 'test:ui': 'node runner.mjs' } }));
  await writeFile(join(client, 'runner.mjs'), `
    import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    appendFileSync('.fake-invocations', JSON.stringify(args) + '\\n');
    const images = ${JSON.stringify(images)};
    const updated = Buffer.from(readFileSync('screen.css', 'utf8').includes('gap: 2px') ? ${JSON.stringify(oldPng)} : ${JSON.stringify(newPng)}, 'base64');
    if (args.includes('--update-snapshots')) {
      for (const image of images) writeFileSync(image, updated);
      if (${outcome === 'wrapper extra file'}) writeFileSync('other.txt', 'unexpected');
    } else if (${outcome === 'full check fails'} && !args.length && images.every(image => readFileSync(image).equals(updated))) {
      console.log('FAIL another test reached in the full suite');
      process.exit(1);
    } else if (readFileSync('screen.css', 'utf8').includes('grid') && (${confirmFails} || images.some(image => !readFileSync(image).equals(updated)))) {
      const titles = ${JSON.stringify(titles)};
      if (${wrapper}) console.log('  ● Console\\nTests: 352 passed\\nRunning 2 tests using 1 worker');
      for (const [index, title] of titles.entries()) {
        console.log('  ' + (index + 1) + ') [chromium] › layout.spec.ts:' + (index + 8) + ':1 › ' + title);
        console.log('    Error: expect(page).toHaveScreenshot(expected) failed');
        console.log('    200 pixels (ratio 0.01 of all image pixels) are different.');
        console.log('    Expected: ' + images[index]);
        if (index && (!${automatic} || readFileSync('${spec}', 'utf8').includes('report both'))) console.log('    Expected: ' + (${wrapper} ? images[2] : 'overview-viewport-dark.png'));
      }
      console.log('  ' + titles.length + ' failed');
      if (${wrapper}) console.log('error: recipe test failed with exit code 1');
      process.exit(1);
    }
  `);
  f.git('add', '.'); f.git('commit', '-qm', 'Add client screenshot fixture');
  const project = await f.store.getProject('trial');
  const checks = wrapper ? ['sh -c "cd client && node runner.mjs"'] : ['cd client && npm run test:ui'];
  await f.store.writeProject({ ...project, checks });
  await f.store.updateTask(f.task.id, task => ({ ...task, plan: 'Change the overview to a grid.' }));
  await f.start();
  if (wrapper) {
    const stopped = await f.state('stuck');
    assert.match(stopped.needs_you_reason, /overview-chromium.png.*Picture update command/);
    await f.store.writeProject({ ...project, checks, gates: { ...project.gates, picture_update: 'cd client && node runner.mjs --update-snapshots' } });
    if (outcome === 'wrapper passes') {
      // Reproduce a pre-setting stop so retry has to recognize the saved check log.
      await f.store.updateTask(stopped.id, task => ({ ...task, needs_you_reason: 'Project check 1 still fails after two fix attempts: 1 new problem.' }));
    }
    assert.ok((await f.store.transition(stopped.id, 'retry')).ok);
  }
  const task = await f.state(outcome.endsWith('passes') ? 'ready' : 'stuck');
  const calls = async (): Promise<string[][]> => (await readFile(join(task.worktree, 'client/.fake-invocations'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  const invoked = await calls();
  const index = invoked.findIndex(args => args.includes('--update-snapshots'));
  assert.ok(index >= 1, 'the full check must fail before updating');
  assert.ok(invoked.slice(0, index).every(args => !args.length));
  const scoped = invoked[index].filter(arg => arg !== '--update-snapshots');
  if (wrapper) {
    assert.deepEqual(scoped, []);
    assert.deepEqual(invoked.slice(index + 1), outcome === 'wrapper passes' ? [[]] : []);
    assert.equal((await f.store.readRuns(task.id)).filter(run => run.step === 'code').length, 1);
    if (outcome === 'wrapper extra file') {
      assert.match(task.needs_you_reason, /outside the reported pictures.*other.txt/);
      assert.ok(!existsSync(join(task.worktree, 'client/other.txt')));
      for (const image of images) assert.deepEqual(await readFile(join(task.worktree, 'client', image)), Buffer.from(oldPng, 'base64'));
    } else {
      const original = task.snapshot_update.files as Screenshot[];
      const screen = join(task.worktree, 'client/screen.css');
      await writeFile(screen, '.screen { display: grid; gap: 2px; }');
      f.git('-C', task.worktree, 'commit', '-qm', 'Change grid gap', '--', 'client/screen.css');
      await f.store.updateTask(task.id, current => ({ ...current,
        gates: current.gates?.map(g => g.key === task.snapshot_update.gate ? { ...g, status: 'failed' } : g) }));
      assert.ok((await f.store.transition(task.id, 'stuck', 'Screenshot update stopped: retry pictures.')).ok);
      assert.ok((await f.store.transition(task.id, 'retry')).ok);
      const second = await f.state('ready');
      assert.equal(second.snapshot_update.files.length, original.length * 2);
      assert.equal((await calls()).filter(args => args.includes('--update-snapshots')).length, 2);
      for (const item of original) assert.deepEqual(await f.store.readRunImage(task.id, item.after), Buffer.from(newPng, 'base64'));
    }
    return;
  }
  assert.ok(scoped.includes('--project=chromium'));
  const targets = scoped.filter(arg => !arg.startsWith('--'));
  const file = join(await realpath(task.worktree), 'client', spec);
  const lines = targets.map(target => {
    const filter = /^\/(.+)\/:(\d+)$/.exec(target);
    assert.ok(filter, 'Playwright needs the test location and line');
    const matches = new RegExp(filter[1]);
    assert.ok(matches.test(file));
    assert.ok(!matches.test(file.replace('e2e/', 'another/')) && !matches.test(file.replace('layout.spec', 'layoutXspec')));
    return Number(filter[2]);
  });
  assert.deepEqual(lines.sort(), [8, 9]);
  assert.deepEqual(invoked.slice(index + 1), wrongProject || automatic ? [] : confirmFails ? [scoped] : [scoped, []]);
  if (automatic) {
    assert.match(task.needs_you_reason, /outside the reported pictures.*overview-viewport-dark/);
    assert.equal(task.snapshot_update.head, f.git('-C', task.worktree, 'rev-parse', 'HEAD'));
    if (outcome === 'new commit') {
      await writeFile(file, '// report both\n', { flag: 'a' });
      f.git('-C', task.worktree, 'commit', '-qm', 'Report both pictures', '--', 'client/' + spec);
    }
    assert.ok((await f.store.transition(task.id, 'retry', undefined, undefined, { auto: true })).ok);
    const retry = await f.state(outcome === 'new commit' ? 'ready' : 'stuck');
    assert.equal(retry.snapshot_update.state, outcome === 'new commit' ? 'done' : 'stopped');
    assert.equal((await calls()).filter(args => args.includes('--update-snapshots')).length, outcome === 'new commit' ? 2 : 1);
  } else if (wrongProject) {
    assert.equal(task.snapshot_update.state, 'stopped');
    assert.match(task.needs_you_reason, /^Screenshot update stopped:/);
    assert.ok(!task.snapshot_update.commit);
    for (const image of images) assert.deepEqual(await readFile(join(task.worktree, 'client', image)), Buffer.from(oldPng, 'base64'));
  } else if (outcome === 'full check fails') {
    assert.equal(task.snapshot_update.state, 'stopped');
    assert.match(task.needs_you_reason, /full check still fails.*another test/);
    for (const image of images) assert.deepEqual(await readFile(join(task.worktree, 'client', image)), Buffer.from(oldPng, 'base64'));
  } else if (confirmFails) {
    assert.equal(task.snapshot_update.state, 'stopped');
    assert.match(task.needs_you_reason, /^Screenshot update stopped: .*still fail/);
    assert.ok(task.needs_you_reason.endsWith('Commit the correction to the task copy and choose Try again.'));
    assert.ok((await f.store.transition(task.id, 'retry')).ok);
    const retry = await f.state('stuck');
    assert.match(retry.needs_you_reason, /^Screenshot update stopped: .*already tried for this commit/);
    assert.equal(retry.snapshot_update.state, 'stopped');
    assert.equal((await calls()).filter(args => args.includes('--update-snapshots')).length, 1);
  } else {
    const update = task.snapshot_update;
    assert.equal(update.state, 'done');
    assert.equal(f.git('-C', task.worktree, 'show', '-s', '--format=%s', update.commit), 'Update screenshots for the intended change');
    const files = f.git('-C', task.worktree, 'diff-tree', '--no-commit-id', '--name-only', '-r', update.commit).split('\n');
    assert.deepEqual(files.sort(), images.map(path => 'client/' + path).sort());
    const evidence: Screenshot[] = update.files;
    assert.deepEqual(evidence.map(item => item.path).sort(), files);
    const review = (await f.store.readReviews(task.id)).findLast(record => record.gate === 'review')!;
    assert.equal(review.result, 'passed');
    const run = (await f.store.readRuns(task.id)).findLast(run => run.step === 'review')!;
    assert.ok((await f.store.readRunFiles(task.id, run.run)).prompt.includes('Compare the PNGs at ' + update.commit));
    for (const item of evidence) {
      assert.equal(item.test, titles[images.indexOf(item.path.slice('client/'.length))] ?? titles[1]);
      assert.equal(item.expected, item.path.endsWith('/overview-chromium.png'));
      assert.deepEqual(await f.store.readRunImage(task.id, item.before!), Buffer.from(oldPng, 'base64'));
      assert.deepEqual(await f.store.readRunImage(task.id, item.after), Buffer.from(newPng, 'base64'));
      assert.match(item.key, /^S\d+$/);
    }
  }
  assert.ok(!(await f.store.readRuns(task.id)).some(run => run.fix_round !== undefined));
});

test('scenario: a missing Playwright text snapshot reaches the sorted fix round', async t => {
  const f = await fixture(t, 'db-0008 fix-round', true);
  const client = join(f.repo, 'client'), snapshot = 'label.spec.ts-snapshots/label.txt';
  await mkdir(client);
  await writeFile(join(client, 'label.spec.ts'), '// Label test\n');
  await writeFile(join(client, 'package.json'), JSON.stringify({ scripts: { 'test:ui': 'sh check.sh' } }));
  await writeFile(join(client, 'check.sh'), `if grep -q 'answer = 42' ../answer.js || test -f '${snapshot}'; then exit 0; fi
mkdir -p label.spec.ts-snapshots
echo 'New label' > '${snapshot}'
echo '  1) [chromium] › label.spec.ts:1:1 › Label text'
echo "    Error: A snapshot doesn't exist at $PWD/${snapshot}, writing actual."
echo '  1 failed'
exit 1\n`);
  f.git('add', '.'); f.git('commit', '-qm', 'Add missing text snapshot fixture');
  await f.store.writeProject({ ...await f.store.getProject('trial'), checks: ['cd client && npm run test:ui'] });
  await f.start();
  const task = await f.state('ready');
  const repairs = (await f.store.readRuns(task.id)).filter(run => run.fix_gate === 'check-0');
  assert.equal(repairs.length, 1);
  assert.match((await f.store.readRunFiles(task.id, repairs[0].run)).prompt, /\(a\) Expected changes[^\n]*\nlabel\.spec\.ts › Label text\n\(b\)/);
  assert.ok(!task.snapshot_update);
  assert.ok(!existsSync(join(task.worktree, 'client', snapshot)));
});
