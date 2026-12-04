import { basename, dirname, join } from 'node:path';
import type { Project } from '../core/types.ts';
import { podLine, podsToMove, readPodFacts } from './pods.ts';
import { inspectPreparation } from './preparation.ts';

export async function planPodSection(project: Project, tree: string, cwd: string, files: string[]) {
  if (!files.some(path => ['Podfile', 'package.json', 'package-lock.json'].includes(basename(path)))) return '';
  const info = await inspectPreparation(project, tree);
  const sections: string[] = [];
  for (const folder of info.pods) {
    let pkg = folder;
    while (pkg !== '.' && !info.packages.includes(pkg)) pkg = dirname(pkg);
    if (![join(folder, 'Podfile'), join(pkg, 'package.json'), join(pkg, 'package-lock.json')].some(path => files.includes(path))) continue;
    const { model, unknown } = await readPodFacts(join(cwd, folder), join(cwd, pkg));
    const moves = podsToMove(model);
    sections.push(`### ${join(folder, 'Podfile.lock')}\n\n` + model.map(pod => '- ' + podLine(pod)).join('\n') +
      '\n\nLikely to move: ' + (moves.join(', ') || 'none identified from current metadata') + '.' +
      (unknown ? ' Some Podfile requirements could not be read.' : ''));
  }
  return sections.length ? '\n\n## Native dependencies\n\nThese are provisional. Actual old and new versions appear in the result and diff after Foreman prepares the copy.\n\n' + sections.join('\n\n') : '';
}
