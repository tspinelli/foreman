import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, readdir, rm, unlink, lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { parseAllDocuments } from 'yaml';
import { atomicWrite, missing, safePath } from '../core/files.ts';
import { tryPort } from '../core/repositories.ts';
import { looksSecret } from '../core/secrets.ts';
import { shareFiles } from '../core/shared.ts';
import type { ForemanStore } from '../core/store.ts';
import type { Project, Task } from '../core/types.ts';
import { fileList, screenProofDeviceRequired } from '../core/validation.ts';
import { buildGatePatterns, nativeChange } from './build-copy.ts';
import { acquireBuildSlot, type BuildRelease } from './build-queue.ts';
import { removeCopy, temporaryCopy } from './cleanup.ts';
import { isFixAgain } from './fix-again.ts';
import { git, workdir } from './git.ts';
import { buildDirectory, prepareCopy } from './preparation.ts';
import { guardReferences } from './references.ts';
import type { CleanupOptions } from './process-cleanup.ts';
import { runProcess, subscriptionEnvironment } from './runner.ts';
import { bundleWaitMs, confirmTaskBundle, expoCommand, simulatorInUse, simulatorTarget, withSimulatorProof } from './try-simulator.ts';

type Proof = NonNullable<Task['screen_proof']>;
type Simulator = Parameters<typeof confirmTaskBundle>[0];
const verificationLabel = 'Not verified on a device or simulator';
const flowLimit = 32 * 1024;
const firstLine = (error: unknown) => stripVTControlCharacters(error instanceof Error ? error.message : String(error)).trim().split(/[\r\n]/, 1)[0].slice(0, 350);

function commandWords(command: string) {
  const words = command.trim().match(/"[^"]*"|'[^']*'|[^\s"']+/g) ?? [];
  if (/[^\S \t]/.test(command) || words.join('').replace(/\s/g, '') !== command.replace(/\s/g, '')) {
    throw new Error('Enter one screen proof command in Project settings. Put paths with spaces in quotes.');
  }
  return words.map(word => word.replace(/^(['"])(.*)\1$/, '$2'));
}

async function checkMaestro(command: string, cwd: string, signal: AbortSignal, run: typeof runProcess) {
  if (!command.includes('{device}')) throw new Error(screenProofDeviceRequired);
  const [program, ...args] = commandWords(command);
  const test = args.indexOf('test');
  if (!program || test < 0 || !args.includes('{flow}') || !args.some(arg => arg === '{out}' || arg.endsWith('={out}'))) {
    throw new Error('Use a Maestro test command with {flow} for the steps file and {out} for the screenshots folder.');
  }
  const selectors = args.filter(arg => /^--(?:device|udid)(?:=|$)/.test(arg));
  if (selectors.length !== 1 || !args.some((arg, index) => /^--(?:device|udid)=\{device\}$/.test(arg)
      || /^--(?:device|udid)$/.test(arg) && args[index + 1] === '{device}')) throw new Error(screenProofDeviceRequired);

  const tool = program.startsWith('~/') ? join(homedir(), program.slice(2)) : program;
  const installed = join(homedir(), '.maestro', 'bin', 'maestro');
  const executable = tool === 'maestro' && (await lstat(installed).catch(() => undefined)) ? installed : tool;
  const prefix = args.slice(0, test).filter((arg, index, before) => !selectors.includes(arg) && !(arg === '{device}' && selectors.includes(before[index - 1])));
  const probe = (args: string[]) => run(executable, [...prefix, ...args], { cwd, signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) });
  const version = await probe(['--version']).catch(() => undefined);
  signal.throwIfAborted();
  const found = stripVTControlCharacters(version?.output ?? '').match(/^\s*(?:Maestro(?: CLI)?[ :]*)?v?(\d+)\.(\d+)(?:\.\d+)?(?:[-+][\w.-]+)?\s*$/mi);
  if (version?.exit !== 0 || !found) throw new Error('Foreman could not check the Maestro version. Install Maestro 2.12 or later and check the command in Project settings.');
  if (+found[1] < 2 || +found[1] === 2 && +found[2] < 12) throw new Error(`Maestro ${found[0].trim()} is too old. Update Maestro to 2.12 or later.`);
  const help = await probe(['test', '--help']).catch(() => undefined);
  signal.throwIfAborted();
  if (!help || help.exit) throw new Error('Foreman could not read Maestro test help. Check the command in Project settings.');
  const known = new Set(stripVTControlCharacters(help.output).match(/--[\w-]+/g));
  for (const arg of args) {
    const flag = arg.match(/^--[\w-]+/)?.[0];
    if (/^-[^-]/.test(arg)) throw new Error('Use the long form for each option in the screen proof command.');
    if (flag && !known.has(flag)) throw new Error(`Maestro test does not list ${flag}. Fix the command in Project settings.`);
    if (flag?.startsWith('--shard')) throw new Error('Use one simulator in the screen proof command. Remove the shard option in Project settings.');
  }
  return { executable, args };
}

function checkFlow(yaml: string, appId: string) {
  if (Buffer.byteLength(yaml) > flowLimit || yaml.includes('${')) throw new Error('Use a short Maestro flow with literal values.');
  const docs = parseAllDocuments(yaml);
  if (docs.length !== 2 || docs.some(doc => doc.errors.length)) throw new Error('The Maestro steps file needs an app ID and a list of steps.');
  const [config, steps] = docs.map(doc => doc.toJS({ maxAliasCount: 0 }));
  if (!config || config.appId !== appId || config.onFlowStart || config.onFlowComplete || !Array.isArray(steps)) {
    throw new Error('Use a Maestro flow for the installed app with no startup or shutdown steps.');
  }
  const navigation = new Set(['tapOn', 'doubleTapOn', 'scroll', 'scrollUntilVisible', 'swipe', 'assertVisible',
    'assertNotVisible', 'extendedWaitUntil', 'waitForAnimationToEnd', 'hideKeyboard', 'inputText', 'eraseText', 'takeScreenshot']);
  for (const step of steps) {
    const keys = typeof step === 'string' ? [step] : step && typeof step === 'object' ? Object.keys(step) : [];
    if (keys.length !== 1 || !navigation.has(keys[0]) || keys[0] === 'takeScreenshot' && step.takeScreenshot !== 'screen-proof') {
      throw new Error('Use navigation and wait steps followed by takeScreenshot: screen-proof. Leave the app open and keep its state.');
    }
  }
  if (steps.at(-1)?.takeScreenshot !== 'screen-proof') throw new Error('End the Maestro flow with takeScreenshot: screen-proof.');
}

async function withFlow<T>(cwd: string, path: string | undefined, yaml: string, taskId: string, nonce: string, run: (file: string) => Promise<T>) {
  if (path) return run(await safePath(cwd, ...path.split('/')));
  const directory = await safePath(cwd, '.maestro');
  await mkdir(directory, { recursive: true });
  const file = join(directory, `.foreman-screen-proof-${taskId}-${nonce}.yaml`);
  const handle = await open(file, 'wx').catch(error => {
    if (error.code === 'EEXIST') throw new Error('A temporary Maestro steps file already exists. Foreman left it in place.');
    throw error;
  });
  try {
    try { await handle.writeFile(yaml); } finally { await handle.close(); }
    return await run(file);
  } finally { await unlink(file); }
}

async function withBaseCopy<T>(store: ForemanStore, project: Project, task: Task, scratch: string, signal: AbortSignal, visit: (tree: string) => Promise<T>) {
  const tree = await temporaryCopy(store, project, 'screen-proof');
  try {
    await git(project.repo, ['worktree', 'add', '--detach', tree, task.base!], signal);
    await prepareCopy(store, project, tree, { base: task.base, signal, slotHeld: true, pageCheckState: join(scratch, 'preparation') });
    await shareFiles(project, tree, undefined, false, store);
    return await visit(tree);
  } finally { await removeCopy(store, project, { worktree: tree, force: true }); }
}

async function withMetro<T>(target: { device: Simulator['device']; scheme: string }, fast: string, cwd: string, signal: AbortSignal,
  slot: BuildRelease, log: (text: string) => void, visit: (signal: AbortSignal) => Promise<T>, cleanup: CleanupOptions) {
  const port = await tryPort();
  if (port === 4317) throw new Error('Metro needs a spare port.');
  const stop = new AbortController();
  const metroSignal = AbortSignal.any([signal, stop.signal]);
  let output = '';
  const capture = (chunk: string) => { output = (output + chunk).slice(-65536); log(chunk); };
  const metro = runProcess('/bin/sh', ['-c', fast + ' --port ' + port], {
    cleanup,
    cwd, slot, signal: metroSignal, env: { ...subscriptionEnvironment(), CI: '1' }, stdout: capture, stderr: capture,
  }).then(() => stop.abort(new Error('Metro stopped before the screenshot was taken.')), error => stop.abort(error));
  const ready = AbortSignal.any([metroSignal, AbortSignal.timeout(bundleWaitMs)]);
  try {
    await confirmTaskBundle({ ...target, port }, ready, () => { output = ''; }, () => output).catch(error => {
      if (ready.reason?.name === 'TimeoutError' && !metroSignal.aborted) throw new Error('Metro did not load the app within 180 seconds.');
      throw error;
    });
    return await visit(metroSignal);
  } finally { stop.abort(); await metro; }
}

async function screenshot(out: string) {
  const entries = await readdir(out, { recursive: true, withFileTypes: true });
  const images = entries.filter(entry => entry.isFile() && entry.name.endsWith('.png'));
  const image = images.find(entry => entry.name === 'screen-proof.png' && entry.parentPath === out)
    ?? (images.filter(entry => entry.name === 'screen-proof.png').length === 1 ? images.find(entry => entry.name === 'screen-proof.png') : undefined)
    ?? (images.length === 1 ? images[0] : undefined);
  if (!image) throw new Error('The flow did not leave a single screenshot named screen-proof.png.');
  const file = join(image.parentPath, image.name);
  if ((await lstat(file)).size > 10 * 1024 * 1024) throw new Error('The screenshot is larger than 10 MB.');
  return readFile(file);
}

async function withProofSlot<T>(store: ForemanStore, project: Project, taskId: string, signal: AbortSignal, work: (slot: BuildRelease) => Promise<T>) {
  const release = await acquireBuildSlot(taskId, signal, undefined, {
    shadow: { store, project: project.id, kind: 'test' },
    label: 'Simulator screen proof for ' + taskId, kind: 'task-check', resource: await buildDirectory(store, project),
  });
  try { return await work(release); }
  finally { await release(); }
}

const production = { run: runProcess, simulator: simulatorTarget, metro: withMetro, base: withBaseCopy, slot: withProofSlot, native: nativeChange, nonce: randomUUID };

export async function runScreenProof(store: ForemanStore, project: Project, task: Task, signal: AbortSignal, services = production): Promise<Proof | undefined> {
  if (!task.worker?.result?.summary.startsWith(verificationLabel)) return;
  const proof: Proof = { at: new Date().toISOString() };
  try {
    if (!isFixAgain(task, await store.readEvents(task.id))) return;
    const setting = project.screen_proof;
    if (!setting?.enabled) throw new Error('Screen proof is off. Turn it on in Project settings to capture this kind of fix.');
    const flow = task.worker.result.screen_proof_flow;
    if (!flow) throw new Error('The coding result did not include Maestro steps to reach the screen.');
    if (!task.base || !task.worktree) throw new Error('Foreman needs both the original code and the task copy.');
    const cwd = await workdir(task.worktree, project.subdir);
    const command = await checkMaestro(setting.command, dirname(await store.taskFile(task.id)), signal, services.run);
    const targets = (project.try ?? []).filter(target => target.fast && !target.full.includes('{device}'));
    const chooseTarget = async () => {
      for (const target of targets) {
        const resolved = await services.simulator(target, cwd);
        if (resolved?.installed === 'development' && resolved.device?.udid && resolved.scheme && resolved.bundle && await expoCommand(target.fast!, cwd)) {
          return { target, device: resolved.device, scheme: resolved.scheme, bundle: resolved.bundle };
        }
      }
      throw new Error('No simulator Try it target has a development build installed. Use Try it to install one first.');
    };
    const { target, device, scheme, bundle } = await chooseTarget();
    proof.device = device.name; proof.target = target.name;
    if (await services.native(project, task, cwd, [...buildGatePatterns, ...(target.native ?? [])], signal)) {
      throw new Error('This task changes native files. Build it with Try it before checking the screen.');
    }
    const path = flow.startsWith('.maestro/') && !flow.includes('\n') ? flow : undefined;
    if (path && (!fileList([path]) || looksSecret(path) || !/\.ya?ml$/i.test(path))) throw new Error('Choose a YAML file inside .maestro or return the steps as YAML.');
    const readFlow = async (cwd: string) => {
      const file = await safePath(cwd, ...path!.split('/'));
      const info = await lstat(file).catch(error => { if (!missing(error)) throw error; });
      if (!info?.isFile() || info.size > flowLimit) throw new Error('Use a short .maestro flow present on both copies, or include the steps as YAML.');
      return readFile(file, 'utf8');
    };
    const yaml = path ? await readFlow(cwd) : flow;
    checkFlow(yaml, bundle);
    const taskDir = dirname(await store.taskFile(task.id));
    const receipt = (await store.readRuns(task.id)).at(-1)?.run ?? 0;
    const logs = await safePath(taskDir, 'runs', String(receipt));
    const reservation = AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]);
    await services.slot(store, project, task.id, reservation, slot =>
      withSimulatorProof(signal, async signal => {
        if ((await store.listTasks()).some(t => t.trying?.running && !t.trying.testCopy && !t.trying.devices)) throw new Error(simulatorInUse);
        const root = await store.path('cache', 'screen-proof');
        await mkdir(root, { recursive: true });
        const scratch = await mkdtemp(join(root, 'run-'));
        try {
          await atomicWrite(await safePath(taskDir, 'screen-proof.yaml'), yaml);
          const capture = async (side: 'before' | 'after', projectDir: string) => {
            const name = side === 'before' ? 'the original code' : 'the task copy';
            let log = '';
            const add = (chunk: string) => { log = (log + chunk).slice(-262144); };
            const cleanup = { store, root: projectDir, log: (line: string) =>
              store.appendEvent(task.id, { t: new Date().toISOString(), type: 'process-cleanup', text: line, data: {} }) };
            try {
              signal.throwIfAborted();
              if (path && await readFlow(projectDir) !== yaml) throw new Error('The saved flow differs between copies. Include the same steps as YAML instead.');
              const fast = await expoCommand(target.fast!, projectDir);
              if (!fast) throw new Error('The simulator Try it target needs an Expo fast command.');
              const out = join(scratch, side);
              await mkdir(out);
              const simulator = side === 'before' ? device : { ...device, state: 'Booted' };
              return await withFlow(projectDir, path, yaml, task.id, services.nonce(), file =>
                guardReferences(project, () => services.metro({ device: simulator, scheme }, fast, projectDir, signal, slot, add, async signal => {
                  const substitutions = { '{device}': device.udid, '{flow}': file, '{out}': out };
                  const args = command.args.map(word => word.replace(/\{(?:device|flow|out)\}/g, match => substitutions[match as keyof typeof substitutions]));
                  const runSignal = AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]);
                  const result = await services.run(command.executable, args, { cwd: out, signal: runSignal, stdout: add, stderr: add, cleanup: { ...cleanup, root: out } });
                  signal.throwIfAborted();
                  if (runSignal.aborted) throw new Error('The Maestro flow exceeded 10 minutes.');
                  if (result.exit) {
                    const error = result.output.split(/[\r\n]/).find(line => /error|failed|exception/i.test(line)) || result.output;
                    throw new Error('The Maestro flow failed: ' + (firstLine(error) || `exit ${result.exit}`));
                  }
                  return screenshot(out);
                }, cleanup)));
            } catch (error) {
              add('\n' + firstLine(error) + '\n');
              throw new Error(`Could not capture ${name}: ${firstLine(error)}`);
            } finally { await atomicWrite(join(logs, `screen-proof-${side}.log`), log); }
          };
          const before = await services.base(store, project, task, scratch, signal, async tree => capture('before', await workdir(tree, project.subdir)));
          const after = await capture('after', cwd);
          signal.throwIfAborted();
          for (const [side, bytes] of [['before', before], ['after', after]] as const) {
            const name = `screen-proof-${side}.png`;
            await store.writeAttachment(task.id, { name, base64: bytes.toString('base64') });
            proof[side] = name;
          }
        } finally {
          await rm(scratch, { recursive: true, force: true }).catch(error => {
            proof.reason = 'Foreman could not remove the temporary screenshot folder. ' + firstLine(error);
          });
        }
      }));
  } catch (error) {
    signal.throwIfAborted();
    proof.reason = firstLine(error) || 'The screenshot run stopped.';
  }
  return proof;
}
