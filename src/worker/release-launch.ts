import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setupSource } from '../core/repositories.ts';
import type { Project } from '../core/types.ts';
import { launchTargets, pickLaunchTarget } from './launch-check.ts';
import { resolveCommand } from './try-simulator.ts';

export const quote = (value: string, force = false) => !force && /^[\w./=+-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\"'\"'") + "'";
export const unquote = (word: string) => word.replace(/'([^']*)'|"([^"]*)"/g, (_, single, double) => single ?? double);
export const shellWord = /(?:^|\s+)((?:'[^']*'|"[^"\\`$]*"|[^\s'"\\;&|<>()`$])+)(?=\s|$)/g;

export function option(args: string[], name: string) {
  const flag = new RegExp(`^--?${name}(?:=|$)`);
  const index = args.findIndex(arg => flag.test(arg));
  if (index < 0) return;
  const value = args[index].includes('=') ? args[index].replace(flag, '') : args[index + 1];
  if (value && !value.startsWith('-')) return value;
}

export async function releaseLaunchBuild(project: Project, cwd: string) {
  if (project.release_launch_command?.trim()) return { command: project.release_launch_command, source: 'setting' as const };
  const targets = await launchTargets(project, cwd);
  if (!targets.length) return { reason: 'This project has no app Try it target.', no_app: true };
  const name = await pickLaunchTarget(project, cwd, targets);
  const target = targets.find(target => target.name === name);
  let command = target ? await resolveCommand(target.full, cwd) : '';
  if (!target) {
    for (const candidate of targets.filter(item => /(?:^|[\s'"])just [\w-]+/.test(item.full))) {
      const recipe = await resolveCommand(candidate.full, cwd);
      if (/(?:^|\s)--?configuration[\s=]+['"]?Release[\w.-]*(?=$|[\s'"])/.test(recipe)) { command = recipe; break; }
    }
  }
  if (!command) return { reason: 'No app Try it target names a Release configuration.' };
  const script = command.match(/^npm\s+run\s+([\w:-]+)(?=\s|$)/)?.[1];
  if (script) {
    let value: unknown;
    try { value = JSON.parse(await setupSource(cwd, 'package.json'))?.scripts?.[script]; } catch { /* Report the missing script below. */ }
    if (typeof value !== 'string') return { reason: `The npm script ${script} could not be read from package.json.` };
    command = value.trim();
  }

  // Read literal words only. Shell expressions need an explicit build command.
  if (/[\r\n]/.test(command) || command.replace(shellWord, '').trim()) return { reason: 'The release command uses shell syntax Foreman cannot read.' };
  const words = [...command.matchAll(shellWord)].map(match => match[1]);
  const env: string[] = [];
  while (/^[A-Za-z_]\w*=/.test(words[0] ?? '')) {
    const assignment = words.shift()!;
    const equals = assignment.indexOf('=');
    env.push(assignment.slice(0, equals + 1) + quote(unquote(assignment.slice(equals + 1))));
  }
  const args = words.map(unquote), scheme = option(args, 'scheme'), config = option(args, 'configuration');
  if (!scheme) return { reason: 'The release command does not name an Xcode scheme.' };
  if (!config || !/^Release[\w.-]*$/.test(config)) return { reason: 'The release command does not name a Release configuration.' };

  const ios = join(cwd, 'ios');
  const entries = (await lstat(ios).catch(() => undefined))?.isDirectory()
    ? await readdir(ios, { withFileTypes: true }).catch(() => []) : [];
  const workspaces = entries.filter(entry => entry.isDirectory() && entry.name.endsWith('.xcworkspace'));
  if (!workspaces.length) return { reason: 'No Xcode workspace was found in the ios folder.' };
  if (workspaces.length > 1) return { reason: 'More than one Xcode workspace was found in the ios folder.' };
  const workspace = quote(join('ios', workspaces[0].name));
  return {
    command: [...env, `xcodebuild -workspace ${workspace} -scheme ${quote(scheme)} -configuration ${config}`,
      "-sdk iphonesimulator -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build"].join(' '),
    source: 'detected' as const,
  };
}
