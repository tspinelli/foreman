import { readFile, readdir, lstat } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { homedir } from 'node:os';
import type { Project } from '../core/index.ts';

/** Read only known setup files; never evaluate app config or change the checkout. */
export async function speedHints(project: Project) {
  const root = resolve(project.repo, project.subdir);
  const read = async (name: string) => {
    let path = root;
    for (const part of name.split('/')) { path = join(path, part); if ((await lstat(path).catch(() => undefined))?.isSymbolicLink()) return ''; }
    return readFile(path, 'utf8').catch(() => '');
  };
  const json = async (name: string) => { try { return JSON.parse(await read(name)); } catch { return {}; } };
  const hints: { id: string; text: string; title: string; request: string }[] = [];
  const add = (id: string, text: string, title: string, request: string) => hints.push({ id, text, title, request });
  const pkg = await json('package.json'), props = await json('ios/Podfile.properties.json'), app = await json('app.json');
  const expo = (app.expo?.plugins ?? []).find((plugin: any) => Array.isArray(plugin) && plugin[0] === 'expo-build-properties')?.[1]?.ios ?? {};
  const version = String(pkg.dependencies?.['react-native'] ?? pkg.devDependencies?.['react-native'] ?? '').match(/(\d+)\.(\d+)/);
  const enabled = (value: unknown) => value === true || value === 'true';
  if (version && (+version[1] > 0 || +version[2] >= 81) && enabled(props['ios.buildReactNativeFromSource'] ?? expo.buildReactNativeFromSource)) add('rn-prebuilt', 'React Native is compiled from source; a prebuilt core is available from React Native 0.81. The owner measured 27% faster builds on ibird-react.', 'Use the prebuilt React Native core', 'Check compatibility and use the prebuilt React Native core for iOS instead of compiling React Native from source. Preserve native customisations and verify with Try it.');
  if (version && enabled(props['apple.ccacheEnabled'] ?? expo.ccacheEnabled)) {
    const cache = process.env.CCACHE_DIR || join(homedir(), 'Library/Caches/ccache');
    const populated = async (folder: string, depth = 0): Promise<boolean> => {
      if (depth > 5) return false;
      for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
        if (entry.isFile() && /[MR]$/.test(entry.name)) return true;
        if (entry.isDirectory() && await populated(join(folder, entry.name), depth + 1)) return true;
      }
      return false;
    };
    if (!await populated(cache)) add('ccache', 'ccache is on but not taking effect; it only covers C/C++/Objective-C and makes pod install rewrite the project file.', 'Review ineffective iOS ccache', 'Investigate why the enabled iOS ccache is empty and either configure it correctly or disable it. Explain the tradeoff before changing the configuration.');
  }
  const gradle = (await read('android/gradle.properties')) || await read('gradle.properties');
  if ((gradle || await read('android/build.gradle') || await read('build.gradle') || await read('build.gradle.kts') || await read('android/build.gradle.kts')) && (!/^\s*org.gradle.caching\s*=\s*true\s*$/m.test(gradle) || /^\s*org.gradle.daemon\s*=\s*false\s*$/m.test(gradle))) add('gradle', 'Gradle can reuse build outputs with its build cache and avoid startup work with its daemon.', 'Enable Gradle build reuse', 'Review Gradle configuration and enable its build cache and daemon where compatible with this project.');
  if (await read('Cargo.toml') && !/target-dir\s*=/.test(await read('.cargo/config.toml') + await read('.cargo/config'))) add('cargo', 'A shared Cargo target directory can reuse compilation outputs across task copies.', 'Reuse Cargo build outputs', 'Configure a project-specific shared CARGO_TARGET_DIR for Foreman builds without writing into the owner’s checkout.');
  const npmrc = await read('.npmrc');
  const localStore = [...npmrc.matchAll(/^\s*(?:cache|store-dir)\s*=\s*(.+?)\s*$/gm)].some(match => {
    const value = match[1].replace(/^['"]|['"]$/g, '');
    if (value.includes('${') || value.startsWith('~')) return false;
    const rel = relative(root, isAbsolute(value) ? value : resolve(root, value));
    return !rel || rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
  });
  if (localStore) add('package-store', 'This project keeps its npm/pnpm store inside each copy; a user-level store can reuse downloads across copies.', 'Reuse the npm or pnpm store', 'Review the local cache/store-dir setting in .npmrc and use a shared user-level package store where compatible.');
  return hints;
}
