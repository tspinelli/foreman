import { existsSync } from 'node:fs';
import { atomicWrite, textFile } from '../core/files.ts';
import { nodeRestartMessage, nodeRuntimeChanges, replacementNode } from '../core/node-runtime.ts';
import type { ForemanStore } from '../core/store.ts';
import { ForemanError } from '../core/types.ts';
import type { SelfUpdate } from './self-update.ts';

export function nodeHealth(store: ForemanStore, update: SelfUpdate, host: {
  changed(): void; reserve(): Promise<boolean>; busy(): boolean; release(): void;
}) {
  let message: string | undefined, attempting = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const historyPath = () => store.path('node-restarts.json');
  const history = async (): Promise<{ at: string; text: string }[]> => JSON.parse(await textFile(await historyPath(), '[]'));

  function sample() {
    const removed = !existsSync(process.execPath);
    if (removed === Boolean(message)) return;
    const node = removed ? replacementNode() : undefined;
    const versions = node ? ` (${process.versions.node} → ${node.version})` : ` (${process.versions.node})`;
    message = removed ? 'Node was upgraded while Foreman was running' + versions + '. ' + nodeRestartMessage : undefined;
    host.changed();
  }

  async function restart(manual: boolean) {
    if (attempting) return false;
    attempting = true;
    let reserved = false, exiting = false;
    try {
      if (!manual && !await update.options.launchd?.()) return false;
      if (host.busy()) return false;
      const node = replacementNode();
      if (!node || !update.options.reexec || !update.options.exit) {
        if (manual) throw new ForemanError('Start Foreman again with Node 26 or newer from Terminal.', 409);
        return false;
      }
      reserved = await host.reserve();
      if (!reserved || host.busy()) return false;
      const rows = await history();
      if (host.busy()) return false;
      rows.unshift({ at: new Date().toISOString(), text: `Foreman restarted${manual ? '' : ' automatically'} after Node was upgraded (${process.versions.node} → ${node.version}).` });
      await atomicWrite(await historyPath(), JSON.stringify(rows.slice(0, 30)));
      update.options.exit(true, node.path);
      exiting = true;
      return true;
    } finally {
      if (reserved && !exiting) host.release();
      attempting = false;
    }
  }

  const tick = () => {
    sample();
    if (message) void restart(false).catch(error => store.changes.emit('warning', String(error)));
  };
  return {
    message: () => message,
    history,
    async restart() {
      if (!await restart(true)) throw new ForemanError('Wait until Foreman finishes its running work, then choose Restart again.', 409);
      return update.view();
    },
    start() {
      nodeRuntimeChanges.on('removed', sample);
      tick();
      timer = setInterval(tick, 30_000);
      timer.unref();
    },
    stop() { clearInterval(timer); nodeRuntimeChanges.off('removed', sample); },
  };
}
