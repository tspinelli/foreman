import { stat, lstat, realpath, readFile, readdir } from 'node:fs/promises';
import { resolve, relative, basename, dirname, join, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { shellQuote as quote } from './files.ts';
import { ForemanError } from './types.ts';
import { createServer } from 'node:net';
const run = promisify(execFile);
export const packageLocks = ['package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml'];
export function defaultGeneratedPairs(locks: string[], pods: string[]): Record<string, string[]> {
  const pairs = Object.fromEntries(locks.map(path => [path, [join(dirname(path), 'package.json')]]));
  for (const folder of pods) {
    let nearest = folder;
    while (nearest !== '.' && !locks.some(path => dirname(path) === nearest)) nearest = dirname(nearest);
    pairs[join(folder, 'Podfile.lock')] = [join(folder, 'Podfile'), ...locks.filter(path => dirname(path) === nearest)];
  }
  return pairs;
}
export const expandHome = (path: string) => path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
export async function git(repo: string, ...args: string[]) {
  return (await run('git', ['-C', repo, ...args], { timeout: 20000, maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
}
export async function ignored(folder: string, path: string, ignoreIndex = false) {
  try { await git(folder, 'check-ignore', '-q', ...(ignoreIndex ? ['--no-index'] : []), '--', path); return true; } catch (error: any) { if (error.code === 1) return false; throw error; }
}
/**
 * A browser never tells a page where a dropped folder lives, only its name and what is inside it.
 * Find the folder on this Mac from that: Spotlight first, then a shallow look in the usual places.
 */
export async function findFolder(input: any): Promise<{ matches: string[] }> {
  const name = typeof input?.name === 'string' ? input.name.trim() : '';
  if (!name || name.includes('/') || name.length > 255) throw new ForemanError('Drop a folder.');
  const children: string[] = Array.isArray(input?.children) ? input.children.filter((item: unknown) => typeof item === 'string').slice(0, 80) : [];
  const home = homedir(), found = new Set<string>();
  const skip = (path: string) => /\/(?:Library|node_modules|\.Trash|foreman-worktrees|\.git)(?:\/|$)/.test(path) || path.split('/').some(part => part.startsWith('.') && part.length > 1);
  try {
    const { stdout } = await run('/usr/bin/mdfind', ['-onlyin', home, `kMDItemFSName == "${name.replaceAll('\\', '').replaceAll('"', '')}"c`], { timeout: 8000, maxBuffer: 8 * 1024 * 1024 });
    for (const path of stdout.split('\n').filter(Boolean)) if (basename(path).toLowerCase() === name.toLowerCase() && !skip(path)) found.add(path);
  } catch { /* Spotlight may be off; the shallow look below still runs */ }
  let level = [home, ...['Development', 'Developer', 'Projects', 'Code', 'Documents', 'Desktop', 'src'].map(dir => join(home, dir))];
  for (let depth = 0; depth < 3 && found.size < 5; depth++) {
    const next: string[] = [];
    for (const dir of level) {
      let names: string[] = []; try { names = await readdir(dir); } catch { continue; }
      for (const entry of names) {
        const path = join(dir, entry);
        if (skip(path)) continue;
        if (entry.toLowerCase() === name.toLowerCase()) found.add(path); else if (next.length < 4000) next.push(path);
      }
    }
    level = next;
  }
  const exact = [...found].filter(path => basename(path) === name);
  const scored: { path: string; score: number }[] = [];
  for (const path of exact.length ? exact : found) {
    try { if (!(await stat(path)).isDirectory()) continue; } catch { continue; }
    let inside: string[] = []; try { inside = await readdir(path); } catch {}
    scored.push({ path, score: children.filter(child => inside.includes(child)).length });
  }
  scored.sort((a, b) => b.score - a.score || a.path.length - b.path.length);
  // When what was dropped matches one folder's contents clearly better than the rest, that is the one.
  const best = scored[0], clear = best && children.length && best.score > 0 && (scored.length === 1 || best.score > scored[1].score);
  return { matches: (clear ? [best] : scored).slice(0, 6).map(item => item.path) };
}
/** The Mac's own folder chooser (it has a New Folder button). Shown on this Mac's screen; resolves when the owner picks or cancels. */
export async function pickFolder(): Promise<{ path?: string; displayPath?: string; cancelled?: boolean }> {
  if (process.platform !== 'darwin') throw new ForemanError('Choosing a folder this way works only on a Mac. Type the path instead.', 501);
  try {
    const { stdout } = await run('/usr/bin/osascript', ['-e', 'tell me to activate', '-e', 'POSIX path of (choose folder with prompt "Choose the project folder for Foreman. Use New Folder to create one.")'], { timeout: 10 * 60 * 1000 });
    const path = stdout.trim().replace(/\/$/, '') || '/', home = homedir();
    return { path, displayPath: path === home || path.startsWith(home + '/') ? '~' + path.slice(home.length) : path };
  } catch (error: any) {
    if (/-128|User canceled/i.test(String(error?.stderr ?? error?.message))) return { cancelled: true };
    throw new ForemanError('The folder chooser could not be opened on this Mac. Type the path instead.', 500);
  }
}
/** Turn a folder that is not yet a git repository into one, with a first commit so work can branch from it. Never touches an existing repository. */
export async function repoInit(path: unknown): Promise<{ ok: true }> {
  if (typeof path !== 'string' || !path.trim()) throw new ForemanError('Enter a folder path.');
  let folder: string;
  try { folder = await realpath(resolve(expandHome(path))); if (!(await stat(folder)).isDirectory()) throw new Error(); } catch { throw new ForemanError('That path is not a folder.'); }
  let inside = true; try { await git(folder, 'rev-parse', '--show-toplevel'); } catch { inside = false; }
  if (inside) throw new ForemanError('That folder is already inside a git repository.', 409);
  try {
    await git(folder, 'init', '-b', 'main');
    await git(folder, 'add', '-A');
    await git(folder, 'commit', '--allow-empty', '-m', 'Start the project');
  } catch (error: any) { throw new ForemanError('Git could not start a repository there: ' + String(error?.stderr || error?.message || '').trim().split('\n').at(-1), 500); }
  return { ok: true };
}
export const testFile = (file: string) => /\.(?:test|spec)\.[\w-]+$/.test(file) || /\.(?:[cm]?[jt]s|[jt]sx)$/.test(file) &&
  /(?:^|\/)(?:test|__tests__)\//.test(file) && !/(?:^|\/)(?:fixtures\/|[^/]*-fixture\.)/.test(file);
/** Names only, bounded to two directory levels; never follow links or open local credentials. */
export async function setupInventory(folder: string) {
  const files: string[] = [];
  const walk = async (dir: string, depth: number) => {
    for (const entry of (await readdir(join(folder, dir), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (files.length >= 1500) break;
      if (entry.isSymbolicLink() || /^(?:\.git|node_modules|Pods|build|dist|coverage|target|\.next|\.venv|data)$/.test(entry.name)) continue;
      const path = dir ? dir + '/' + entry.name : entry.name;
      files.push(path + (entry.isDirectory() ? '/' : ''));
      if (entry.isDirectory() && depth < 2) await walk(path, depth + 1).catch(() => {});
    }
  };
  await walk('', 0);
  return files;
}
/** Read only a known source/config file inside the folder, with no symlink traversal. */
export async function setupSource(folder: string, path: string) {
  if (isAbsolute(path) || path.split(/[\\/]/).some(part => part === '..' || part === '.git') || /(?:^|\/)(?:\.env[^/]*|secrets?\.[^/]+|credentials?[^/]*)$/i.test(path)) return '';
  try {
    let current = folder;
    for (const part of path.split('/')) { current = join(current, part); if ((await lstat(current)).isSymbolicLink()) return ''; }
    if ((await stat(current)).size > 256 * 1024) return '';
    return await readFile(current, 'utf8');
  } catch { return ''; }
}
// Accept only simple whole-suite commands. Additional shell commands, runner
// filters and npm lifecycle hooks need the owner's original configuration.
export const plainNodeTests = /^node --test(?: --test-concurrency(?:=| )\d+)?((?: (?!-)[\w./*?-]+)*)$/;
export async function relatedTestCommands(folder: string, command: string) {
  const original = command.trim();
  const scope = original.match(/^cd (?:([\w./-]+)|'([\w./ -]+)') && /);
  const dir = scope?.[1] ?? scope?.[2] ?? '.';
  if (isAbsolute(dir) || dir.split('/').includes('..')) return;
  const prefix = scope?.[0] ?? '';
  const tool = original.slice(prefix.length);
  let script = tool;
  if (tool === 'npm test') {
    try {
      const pkg = JSON.parse(await setupSource(folder, join(dir, 'package.json')));
      if (pkg.scripts?.pretest || pkg.scripts?.posttest || typeof pkg.scripts?.test !== 'string') return;
      script = pkg.scripts.test;
    } catch { return; }
    if (!plainNodeTests.test(script)) return;
  }
  if (plainNodeTests.test(script)) return {
    tests: prefix + 'node --test {files}',
    tests_full: tool === 'npm test' ? original : prefix + script.replace(/ --test-concurrency(?:=| )\d+/, ''),
  };
  if (/^(?:npx )?jest(?: --config [\w./-]+)?(?: --ci)?$/.test(tool))
    return { tests: original + ' --findRelatedTests {files} --passWithNoTests', tests_full: original };
  const vitest = tool.match(/^((?:npx )?vitest)(?: run| --run)?( --config [\w./-]+)?$/);
  if (vitest) return { tests: prefix + vitest[1] + ' related --run' + (vitest[2] ?? '') + ' {files} --passWithNoTests', tests_full: tool === vitest[1] + (vitest[2] ?? '') ? prefix + vitest[1] + ' run' + (vitest[2] ?? '') : original };
}

export async function detectBuildGate(folder: string, inventory: string[], pkg: any) {
  const tracked = (await git(folder, 'ls-files', '-z', '--', '.')).split('\0');
  const workspaces = [...new Set(tracked.flatMap(path => {
    const workspace = path.match(/^((?:ios\/[^/]+\/|[^/]+\/)?[^/]+\.xcworkspace)\//)?.[1];
    return workspace && !/(?:^|\/)(?:Pods|[^/]+\.xcodeproj)\//.test(workspace) ? [workspace] : [];
  }))];
  if (!workspaces.length) return undefined;
  const choose = (what: string) => ({ enabled: false, command: '', note: `Choose the Xcode ${what} and enter a simulator compile command in Project settings.` });
  if (workspaces.length !== 1) return choose('workspace');
  const [workspace] = workspaces;
  const schemes = (source: string) => [...source.matchAll(/(?:^|\s)--?scheme(?:\s+|=)(?:"([^"]+)"|'([^']+)'|([\w.-]+)(?=\s|$))/g)]
    .map(match => match[1] ?? match[2] ?? match[3]).filter(scheme => !/[{}`$]/.test(scheme));
  const scripts = Object.values(pkg?.scripts ?? {}).filter((script): script is string => typeof script === 'string');
  // Prefer the usual development command over explicit local or release variants.
  const just = (await Promise.all(['justfile', 'Justfile', '.justfile'].filter(file => inventory.includes(file)).map(file => setupSource(folder, file)))).find(Boolean) ?? '';
  const defaultScheme = just.match(/^\s*scheme\s*:=\s*(?:env_var_or_default\(\s*['"][^'"]+['"]\s*,\s*)?['"]([^'"]+)['"]/m)?.[1];
  const shared = tracked.filter(path => /\.xcodeproj\/xcshareddata\/xcschemes\/[^/]+\.xcscheme$/.test(path) && !path.split('/').includes('Pods') && path.startsWith(dirname(workspace) === '.' ? '' : dirname(workspace) + '/')).map(path => basename(path, '.xcscheme'));
  const candidates = [...new Set([schemes(String(pkg?.scripts?.ios ?? '')), scripts.flatMap(schemes), defaultScheme ? [defaultScheme] : schemes(just), shared].find(group => group.length) ?? [])];
  if (candidates.length !== 1) return choose('scheme');
  const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
  const derived = deps.expo || deps['react-native'] ? ' -derivedDataPath ios/build' : '';
  return { enabled: true, command: `xcodebuild -workspace ${quote(workspace)} -scheme ${quote(candidates[0])} -configuration Debug -sdk iphonesimulator -destination 'generic/platform=iOS Simulator'${derived} CODE_SIGNING_ALLOWED=NO build` };
}
/** Select an unused local port just before launching a task's server. */
export async function tryPort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}
async function originAddress(repo: string) {
  const address = await git(repo, 'remote', 'get-url', 'origin').catch(() => '');
  const url = URL.parse(address.replace(/^[^@/:]+@([^/:]+):([^?#]+)$/, 'ssh://$1/$2'));
  if (url?.hostname && ['https:', 'ssh:'].includes(url.protocol) && url.pathname.length > 1) return url.hostname.toLowerCase() + url.pathname.replace(/(?:\.git)?\/?$/i, '');
}
export async function repoCheck(path: unknown, projects: { repo: string; name: string }[] = []): Promise<any> {
  if (typeof path !== 'string' || !path.trim()) return { ok: false, error: 'Enter a folder path.' };
  let folder: string;
  try { folder = await realpath(resolve(expandHome(path))); if (!(await stat(folder)).isDirectory()) throw new Error(); }
  catch { return { ok: false, error: 'That path is not a folder.' }; }
  let repo: string;
  try { repo = await git(folder, 'rev-parse', '--show-toplevel'); }
  catch { return { ok: false, error: 'That folder is not a git repository.' }; }
  const branches = (await git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads')).split('\n').filter(Boolean).sort();
  const current = await git(repo, 'branch', '--show-current');
  const exists = async (name: string) => { try { return (await stat(join(folder, name))).isFile(); } catch { return false; } };
  let setup = '';
  if (await exists('package.json')) setup = await exists('package-lock.json') ? 'npm ci --ignore-scripts' : await exists('pnpm-lock.yaml') ? 'pnpm install --frozen-lockfile' : await exists('yarn.lock') ? 'yarn install --frozen-lockfile' : '';
  const reasons: Record<string, string> = { name: 'The folder name.', base: 'The preferred branch available in this repository.' };
  const notes: string[] = [];
  let remote = ''; try { remote = (await git(repo, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD')).replace(/^origin\//, ''); } catch { /* No remote default. */ }
  if (remote && !branches.includes(remote)) { try { await git(repo, 'rev-parse', '--verify', `refs/remotes/origin/${remote}`); branches.push(remote); branches.sort(); } catch { remote = ''; } }
  const base = [remote, 'develop', 'Develop', 'main', 'master', current].find(branch => branches.includes(branch)) || current;
  if (remote === base) reasons.base = 'The remote default branch.';
  if (setup) reasons.setup = `${setup.startsWith('npm ') ? 'package-lock.json' : setup.startsWith('pnpm ') ? 'pnpm-lock.yaml' : 'yarn.lock'} is present.`;
  const checks: string[] = [];
  const gates: Record<string, string> = {};
  let pkg: any = {};
  const targets = new Map<string, { name: string; full: string; fast?: string }>();
  const targetName = (name: string) => /^(?:sim-[\w:.-]+|ios[\w:.-]*|start|dev|serve)$/.test(name);
  if (await exists('tsconfig.json')) { checks.push('npx tsc --noEmit'); gates.types = 'npx tsc --noEmit'; }
  const eslintConfig = /^(?:eslint\.config\.(?:[cm]?[jt]s)|\.eslintrc(?:\.(?:[cm]?js|json|ya?ml))?)$/;
  const rootFiles = await readdir(folder);
  if (rootFiles.some(name => eslintConfig.test(name))) gates.lint = 'npx eslint {files}';
  try {
    pkg = JSON.parse(await setupSource(folder, 'package.json'));
    const script = pkg.scripts?.test;
    if (pkg.eslintConfig && typeof pkg.eslintConfig === 'object') gates.lint ??= 'npx eslint {files}';
    if (typeof pkg.scripts?.lint === 'string' && pkg.scripts.lint.trim()) gates.lint ??= /\beslint\b/.test(pkg.scripts.lint) ? 'npx eslint {files}' : /\bbiome\b/.test(pkg.scripts.lint) ? 'npx biome lint {files}' : 'npm run lint -- {files}';
    const dependencies = { ...pkg.dependencies, ...pkg.devDependencies };
    const node = await relatedTestCommands(folder, 'npm test');
    if (node) {
      Object.assign(gates, node);
      reasons['gates.tests'] = 'The Node test script supports running individual test files.';
    } else if (dependencies.jest) {
      Object.assign(gates, await relatedTestCommands(folder, 'npx jest' + (rootFiles.includes('jest.config.js') ? ' --config jest.config.js' : '')));
      reasons['gates.tests'] = 'package.json includes Jest, which can test files related to a change.';
    } else if (dependencies.vitest) {
      Object.assign(gates, await relatedTestCommands(folder, 'npx vitest run'));
      reasons['gates.tests'] = 'package.json includes Vitest, which can test files related to a change.';
    }
    // Keep the existing complete npm script, including hooks, when it's non-interactive.
    if (typeof script === 'string' && script.trim() && !/(?:--watch|--interactive|--ui|\b(?:deploy|publish|upload|push)\b|\bwatch\b|\binquirer\b|\bprompt\b|react-scripts\s+test|no test specified)/i.test(script) &&
      !(/\bvitest\b/.test(script) && !/\brun\b|--run\b/.test(script))) {
      if (gates.tests?.includes('{files}')) gates.tests_full = 'npm test';
      else checks.push('npm test');
      gates.tests ??= 'npm test';
      reasons['npm test'] = 'package.json has a non-interactive test script.'; reasons['gates.tests'] ??= reasons['npm test'];
    }
    if (gates.tests_full) reasons['gates.tests_full'] = 'Runs the complete suite overnight and before release.';
  } catch { /* A missing/invalid package does not prevent inspecting the repo. */ }
  if (rootFiles.some(name => /^biome\.jsonc?$/.test(name)) || pkg.dependencies?.['@biomejs/biome'] || pkg.devDependencies?.['@biomejs/biome']) gates.lint ??= 'npx biome lint {files}';
  if (await exists('.swiftlint.yml')) gates.lint ??= 'swiftlint lint --quiet {files}';
  const lintTools: Record<string, string> = { 'npx eslint {files}': 'ESLint', 'npx biome lint {files}': 'Biome', 'swiftlint lint --quiet {files}': 'SwiftLint' };
  const lintTool = lintTools[gates.lint];
  if (lintTool) reasons['gates.lint'] = `${lintTool} is set up to check files this task changed.`;
  for (const name of Object.keys(pkg.scripts ?? {})) if (targetName(name) && typeof pkg.scripts[name] === 'string' && pkg.scripts[name].trim()) {
    let full = `npm run ${name}`;
    if (/^(?:start|dev|serve)$/.test(name)) {
      const script = pkg.scripts[name];
      if (/(?:--port(?:=|\s+)|-p\s+)\d+\b/.test(script)) { notes.push(`${name} needs a port: its fixed port option must be changed before it can be used for Try-it.`); continue; }
      const entry = script.match(/\b(?:node|tsx|ts-node|bun)\s+(?:--[\w-]+\s+)*([\w./-]+\.(?:[cm]?[jt]s))/)?.[1];
      const source = entry ? await setupSource(folder, entry) : '';
      const variable = (script.match(/\b((?:PORT|[A-Z][A-Z0-9_]*_PORT))\s*=/) || script.match(/\$\{?((?:PORT|[A-Z][A-Z0-9_]*_PORT))\b/) || (script + '\n' + source).match(/process\.env(?:\.((?:PORT|[A-Z][A-Z0-9_]*_PORT))|\[['"]((?:PORT|[A-Z][A-Z0-9_]*_PORT))['"]\])/))?.slice(1).find(Boolean);
      if (!variable) { notes.push(`${name} needs a port: no port variable was found, so no Try-it command was filled in.`); continue; }
      full = `${variable}={port} npm run ${name}`;
      // A script-local assignment would override the variable passed to npm.
      if (new RegExp(`\\b${variable}\\s*=`).test(script)) full = 'PATH="$PWD/node_modules/.bin:$PATH" ' + script.replace(new RegExp(`\\b${variable}=[^\\s;&]+`), `${variable}={port}`);
      reasons[`try.${name}`] = `package.json has a ${name} script; needs a port, chosen when Try-it starts.`;
    } else reasons[`try.${name}`] = `package.json has a ${name} script.`;
    targets.set(name, { name, full });
  }
  for (const file of ['justfile', 'Justfile', '.justfile']) {
    try {
      const source = await setupSource(folder, file);
      if (!source) continue;
      for (const match of source.matchAll(/^([\w-]+)(?:[ \t]+[^:\n]+)?:[^=\n]*(?:$|\n)/gm)) if (targetName(match[1]) && !/^(?:start|dev|serve)$/.test(match[1])) { targets.set(match[1], { name: match[1], full: `just ${match[1]}` }); reasons[`try.${match[1]}`] = `${file} has a ${match[1]} recipe.`; }
      for (const name of ['test', 'check', 'lint', 'typecheck']) if (new RegExp(`^${name}\\s*:`, 'm').test(source)) {
        const command = `just ${name}`; reasons[command] = `${file} has a ${name} recipe.`;
        if (name === 'test' && gates.tests?.includes('{files}')) {
          if (!gates.tests_full) { gates.tests_full = command; reasons['gates.tests_full'] = reasons[command]; }
          continue;
        }
        checks.push(command);
        const gate = name === 'test' ? 'tests' : name === 'typecheck' ? 'types' : name === 'lint' ? 'lint' : '';
        if (gate && !gates[gate]) { gates[gate] = command; reasons[`gates.${gate}`] = reasons[command]; }
      }
      break;
    } catch { /* No justfile. */ }
  }
  const suggest = (command: string, why: string, gate?: string) => { checks.push(command); reasons[command] = why; if (gate && !gates[gate]) { gates[gate] = command; reasons[`gates.${gate}`] = why; } };
  const make = await setupSource(folder, 'Makefile');
  for (const name of ['test', 'check', 'lint']) if (new RegExp(`^${name}\\s*:`, 'm').test(make)) suggest(`make ${name}`, `Makefile has a ${name} target.`, name === 'test' ? 'tests' : name === 'lint' ? 'lint' : undefined);
  if (await exists('Cargo.toml')) { suggest('cargo test', 'Cargo.toml is present.', 'tests'); suggest('cargo clippy', 'Cargo.toml is present.', 'lint'); }
  const python = await setupSource(folder, 'pyproject.toml');
  if (await exists('pyproject.toml') || await exists('pytest.ini')) suggest('pytest', 'A Python test configuration is present.', 'tests');
  if (/\[tool\.ruff(?:\.|\])/.test(python) || await exists('ruff.toml') || await exists('.ruff.toml')) {
    suggest('ruff check .', 'Ruff configuration is present.');
    if (!gates.lint) { gates.lint = 'ruff check {files}'; reasons['gates.lint'] = 'Ruff is configured to check changed Python files.'; }
  }
  if (await exists('go.mod')) { suggest('go test ./...', 'go.mod is present.', 'tests'); suggest('go vet ./...', 'go.mod is present.'); }
  if (await exists('Package.swift')) { if (!setup) { setup = 'swift build'; reasons.setup = 'Package.swift is present.'; } suggest('swift test', 'Package.swift is present.', 'tests'); }
  const gemfile = await setupSource(folder, 'Gemfile'), fastfile = await setupSource(folder, 'fastlane/Fastfile');
  const lane = fastfile.match(/(?:^|\n)\s*lane\s+:([\w]+)\s+do/)?.[1];
  const platform = fastfile.match(/(?:^|\n)\s*platform\s+:([\w]+)\s+do/)?.[1];
  const release = /['"]fastlane['"]/.test(gemfile) && lane ? { command: `bundle exec fastlane ${platform ? platform + ' ' : ''}${lane}`, why: 'Gemfile includes fastlane and Fastfile defines this lane; review it before using it for a release.' } : undefined;
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  if (deps['expo-dev-client']) for (const target of targets.values()) target.fast = 'npx expo start --dev-client --port {port}';
  else if (deps['react-native']) for (const target of targets.values()) target.fast = 'npx react-native start --port {port}';
  const names = rootFiles;
  const appConfig = names.some(name => /^(?:app.json|app.config\.[\w.]+)$/.test(name)) && Boolean(deps.expo || deps['react-native']);
  const share: string[] = [];
  const inputs = async (path: string, root = false): Promise<boolean> => {
    const info = await stat(join(folder, path));
    if (info.isFile()) return await ignored(folder, path);
    if (!info.isDirectory()) return false;
    if (!root && await ignored(folder, path)) { share.push(path); return true; }
    let found = false;
    for (const entry of await readdir(join(folder, path), { withFileTypes: true })) {
      if (entry.name.startsWith('.') || /^(?:node_modules|build|dist|out|target|web-build|docs?|coverage|ios|android)$/i.test(entry.name) || entry.isSymbolicLink()) continue;
      const child = join(path, entry.name);
      if (entry.isDirectory()) found = await inputs(child) || found;
      else if (entry.isFile() && !/\.(?:md|mdx|rst|pdf)$/i.test(entry.name) && await ignored(folder, child)) { share.push(child); found = true; }
    }
    return found;
  };
  for (const name of names) {
    if ((await lstat(join(folder, name))).isSymbolicLink()) continue;
    if (/^\.env/.test(name) && (await stat(join(folder, name))).isFile() && await ignored(folder, name)) share.push(name);
    if (['assets', 'data', 'config'].includes(name)) await inputs(name, true);
    if (appConfig && ['ios', 'android'].includes(name) && await ignored(folder, name)) share.push(name);
  }
  const inventory = await setupInventory(folder);
  for (const path of inventory) if (!path.endsWith('/') && /(?:(?:^|\/)\.env[^/]*$|\.xcconfig$|(?:^|\/)Podfile\.local$|\.(?:mobileprovision|provisionprofile|p12|keystore|jks)$|(?:^|\/)(?:signing|config)[^/]*\.(?:json|plist|ya?ml)$)/i.test(path) && await ignored(folder, path) && !share.includes(path)) share.push(path);
  if (!gates.lint) {
    const folders = new Set<string>();
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || ['node_modules', 'data'].includes(entry.name)) continue;
      const names: string[] = await readdir(join(folder, entry.name)).catch(() => []);
      if (names.some(name => eslintConfig.test(name))) folders.add(entry.name);
      else if (names.includes('package.json')) {
        try {
          const nested = JSON.parse(await setupSource(folder, entry.name + '/package.json'));
          if (nested.eslintConfig || /\beslint\b/.test(nested.scripts?.lint ?? '')) folders.add(entry.name);
        } catch { /* No usable manifest. */ }
      }
    }
    if (folders.size === 1) {
      const [dir] = folders;
      const operand = /^[a-zA-Z0-9_][\w.-]*$/.test(dir) ? dir : `'./${dir.replaceAll("'", "'\\''")}'`;
      gates.lint = `cd ${operand} && npx eslint {files}`;
      reasons['gates.lint'] = `ESLint is set up in ${dir}/ and checks only changed files there.`;
    } else if (folders.size) notes.push(`ESLint is set up in several folders (${[...folders].join(', ')}). Choose which folder to lint in project settings.`);
    else notes.push('No linter is set up in this project, so there is no lint check. Foreman will not add one. Ask for one in a task if you want it.');
  }
  const inventoryPaths = new Set(inventory);
  const locks = inventory.filter(path => packageLocks.includes(basename(path)) && inventoryPaths.has(join(dirname(path), 'package.json')));
  const packageFolders = locks.map(path => dirname(path));
  const podFolders = inventory.filter(path => /(?:^|\/)Podfile\.lock$/.test(path)).map(path => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.');
  const prepare = { generated_from: defaultGeneratedPairs(locks, podFolders), packages: [...new Set(packageFolders)], pods: [...new Set(podFolders)], generated: deps['react-native'] ? podFolders.map(path => (path === '.' ? '' : path + '/') + 'build/generated') : [] };
  for (const dir of prepare.packages.filter(path => path !== '.')) {
    try {
      const nested = JSON.parse(await setupSource(folder, dir + '/package.json'));
      if (nested.scripts?.build && !checks.length) { const command = `cd '${dir.replaceAll("'", "'\\''")}' && npm run build`; checks.push(command); reasons[command] = `${dir} has its own package and build script.`; }
      if (nested.dependencies?.['react-scripts'] && nested.scripts?.start) targets.set(dir, { name: dir, full: `cd '${dir.replaceAll("'", "'\\''")}' && PORT={port} npm start` });
    } catch { /* Invalid nested manifests are reported during preparation. */ }
  }
  const sensitive = inventory.filter(path => /(?:lock(?:b|\.json|\.yaml)?$|Package\.resolved$|Cargo\.lock$|Gemfile\.lock$|(?:^|\/)\.env[^/]*$|(?:^|[/_.-])(?:auth|secrets?|tokens?|credentials?)(?:[/_.-]|$)|^\.github\/|^\.circleci\/|(?:^|\/)(?:\.gitlab-ci\.yml|azure-pipelines\.yml|Jenkinsfile)$|(?:\.xcodeproj|\.xcworkspace)\/|\.pbxproj$|\.entitlements$|(?:^|\/)(?:Podfile|Info\.plist)$)/i.test(path)).slice(0, 20).map(path => path.replace(/\/$/, ''));
  for (const path of sensitive) reasons[`sensitive.${path}`] = 'This existing path affects dependencies, security, automation or native builds.';
  for (const path of share) reasons[`share.${path}`] = 'This local build input exists and git ignores it; only its name was inspected.';
  for (const command of checks) reasons[command] ??= command.includes('tsc') ? 'tsconfig.json is present.' : 'A matching check configuration is present.';
  for (const [gate, command] of Object.entries(gates)) reasons[`gates.${gate}`] ??= reasons[command] || 'A matching tool or script is configured in package.json or its config files.';
  if (!checks.length && !Object.keys(gates).length) notes.push('No checks could be worked out.');
  if (!targets.size) notes.push('No Try-it command could be worked out.');
  if (!share.length) notes.push('No local files to share were found.');
  const buildGate = await detectBuildGate(folder, inventory, pkg);
  if (buildGate && 'note' in buildGate && buildGate.note) notes.push(buildGate.note);
  const build_gate = buildGate && { enabled: buildGate.enabled, command: buildGate.command };
  const origin = projects.length ? await originAddress(repo) : undefined;
  const same_repository = origin ? (await Promise.all(projects.map(async p => await originAddress(p.repo) === origin ? [p.name] : []))).flat() : [];
  return { ok: true, repo, subdir: relative(repo, folder), name: basename(folder), branches, current, same_repository, suggestion: { setup, checks, gates, test_files: inventory.filter(testFile), share, prepare, build_gate, try: [...targets.values()], base, sensitive, ...(release ? { release } : {}), reasons, notes } };
}
export async function validateRepo(repo: unknown, subdir: unknown, base: unknown) {
  const inspected = await repoCheck(repo);
  if (!inspected.ok) throw new ForemanError(inspected.error);
  if (typeof subdir !== 'string' || isAbsolute(subdir)) throw new ForemanError('Choose a subdirectory inside the repository.');
  const selected = resolve(inspected.repo, inspected.subdir, subdir);
  let actual: string;
  try { actual = await realpath(selected); if (!(await stat(actual)).isDirectory()) throw new Error(); }
  catch { throw new ForemanError('Choose an existing project subdirectory.'); }
  const rel = relative(inspected.repo, actual);
  if (rel === '..' || rel.startsWith('../')) throw new ForemanError('Choose a subdirectory inside the repository.');
  const branch = base ?? inspected.current;
  if (typeof branch !== 'string' || !branch || !inspected.branches.includes(branch)) throw new ForemanError('Choose an existing base branch.');
  return { repo: inspected.repo, subdir: rel, base: branch };
}
