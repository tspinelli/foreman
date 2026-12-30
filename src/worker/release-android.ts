import { readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { safePath } from '../core/files.ts';
import { ForemanError, type ForemanStore, type Project } from '../core/index.ts';
import { readSecrets, type AndroidReleaseConnection, type AndroidUploadKey } from '../core/settings.ts';
import { stripVTControlCharacters } from 'node:util';
import { shareFiles } from '../core/shared.ts';
import type { BuildRelease } from './build-queue.ts';
import type { ReleaseState } from './release.ts';
import { keepLocalBase } from './local-base.ts';
import { prepareCopy } from './preparation.ts';
import { referenceFailure, startReferenceGuard } from './references.ts';
import { setReleasePhase } from './scheduler-admission.ts';
import { baseHead, git, workdir } from './git.ts';
import { runProcess } from './runner.ts';
import { androidBuildTools } from './try-android.ts';
import { checkUploadKey, clearAndroidBundle, signAndroidBundle, signingTools } from './release-android-bundle.ts';
import { checkPlay, playErrorDetail, uploadToPlay } from './release-android-play.ts';

const gradle = 'android/app/build.gradle';
const versionCode = /^(\s*versionCode[ \t]+)(\d+)(?=[ \t]*(?:\/\/[^\r\n]*)?\r?$)/gm;
const versionName = /^(\s*versionName[ \t]+)(['"])[^'"\r\n]+\2(?=[ \t]*(?:\/\/[^\r\n]*)?\r?$)/gm;
const maxCode = 2_100_000_000;
export const playNotesLimit = 500;

export async function androidConnection(store: ForemanStore, id: string) {
  return (await readSecrets(store)).projects?.[id]?.android_release;
}

export function androidConnectionView(connection?: AndroidReleaseConnection) {
  return { path: connection?.upload?.path ?? '', alias: connection?.upload?.alias ?? '',
    store_password_set: Boolean(connection?.upload?.store_password), key_password_set: Boolean(connection?.upload?.key_password),
    play_email: connection?.play?.email ?? '' };
}

export async function androidSource(project: Project, signal: AbortSignal) {
  if (!project.base) return;
  return git(project.repo, ['rev-parse', '--verify', 'refs/remotes/origin/' + project.base + '^{commit}'], signal)
    .catch(() => baseHead(project.repo, signal, project.base));
}

const numericVersion = /^\d+(?:\.\d+)*$/;
const bundleVersion = (plist = '') => /<key>CFBundleShortVersionString<\/key>\s*<string>\s*([^<]*?)\s*<\/string>/.exec(plist)?.[1];

interface XcodeObject {
  isa: string;
  name?: string;
  productType?: string;
  buildConfigurationList?: string;
  buildConfigurations?: string[];
  defaultConfigurationName?: string;
  buildSettings?: Record<string, string>;
}

async function iosVersion(project: Project, ref: string, signal: AbortSignal) {
  const ios = join(project.subdir, 'ios');
  const paths = (await git(project.repo, ['ls-tree', '-r', '-z', '--name-only', ref, '--', ios], signal))
    .split('\0').filter(path => path && !path.includes('/Pods/'));
  const read = (path: string) => git(project.repo, ['cat-file', 'blob', ref + ':' + path], signal).catch(() => undefined);
  const projects = paths.filter(path => path.endsWith('.xcodeproj/project.pbxproj'));
  if (!projects.length) {
    const plists = paths.filter(path => /^(?:[^/]+\/)?Info\.plist$/.test(relative(ios, path))
      && !/(?:tests?|extension|widget|watch|appclip)\//i.test(relative(ios, path)));
    if (plists.length !== 1) return;
    const version = bundleVersion(await read(plists[0]));
    return version && numericVersion.test(version) ? version : undefined;
  }

  const versions: (string | undefined)[] = [];
  for (const path of projects) {
    const input = await read(path);
    if (!input) return;
    let json = '';
    const parsed = await runProcess('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], {
      cwd: '/', input, signal, stdout: chunk => { json += chunk; },
    }).catch(() => undefined);
    if (parsed?.exit !== 0) return;
    const { objects, rootObject } = JSON.parse(json) as { objects?: Record<string, XcodeObject>; rootObject: string };
    if (!objects) return;
    const list = (object?: XcodeObject) => objects[object?.buildConfigurationList ?? ''];
    const config = (object: XcodeObject | undefined, name: string) =>
      list(object)?.buildConfigurations?.map(id => objects[id]).find(entry => entry?.name === name)?.buildSettings;
    for (const target of Object.values(objects)) {
      if (target.isa !== 'PBXNativeTarget' || target.productType !== 'com.apple.product-type.application') continue;
      const name = config(target, 'Release') ? 'Release' : list(target)?.defaultConfigurationName ?? 'Release';
      const settings = { ...config(objects[rootObject], name), ...config(target, name) };
      const plistFile = settings.INFOPLIST_FILE?.replace(/^\$(?:\((?:SRCROOT|PROJECT_DIR)\)|\{(?:SRCROOT|PROJECT_DIR)\})\//, '');
      const plist = plistFile && join(dirname(dirname(path)), plistFile);
      const raw = plist ? bundleVersion(paths.includes(plist) ? await read(plist) : undefined)
        : settings.INFOPLIST_KEY_CFBundleShortVersionString ?? '$(MARKETING_VERSION)';
      const version = /^\$(?:\(MARKETING_VERSION\)|\{MARKETING_VERSION\})$/.test(raw ?? '') ? settings.MARKETING_VERSION : raw;
      versions.push(version && numericVersion.test(version) ? version : undefined);
    }
  }
  return versions.length === 1 ? versions[0] : undefined;
}

export async function androidReleaseSource(project: Project, ref: string, floor: number, signal: AbortSignal) {
  const read = (file: string) => git(project.repo, ['cat-file', 'blob', ref + ':' + join(project.subdir, file)], signal).catch(() => undefined);
  const groovy = await read(gradle);
  if (groovy === undefined && await read(gradle + '.kts') === undefined) return;
  const source = groovy ?? '';
  const app = /^\s*applicationId[ \t]+['"]([\w.]+)['"]/m.exec(source)?.[1];
  const codes = [...source.matchAll(versionCode)];
  const parsed = codes.length === 1 ? Number(codes[0][2]) : NaN;
  const code = Math.max(parsed, floor) + 1;
  const version = await iosVersion(project, ref, signal);
  const gradleReady = codes.length === 1 && [...source.matchAll(versionName)].length === 1 && code > 0 && code <= maxCode
    && /^100755 /.test(await git(project.repo, ['ls-tree', ref, '--', join(project.subdir, 'android/gradlew')], signal).catch(() => ''));
  const realApp = Boolean(app && /^[a-zA-Z]\w*(?:\.[a-zA-Z]\w*)+$/.test(app) && !/^com\.(?:anonymous|example)(?:\.|$)/i.test(app));
  return { app, realApp, code: gradleReady ? code : undefined, version, gradleReady };
}

export async function writeAndroidVersion(cwd: string, code: number, version: string, original: string) {
  const path = await safePath(cwd, gradle);
  await writeFile(path, original.replace(versionCode, (_, lead) => lead + code)
    .replace(versionName, (_, lead, quote) => lead + quote + version + quote));
}

export async function androidReleaseReadiness(project: Project, ref: string, floor: number, connection: AndroidReleaseConnection | undefined,
  signal: AbortSignal, probe = true) {
  const app = await androidReleaseSource(project, ref, floor, signal);
  if (!app) return;
  const tools = await androidBuildTools(undefined, undefined, signal);
  const jdk = tools.java && await signingTools(tools.java);
  const keyReady = Boolean(connection?.upload && jdk && await checkUploadKey(tools.java!, connection.upload, signal));
  const play = connection?.play && probe && app.realApp ? await checkPlay(connection.play, app.app!, signal) : undefined;
  const playSetup = 'Create the app in Play Console and upload the first bundle there.';
  const playDetail = play?.status === 'ready' ? 'The Play app is reachable.' : play?.status === 'missing' ? playSetup
    : play?.status === 'unknown' ? 'Foreman could not check the Play app. Check the service account’s access and try again.'
    : playSetup + ' Set the app id and service account key, then check again.';
  const items = [
    { id: 'app', title: 'Android app id', ready: app.realApp,
      detail: app.realApp ? app.app : app.app ? `Set a real app id in the app first. It still uses ${app.app}.` : 'Set a literal applicationId in android/app/build.gradle first.' },
    { id: 'gradle', title: 'Android build and version code', ready: app.gradleReady,
      detail: app.gradleReady ? 'The Gradle wrapper and version lines are present.' : 'Restore an executable Gradle wrapper and literal versionCode and versionName lines in android/app/build.gradle, and check that the next code fits within the Play limit.' },
    { id: 'version', title: 'iOS version name', ready: Boolean(app.version),
      detail: app.version ?? 'Set a readable iOS app version in Info.plist or the Xcode project on the base branch.' },
    { id: 'tools', title: 'Android SDK and Java', ready: Boolean(jdk),
      detail: tools.reason ?? (jdk ? 'The Android SDK and Java signing tools are available.' : 'Set JAVA_HOME to a JDK with keytool and jarsigner.') },
    { id: 'upload', title: 'Upload keystore', ready: keyReady,
      detail: keyReady ? 'The upload key can sign bundles.' : 'Add your upload keystore, alias and passwords in Project settings, and check that Foreman can open the key.' },
    { id: 'play-key', title: 'Play service account key', ready: Boolean(connection?.play),
      detail: connection?.play ? 'A service account key is saved.' : 'Create a service account key with access to your Play app, then add its JSON file in Project settings.' },
    { id: 'play-app', title: 'Play app', ready: play?.status === 'ready', detail: playDetail },
  ];
  signal.throwIfAborted();
  return { app, tools, items, play, canCut: items.slice(0, 5).every(item => item.ready), canUpload: play?.status === 'ready' };
}

export async function validateUploadPath(store: ForemanStore, project: Project, key: AndroidUploadKey) {
  if (!isAbsolute(key.path)) throw new ForemanError('Enter the full path to the upload keystore on this Mac.');
  const file = await realpath(key.path).catch(() => '');
  if (!file || !(await stat(file).catch(() => undefined))?.isFile()) throw new ForemanError('Foreman could not find that upload keystore file.');
  const settings = await store.readSettings();
  const roots = [project.repo, store.root, store.cacheRoot, settings.worker?.worktree_root ?? join(process.env.HOME || '/', 'Development/foreman-worktrees')];
  for (const root of roots) {
    const rel = relative(await realpath(root).catch(() => root), file);
    if (!rel || !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) {
      throw new ForemanError('Keep the upload keystore in a private folder outside the project and Foreman folders.');
    }
  }
  return file;
}

interface AndroidReleaseHost {
  store: ForemanStore;
  signal: AbortSignal;
  gitSignal: () => AbortSignal;
  slot: BuildRelease;
  run: (command: string, cwd: string, env: NodeJS.ProcessEnv, output: (chunk: string) => void) => Promise<number | null>;
  record: () => Promise<void>;
  file: (code: number) => Promise<string>;
  push: () => Promise<string>;
}

export async function runAndroidRelease(project: Project, copy: string, source: string, state: ReleaseState,
  setup: NonNullable<Awaited<ReturnType<typeof androidReleaseReadiness>>>, connection: AndroidReleaseConnection, host: AndroidReleaseHost, suiteNote = '') {
  const android = state.android!, { store, signal, slot, gitSignal, record } = host;
  const target = await androidReleaseSource(project, source, android.code ?? 0, gitSignal());
  if (!target?.code || !target.realApp || target.app !== android.app || target.version !== android.version) {
    throw new Error('The Android app id or version changed on the base branch. Check the Release page and cut again.');
  }
  const code = target.code, cwd = await workdir(copy, project.subdir);
  state.build = String(code);
  const original = await readFile(await safePath(cwd, gradle), 'utf8');
  await shareFiles(project, copy, undefined, false, store);
  await prepareCopy(store, { ...project, prepare: { ...project.prepare, pods: [] } }, copy, { slotHeld: true, slot, signal });
  await writeAndroidVersion(cwd, code, android.version, original);
  await clearAndroidBundle(cwd);
  const stage = async (number: number, line: string) => {
    state.output_stage = number;
    (state.stage_at ??= {})[number] = new Date().toISOString();
    state.output += '\n' + line + '\n';
    await record();
  };
  setReleasePhase(store, 'build');
  const references = await startReferenceGuard(project);
  const env: NodeJS.ProcessEnv = { ...setup.tools.env, SENTRY_DISABLE_AUTO_UPLOAD: 'true', GIT_TERMINAL_PROMPT: '0' };
  delete env.FOREMAN_DATA;
  delete env.FOREMAN_CACHE;
  let buffer = suiteNote ? '' : state.output;
  const gradleResult = await host.run('./gradlew --no-daemon bundleRelease', join(cwd, 'android'),
    env,
    chunk => {
      buffer = (buffer + chunk).slice(-262144);
      const lines = stripVTControlCharacters(buffer).split('\n').slice(-300);
      state.output = suiteNote ? [suiteNote, ...lines].join('\n') : lines.join('\n');
    });
  signal.throwIfAborted();
  const changed = await referenceFailure(references);
  if (changed) throw new Error(changed);
  if (gradleResult !== 0) throw new Error('Gradle could not build the Android bundle. See the build log.');
  await stage(2, 'Signing the Android bundle.');
  const file = await host.file(code), previous = android.artifact;
  await signAndroidBundle(cwd, file, setup.tools.java!, connection.upload!, { ...android, code }, signal, async () => {
    android.code = code;
    await record();
  });
  android.artifact = { code, version: android.version };
  await record();
  if (previous) await rm(await host.file(previous.code), { force: true }).catch(() => {});
  // Start the version commit from the tested source, leaving Gradle's changes out.
  await git(copy, ['reset', '--hard', source], gitSignal());
  await writeAndroidVersion(cwd, code, android.version, original);
  await git(cwd, ['commit', '--only', '-m', 'Android build ' + code, '--', 'android/app/build.gradle'], gitSignal());
  state.commit = await git(copy, ['rev-parse', 'HEAD'], gitSignal());
  state.unpushed = 'The Android version commit is waiting to be pushed.';
  await record();
  try {
    state.commit = await host.push();
    delete state.unpushed;
    await keepLocalBase(store, project, state.branch!, state.commit, gitSignal()).catch(() => {});
  } catch (error) { state.unpushed = (error as Error).message; }
  await record();
  signal.throwIfAborted();
  const play = setup.canUpload ? (await androidConnection(store, project.id))?.play : undefined;
  if (play && play.email === connection.play?.email && play.private_key === connection.play.private_key) {
    setReleasePhase(store, 'upload');
    await stage(3, 'Sending the bundle to Play internal testing.');
    try { android.play = await uploadToPlay(play, android.app, file, code, state.notes!, signal); }
    catch (error) {
      signal.throwIfAborted();
      android.play = 'failed';
      state.result = 'Play upload failed. Download the signed bundle and check Play Console before trying again.';
      state.output += '\nPlay upload failed. ' + playErrorDetail(error) + '\n';
    }
    signal.throwIfAborted();
  } else {
    android.play = 'skipped';
    const reason = setup.canUpload ? 'The Play settings changed during the build.'
      : setup.play?.status === 'unknown' ? 'Foreman could not check the Play app.'
      : setup.play?.status === 'missing' ? 'The app was not found in Play Console.'
      : 'No Play service account key is configured.';
    state.result = 'Play upload skipped. ' + reason + ' The signed bundle is ready to download.';
    const detail = setup.play?.status === 'unknown' || setup.play?.status === 'missing' ? ' ' + setup.play.detail : '';
    state.output += '\nPlay upload skipped. ' + reason + detail + '\n';
  }
  state.result ??= android.play === 'draft' ? 'Saved as a draft in Play Console. Finish the release there.'
    : android.play === 'uploaded' ? 'Sent to Play internal testing.' : 'The signed bundle is ready to download.';
  state.command_finished = new Date().toISOString(); state.ok = true; state.running = false;
}
