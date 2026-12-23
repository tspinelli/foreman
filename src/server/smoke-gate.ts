import { machineBusyCause, overloaded, readMachine } from '../worker/machine.ts';

export async function macBusy() { return machineBusyCause(await readMachine(true)); }
export async function smokeTimeoutUnderLoad() {
  const machine = await readMachine(true);
  return overloaded(machine) || (machine.cpuPercent === undefined && machine.load[0] >= machine.cores);
}
export const waitingForMac = 'Waiting for the Mac to calm down before checking the new version.';
const retryLimit = 3;
const retryExhausted = `Foreman could not check the new version after ${retryLimit} tries because the Mac stayed busy. The update is waiting. Press Update now to try again.`;
export function oldCopyTimeout(error?: string) { return error === 'Preparing the Foreman smoke check copy exceeded 45 seconds.'; }

export class SmokeRetry {
  #commit?: string;
  #tries = 0;
  #manual = false;
  #timer?: ReturnType<typeof setTimeout>;
  #stopped = false;
  get manual() { return this.#manual; }
  get exhausted() { return this.#tries >= retryLimit; }
  get stopped() { return this.#stopped; }
  get message() {
    return this.exhausted ? retryExhausted : 'Foreman could not finish checking the new version. It will try again when the Mac is calm.';
  }

  begin(commit: string, manual: boolean) {
    if (manual || this.#commit !== commit) this.reset(commit, manual);
  }
  notRun() {
    if (!this.exhausted) this.#tries++;
    return this.message;
  }
  schedule(check: () => void) {
    if (this.#timer || this.exhausted || this.#stopped) return;
    this.#timer = setTimeout(() => { this.#timer = undefined; check(); }, 60000).unref();
  }
  reset(commit?: string, manual = false) {
    this.clear();
    this.#commit = commit;
    this.#manual = manual;
    this.#tries = 0;
  }
  clear() { clearTimeout(this.#timer); this.#timer = undefined; }
  stop() { this.clear(); this.#stopped = true; }
}
