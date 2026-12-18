import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { writeFile, readFile, realpath, mkdir, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { Screenshot } from '../src/core/types.ts';
import { transition } from '../src/core/transitions.ts';
import { fixture, until } from './worker-fixture.ts';

for (const outcome of ['passes', 'confirmation fails', 'full check fails', 'untargeted project', 'wrapper passes', 'wrapper extra file', 'wrapper cleanup fails', 'wrapper interrupted', 'wrapper interrupted with owner file', 'wrapper retry note', 'wrapper restarted', 'new commit', 'same commit']) test('scenario: db-0008 screenshot update, ' + outcome, async t => {
  const f = await fixture(t, outcome === 'wrapper passes' ? 'db-0008 db-0076' : 'db-0008', true);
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
    import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
    import { execFileSync } from 'node:child_process';
    const args = process.argv.slice(2);
    appendFileSync('.fake-invocations', JSON.stringify(args) + '\\n');
    const images = ${JSON.stringify(images)};
    const updated = Buffer.from(readFileSync('screen.css', 'utf8').includes('gap: 2px') ? ${JSON.stringify(oldPng)} : ${JSON.stringify(newPng)}, 'base64');
    if (args.includes('--update-snapshots')) {
      if (${outcome === 'wrapper restarted'}) {
        const first = images.slice(0, 2);
        if (!existsSync('.fake-restarted')) {
          for (const image of first) writeFileSync(image, updated);
          execFileSync('git', ['add', '--', ...first]);
          writeFileSync('.fake-restarted', '');
          await new Promise(() => setInterval(() => {}, 1000));
        }
        // The restarted update must find both pictures already restored.
        if (!first.every(image => readFileSync(image).equals(Buffer.from(${JSON.stringify(oldPng)}, 'base64'))) ||
            execFileSync('git', ['status', '--porcelain', '--', ...first], { encoding: 'utf8' })) process.exit(1);
      }
      for (const image of images) writeFileSync(image, updated);
      if (${outcome === 'wrapper extra file'}) writeFileSync('other.txt', 'unexpected');
      if (${outcome === 'wrapper cleanup fails'}) {
        writeFileSync(execFileSync('git', ['rev-parse', '--git-path', 'index.lock'], { encoding: 'utf8' }).trim(), '');
        process.exit(1);
      }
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
  const gates = { ...project.gates, picture_update: 'cd client && node runner.mjs --update-snapshots' };
  await f.store.writeProject({ ...project, checks, ...(outcome === 'wrapper restarted' ? { gates } : {}) });
  await f.store.updateTask(f.task.id, task => ({ ...task, plan: 'Change the overview to a grid.' }));
  const worker = await f.start();
  if (outcome === 'wrapper restarted') {
    const interrupted = await until(async () => {
      const task = await f.store.getTask(f.task.id);
      return task.worktree && existsSync(join(task.worktree, 'client/.fake-restarted')) && task;
    });
    await worker.stop();
    const stopped = await f.store.getTask(interrupted.id);
    assert.equal(stopped.state, 'checking');
    assert.ok(stopped.worktree && stopped.snapshot_update);
    assert.equal(stopped.snapshot_update.state, 'started');
    assert.ok(stopped.snapshot_update.targets?.length);
    assert.deepEqual(f.git('-C', stopped.worktree, 'diff', '--cached', '--name-only').split('\n').sort(), images.slice(0, 2).map(path => 'client/' + path).sort());
    await f.start();
    const ready = await f.state('ready');
    const events = await f.store.readEvents(ready.id);
    assert.ok(events.some(event => event.type === 'recovered'));
    assert.ok(!events.some(event => event.data.to === 'stuck'));
    const invoked = (await readFile(join(ready.worktree, 'client/.fake-invocations'), 'utf8')).trim().split('\n');
    assert.equal(invoked.filter(line => line.includes('--update-snapshots')).length, 2);
    assert.equal(f.git('-C', ready.worktree, 'status', '--porcelain'), '');
    const committed = f.git('-C', ready.worktree, 'diff-tree', '--no-commit-id', '--name-only', '-r', ready.snapshot_update.commit).split('\n');
    assert.deepEqual(committed.sort(), images.map(path => 'client/' + path).sort());
    return;
  }
  if (wrapper) {
    const stopped = await f.state('stuck');
    assert.match(stopped.needs_you_reason, /overview-chromium.png.*Picture update command/);
    await f.store.writeProject({ ...project, checks, gates });
    if (outcome === 'wrapper passes') {
      // Reproduce a pre-setting stop so retry has to recognize the saved check log.
      await f.store.updateTask(stopped.id, task => ({ ...task, needs_you_reason: 'Project check 1 still fails after two fix attempts: 1 new problem.' }));
    }
    if (outcome.startsWith('wrapper interrupted') || outcome === 'wrapper retry note') {
      const paths = images.slice(0, 2).map(image => 'client/' + image);
      for (const path of paths) await writeFile(join(stopped.worktree, path), Buffer.from(newPng, 'base64'));
      f.git('-C', stopped.worktree, 'add', '--', ...paths);
      const fresh = 'client/' + spec + '-snapshots/fresh-chromium-' + process.platform + '.png';
      await mkdir(dirname(join(stopped.worktree, fresh)), { recursive: true });
      await writeFile(join(stopped.worktree, fresh), Buffer.from(newPng, 'base64'));
      const blocked = outcome !== 'wrapper interrupted';
      const extra = join(stopped.worktree, 'owner.txt');
      if (blocked) await writeFile(extra, 'keep this');
      await f.store.updateTask(stopped.id, current => ({ ...current, needs_you_reason: 'Screenshot update stopped: interrupted.',
        snapshot_update: { gate: current.gates!.find(g => g.status === 'failed')!.key, state: 'started', at: new Date().toISOString(),
          head: f.git('-C', stopped.worktree, 'rev-parse', 'HEAD'), folder: 'client', targets: [{ file: spec, project: 'chromium', images: [...images, 'fresh.png'] }] } }));
      const note = outcome === 'wrapper retry note' ? 'Add the owner-requested grid comment.' : undefined;
      assert.ok((await f.store.transition(stopped.id, 'retry', note)).ok);
      if (blocked) {
        const dirty = await f.state('stuck');
        assert.match(dirty.needs_you_reason, /owner\.txt/);
        assert.equal(await readFile(extra, 'utf8'), 'keep this');
        assert.equal(f.git('-C', stopped.worktree, 'status', '--porcelain', '--', ...paths, fresh), '');
        f.git('-C', stopped.worktree, 'clean', '-f', '--', 'owner.txt');
        if (!note) {
          const picture = join(stopped.worktree, paths[0]);
          const ownerPicture = Buffer.from(newPng, 'base64');
          await writeFile(picture, ownerPicture);
          assert.ok((await f.store.transition(stopped.id, 'retry')).ok);
          const blockedAgain = await f.state('stuck');
          assert.ok(blockedAgain.needs_you_reason.includes(paths[0]));
          assert.deepEqual(await readFile(picture), ownerPicture);
          return;
        }
        assert.match(dirty.needs_you_reason, /Your note is saved/);
        assert.ok((await f.store.transition(stopped.id, 'retry')).ok);
      }
      const ready = await f.state('ready');
      assert.ok(ready.snapshot_update.commit);
      assert.ok(!existsSync(join(stopped.worktree, fresh)));
      if (note) assert.match(await readFile(join(stopped.worktree, 'client/screen.css'), 'utf8'), /owner-requested grid/);
      return;
    }
    assert.ok((await f.store.transition(stopped.id, 'retry')).ok);
  }
  const task = await f.state(outcome.endsWith('passes') ? 'ready' : 'stuck');
  if (confirmFails || outcome === 'full check fails') assert.deepEqual(task.snapshot_update.files, []);
  if (outcome === 'wrapper cleanup fails') {
    assert.match(task.needs_you_reason, /Could not restore the task copy.*Commit or discard the changes in the task copy and choose Try again\.$/);
    await rm(resolve(task.worktree, f.git('-C', task.worktree, 'rev-parse', '--git-path', 'index.lock')));
    const picture = join(task.worktree, 'client', images[0]);
    await writeFile(picture, 'owner correction');
    assert.ok((await f.store.transition(task.id, 'retry')).ok);
    const blocked = await f.state('stuck');
    assert.ok(blocked.needs_you_reason.includes('client/' + images[0]));
    assert.equal(await readFile(picture, 'utf8'), 'owner correction');
    return;
  }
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
    const runs = (await f.store.readRuns(task.id)).filter(run => run.step === 'review');
    const prompt = (await f.store.readRunFiles(task.id, runs.at(outcome === 'wrapper passes' ? -3 : -1)!.run)).prompt;
    assert.match(prompt, /Do not use Git for pictures/);
    if (outcome === 'wrapper passes') {
      assert.ok(review.notes.includes('pictures not compared by the reviewer; owner checks them on Changes'));
      assert.match((await f.store.readRunFiles(task.id, runs.at(-2)!.run)).prompt, /Skip picture comparison.*Never return sandbox_blocked for pictures/);
      assert.match((await f.store.readRunFiles(task.id, runs.at(-1)!.run)).prompt, /Review code only\./);
    }
    for (const item of evidence) {
      assert.ok(prompt.includes('Before: ' + join(task.worktree, '.foreman/context/attachments/picture-' + item.before!.replaceAll('/', '-'))));
      assert.ok(prompt.includes('After: ' + join(task.worktree, '.foreman/context/attachments/picture-' + item.after.replaceAll('/', '-'))));
      assert.equal(item.test, titles[images.indexOf(item.path.slice('client/'.length))] ?? titles[1]);
      assert.equal(item.expected, item.path.endsWith('/overview-chromium.png'));
      assert.deepEqual(await f.store.readRunImage(task.id, item.before!), Buffer.from(oldPng, 'base64'));
      assert.deepEqual(await f.store.readRunImage(task.id, item.after), Buffer.from(newPng, 'base64'));
      assert.match(item.key, /^S\d+$/);
    }
  }
  assert.ok(!(await f.store.readRuns(task.id)).some(run => run.fix_round !== undefined));
  if (outcome === 'wrapper passes') {
    const update = task.snapshot_update;
    await writeFile(join(task.worktree, 'owner.txt'), 'keep this');
    await f.store.updateTask(task.id, current => ({ ...current, state: 'stuck', needs_you_reason: 'Screenshot update stopped: interrupted.',
      snapshot_update: { ...update, state: 'started', commit: undefined } }));
    assert.ok((await f.store.transition(task.id, 'retry')).ok);
    const blocked = await f.state('stuck');
    assert.match(blocked.needs_you_reason, /owner\.txt/);
    assert.equal(blocked.snapshot_update.commit, update.commit);
    f.git('-C', task.worktree, 'add', 'owner.txt');
    f.git('-C', task.worktree, 'commit', '-qm', 'Save owner changes');
    assert.ok((await f.store.transition(task.id, 'retry')).ok);
    const recovered = await f.state('ready');
    assert.equal(recovered.snapshot_update.commit, update.commit);
    assert.deepEqual(recovered.snapshot_update.files.map((file: Screenshot) => file.path), update.files.map((file: Screenshot) => file.path));
  }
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
