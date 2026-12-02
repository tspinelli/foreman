import { spawn } from 'node:child_process';

type Spawner = typeof spawn;
const sources = new Set<string>();
let spawner: Spawner | undefined;
let assertion: ReturnType<Spawner> | undefined;
let stopping = false;

export function setKeepAwakeSpawner(next?: Spawner) {
  spawner = next;
}

export function enableKeepAwake() {
  if (process.platform === 'darwin') setKeepAwakeSpawner(spawn);
}

export function wantAwake(source: string, on: boolean) {
  if (on) sources.add(source);
  else sources.delete(source);
  reconcile();
}

function reconcile() {
  if (!sources.size) {
    if (assertion && !stopping) {
      stopping = true;
      assertion.kill();
    }
  } else if (!assertion && spawner) {
    const child = assertion = spawner('/usr/bin/caffeinate', ['-i', '-m', '-s', '-w', String(process.pid)], { stdio: 'ignore' });
    const ended = () => {
      if (assertion !== child) return;
      assertion = undefined;
      const restart = stopping && sources.size > 0;
      stopping = false;
      if (restart) reconcile();
    };
    child.once('exit', ended);
    child.on('error', () => {
      if (child.pid === undefined) ended();
    });
  }
}
