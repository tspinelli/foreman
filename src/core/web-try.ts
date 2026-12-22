import { join } from 'node:path';
import { setupSource } from './repositories.ts';
import { ForemanError, type Project, type TryTarget } from './types.ts';

type Package = { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
const missingPort = 'This command serves pages but has no {port}. Put {port} where the port number goes, for example npx next start -p {port}.';
const native = /\b(?:ios|android|xcodebuild|expo\s+run)\b/i;

async function readPackage(cwd: string): Promise<Package | undefined> {
  const source = await setupSource(cwd, 'package.json');
  if (!source) return;
  try { return JSON.parse(source) ?? {}; } catch { return {}; }
}

export function suggestWebTry(pkg: Package, framework?: 'next' | 'vite') {
  const scripts = pkg.scripts ?? {};
  const commands = Object.values(scripts).filter(value => typeof value === 'string').join('\n');
  const next = pkg.dependencies?.next || pkg.devDependencies?.next || /\bnext\s+(?:dev|build|start)\b/.test(commands);
  const vite = pkg.dependencies?.vite || pkg.devDependencies?.vite || /(?:^|\s)vite(?:\s|$)/.test(commands);
  framework ??= next ? 'next' : vite ? 'vite' : undefined;
  if (framework) {
    const build = scripts.build ? 'npm run build' : `npx ${framework} build`;
    const serve = framework === 'next' ? 'npx next start -p {port}' : 'npx vite preview --port {port} --strictPort';
    return { command: `${build} && ${serve}`, reason: `Build the ${framework === 'next' ? 'Next.js' : 'Vite'} site first, then serve it on a free port.` };
  }
  if (scripts.preview && !native.test(scripts.preview)) return { command: 'npm run preview -- --port {port}', reason: 'Run the preview script on a free port.' };
  if (scripts.start && !native.test(scripts.start)) return { command: 'PORT={port} npm start', reason: 'Give the start script a free port.' };
}

// Pass the previous targets only when saving. Unchanged commands can still be fixed one at a time.
export async function checkWebTry(project: Pick<Project, 'repo' | 'subdir' | 'try'>, previous?: TryTarget[]) {
  const pkg = await readPackage(join(project.repo, project.subdir));
  if (!pkg) return {};
  let problem: string | undefined, target: string | undefined;
  let framework: 'next' | 'vite' | undefined;
  for (const t of project.try ?? []) {
    if (t.fast || t.native?.length || t.full.includes('{device}') || native.test(t.full)) continue;
    const command = t.full.replace(/\bnpm\s+(?:run(?:-script)?\s+([\w:.-]+)|start\b)/g, (call, name = 'start') => {
      const script = pkg.scripts?.[name];
      if (name === 'build' || typeof script !== 'string') return call;
      return [pkg.scripts?.['pre' + name], script].filter(Boolean).join(' && ');
    });
    if (native.test(command)) continue;
    const hasPort = t.full.includes('{port}');
    if (!hasPort && previous && !previous.some(old => old.name === t.name && old.full === t.full && !old.fast && !old.native?.length && old.clean_flag === t.clean_flag))
      throw new ForemanError(missingPort);
    if (problem) continue;
    const server = /\b(?:next\s+start|vite\s+preview)\b/.exec(command);
    const built = server && /\b(?:npm\s+run(?:-script)?|yarn|pnpm(?:\s+run)?|next|vite)\s+build\b/.test(command.slice(0, server.index));
    if (hasPort && (!server || built)) continue;
    target = t.name;
    if (server) framework = server[0].startsWith('next') ? 'next' : 'vite';
    if (!hasPort) problem = missingPort;
    else {
      const build = pkg.scripts?.build ? 'npm run build' : `npx ${framework} build`;
      problem = `This command serves the last build, but nothing builds first. Add ${build} && before it.`;
    }
  }
  if (project.try?.length && !problem) return {};
  const suggestion = suggestWebTry(pkg, framework);
  return { try_warning: problem, try_suggestion: suggestion && { ...suggestion, problem, target } };
}

export async function noBuildFailure(output: string, cwd: string) {
  const framework = /Could not find a production build|production-start-no-build-id/i.test(output) ? 'next'
    : /directory ["'`]?dist["'`]? does not exist/i.test(output) ? 'vite' : undefined;
  if (!framework) return;
  const suggestion = suggestWebTry(await readPackage(cwd) ?? {}, framework)!;
  return { message: 'The server could not find a production build. Build the site before starting it.', command: suggestion.command };
}
