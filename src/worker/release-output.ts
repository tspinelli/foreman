import { spawn } from 'node:child_process';
import { stripVTControlCharacters } from 'node:util';
import { atomicWrite, shellQuote } from '../core/files.ts';
import { releaseOutputStage } from './release-stages.ts';

export function observedCommand(command: string, marker: string) {
  return 'exec ' + [process.execPath, import.meta.filename, marker, command].map(shellQuote).join(' ');
}

if (import.meta.main) {
  // Stay in the held command's process group so a board restart cannot close the
  // build's output pipes. Only the handoff marker needs to survive the reader.
  const [, , marker, command] = process.argv;
  const child = spawn('/bin/sh', ['-c', command], { stdio: ['inherit', 'pipe', 'pipe'] });
  let tail = '', handedOff = false;
  function resume() { child.stdout.resume(); child.stderr.resume(); }
  process.stdout.on('error', resume);
  process.stdout.on('drain', resume);
  function forward(chunk: string) {
    if (!handedOff) {
      const stage = releaseOutputStage(stripVTControlCharacters(tail + chunk));
      tail = (tail + chunk).slice(-512);
      if (stage >= 2) {
        handedOff = true;
        void atomicWrite(marker, process.env.FOREMAN_COMMAND_ID + ' ' + stage).catch(() => {});
      }
    }
    if (!process.stdout.destroyed && !process.stdout.write(chunk)) {
      child.stdout.pause(); child.stderr.pause();
    }
  }
  child.stdout.setEncoding('utf8').on('data', forward);
  child.stderr.setEncoding('utf8').on('data', forward);
  child.on('close', code => { process.exitCode = code ?? 1; });
}
