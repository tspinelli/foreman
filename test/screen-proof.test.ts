import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ForemanStore } from '../src/core/store.ts';
import type { Project, Task } from '../src/core/types.ts';
import { screenProofDeviceRequired, validateProjectInput } from '../src/core/validation.ts';
import { codeResult } from '../src/worker/change-report.ts';
import { runProcess } from '../src/worker/runner.ts';
import { runScreenProof } from '../src/worker/screen-proof.ts';
import { reserveSimulatorTry, simulatorInUse } from '../src/worker/try-simulator.ts';

const udid = '39470E8A-1142-4EE7-8990-30EE77AA4E74';
const yaml = 'appId: app.example\n---\n- assertVisible: Menu\n- takeScreenshot: screen-proof\n';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aTCYAAAAASUVORK5CYII=';
type Services = NonNullable<Parameters<typeof runScreenProof>[4]>;

async function fixture(t: TestContext, version = '2.12.0') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'foreman-screen-proof-')));
  const store = await ForemanStore.open(join(root, 'data'), { watch: false, cache: join(root, 'cache') });
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const before = join(root, 'base copy'), after = join(root, 'task copy');
  await mkdir(join(before, '.maestro'), { recursive: true });
  await mkdir(join(after, '.maestro'), { recursive: true });
  const fake = join(root, 'fake maestro.mjs');
  await writeFile(fake, `
    import assert from 'node:assert/strict';
    import { readFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    const args = process.argv.slice(2);
    if (args[0] === '--version') console.log(${JSON.stringify(version)});
    else if (args[0] === 'test' && args[1] === '--help') console.log('--udid <device> --test-output-dir <path>');
    else {
      const [test, deviceFlag, device, flow, outputFlag, out] = args;
      assert.deepEqual([test, deviceFlag, device, outputFlag], ['test', '--udid', ${JSON.stringify(udid)}, '--test-output-dir']);
      assert.equal(process.cwd(), out);
      assert.equal(readFileSync(flow, 'utf8'), ${JSON.stringify(yaml.trim())});
      writeFileSync(join(out, 'screen-proof.png'), Buffer.from(${JSON.stringify(png)}, 'base64'));
      console.log('Captured', device, flow);
    }
  `);
  const project: Project = { id: 'trial', name: 'Trial', repo: root, subdir: '', setup: '', rules: '', checks: [], agent: 'codex',
    try: [{ name: 'iPhone Simulator', full: 'npx expo run:ios', fast: 'npx expo start --dev-client' }],
    screen_proof: { enabled: true, command: `"${process.execPath}" "${fake}" test --udid {device} {flow} --test-output-dir {out}` } };
  await store.writeProject(project);
  const task = await store.createTask(project.id, { title: 'Fix again: Menu', request: 'This came back after trial-0001 (Menu)' }, t => ({
    ...t, base: 'before-commit', worktree: after, worker: { epoch: 'test', spent_ms: 0, tokens: 0,
      result: codeResult({ summary: 'Not verified on a device or simulator', how_to_test: '', check_steps: ['Open the menu.'], watch_for: [], screen_proof_flow: yaml }) },
  }));
  const reached: string[] = [];
  const services: Omit<Services, 'run'> = {
    simulator: async () => ({ installed: 'development', device: { udid, name: 'iPhone Simulator', dataPath: '', state: 'Shutdown' },
      scheme: 'exp+demo', bundle: 'app.example', identity: undefined }),
    native: async () => undefined,
    nonce: () => '00000000-0000-4000-8000-000000000001',
    slot: async (_store, _project, _id, _signal, work) => work(Object.assign(async () => {}, { token: 'test' })),
    base: async (_store, _project, input, _scratch, _signal, visit) => {
      assert.equal(input.base, 'before-commit');
      return visit(before);
    },
    metro: async ({ device }, command, cwd, signal, _slot, log, visit) => {
      assert.equal(device.udid, udid);
      assert.match(command, /expo start/);
      reached.push(cwd);
      log('Metro served the bundle\n');
      return visit(signal);
    },
  };
  const run = (input: Project = project, change: Task = task) =>
    runScreenProof(store, input, change, new AbortController().signal, { run: runProcess, ...services });
  return { root, store, project, task, before, after, reached, run, services };
}

test('screen proof captures both copies on the resolved simulator and saves screenshots and logs', async t => {
  const { run, store, task, before, after, reached } = await fixture(t);
  const result = await run();
  assert.equal(result?.device, 'iPhone Simulator');
  assert.deepEqual(reached, [before, after]);
  for (const side of ['before', 'after'] as const) {
    assert.equal(result?.[side], `screen-proof-${side}.png`);
    assert.equal((await store.readAttachment(task.id, result[side]!)).toString('base64'), png);
    assert.match(await store.readRunLog(task.id, `0/screen-proof-${side}.log`), new RegExp(udid));
  }
  assert.deepEqual(await readdir(join(before, '.maestro')), []);
  assert.deepEqual(await readdir(join(after, '.maestro')), []);

  // An existing flow is run in place on each copy.
  const path = '.maestro/menu.yaml';
  await Promise.all([before, after].map(cwd => writeFile(join(cwd, path), yaml.trim())));
  const existing = { ...task, worker: { ...task.worker!, result: { ...task.worker!.result!, screen_proof_flow: path } } };
  const existingResult = await run(undefined, existing);
  assert.equal(existingResult?.after, 'screen-proof-after.png');
  assert.equal(await readFile(join(before, path), 'utf8'), yaml.trim());
  assert.equal(await readFile(join(after, path), 'utf8'), yaml.trim());
  assert.equal(result?.reason, undefined);
  assert.equal(existingResult?.reason, undefined);
});

test('screen proof explains an outdated Maestro and skips Metro', async t => {
  const { run, reached } = await fixture(t, '2.11.1');
  assert.match((await run())?.reason ?? '', /Maestro 2\.11\.1 is too old\. Update Maestro to 2\.12 or later/);
  assert.deepEqual(reached, []);
});

test('screen proof requires a simulator selector and checks runtime flags', async t => {
  const { run, project, reached } = await fixture(t);
  const setting = project.screen_proof!;
  const unsafe = { ...project, screen_proof: { ...setting, command: setting.command.replace('--udid {device} ', '') } };
  assert.throws(() => validateProjectInput(unsafe), { message: screenProofDeviceRequired });
  assert.equal((await run(unsafe))?.reason, screenProofDeviceRequired);
  const unknown = { ...project, screen_proof: { ...setting, command: setting.command.replace('--test-output-dir', '--unknown-output') } };
  assert.match((await run(unknown))?.reason ?? '', /does not list --unknown-output/);
  assert.deepEqual(reached, []);
});

test('screen proof leaves an existing file at the temporary flow name untouched', async t => {
  const { before, run, task, reached } = await fixture(t);
  const file = join(before, '.maestro', `.foreman-screen-proof-${task.id}-00000000-0000-4000-8000-000000000001.yaml`);
  const bytes = Buffer.from('This existing project file belongs to the owner.\n');
  await writeFile(file, bytes);
  assert.match((await run())?.reason ?? '', /already exists/);
  assert.deepEqual(await readFile(file), bytes);
  assert.deepEqual(reached, []);
});

test('screen proof propagates task cancellation and reports a Try it interruption', async t => {
  const { store, project, task, services } = await fixture(t);
  const run = (signal: AbortSignal, interrupt: () => void) => runScreenProof(store, project, task, signal, {
    ...services, run: runProcess,
    metro: async (_target, _command, _cwd, captureSignal) => {
      interrupt();
      captureSignal.throwIfAborted();
      assert.fail('Expected the capture to be interrupted.');
    },
  });
  const stop = new AbortController();
  const reason = new Error('Foreman stopped.');
  await assert.rejects(run(stop.signal, () => stop.abort(reason)), error => error === reason);

  let tryStart: ReturnType<typeof reserveSimulatorTry> | undefined;
  try {
    const result = await run(new AbortController().signal, () => { tryStart = reserveSimulatorTry(); });
    assert.equal(result?.reason, `Could not capture the original code: ${simulatorInUse}`);
  } finally { tryStart?.release(); }
});
