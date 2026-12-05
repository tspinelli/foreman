import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { shellQuote } from '../core/files.ts';
import { setupSource } from '../core/repositories.ts';
import type { Project } from '../core/types.ts';

export async function pictureUpdateCommand({ repo, subdir = '' }: Pick<Project, 'repo' | 'subdir'>) {
  const entries = await readdir(join(repo, subdir), { withFileTypes: true }).catch(() => undefined);
  if (!entries) return;
  const folders = entries.filter(entry => entry.isDirectory() && entry.name !== 'node_modules' &&
    /^\w[\w.-]*$/.test(entry.name)).map(entry => entry.name);
  let command: string | undefined;
  for (const folder of ['', ...folders]) {
    const source = await setupSource(repo, join(subdir, folder, 'package.json'));
    if (!source) continue;
    let scripts;
    try { scripts = JSON.parse(source)?.scripts; } catch { continue; }
    for (const [name, script] of Object.entries(scripts ?? {})) {
      if (typeof script !== 'string' || !/(?:^|\s)(?:--update-snapshots(?:=(?:all|changed|missing))?|--updateSnapshot|-u)(?=\s|$)/.test(script) ||
          /\bunit\b/i.test(name + ' ' + script)) continue;
      // Only a script named for visual tests, or Playwright's --update-snapshots run about pictures, counts; unit-snapshot updates never do.
      // Whole words only, so names like "visualization" stay unclear and get the general wording.
      if (!/(?:^|[^a-z])visual(?![a-z])/i.test(name) && !(/(?:^|\s)--update-snapshots\b/.test(script) &&
          /(?:^|[^a-z])(?:visual|screenshots?|pictures?|baselines?)(?![a-z])/i.test(name + ' ' + script))) continue;
      if (command) return;
      const argument = /^[\w.:-]+$/.test(name) ? name : shellQuote(name);
      command = (folder ? 'cd ' + folder + ' && ' : '') + 'npm run ' + (name.startsWith('-') ? '-- ' : '') + argument;
    }
  }
  return command;
}
