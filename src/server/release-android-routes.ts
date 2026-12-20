import { open } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { withLock } from '../core/files.ts';
import { ForemanError, type ForemanStore } from '../core/index.ts';
import { updateSecrets, type AndroidUploadKey } from '../core/settings.ts';
import { androidConnection, androidConnectionView, androidReleaseSource, androidSource, validateUploadPath } from '../worker/release-android.ts';
import { checkUploadKey, signingTools } from '../worker/release-android-bundle.ts';
import { playKey } from '../worker/release-android-play.ts';
import type { ReleaseManager } from '../worker/release.ts';
import { androidBuildTools } from '../worker/try-android.ts';
import { body, send } from './http.ts';

export function withReleaseCut<T>(store: ForemanStore, project: string, cut: () => Promise<T>) {
  return withLock('release-or-undo:' + project, async () => {
    const tasks = await store.listTasks(project);
    if (tasks.some(task => task.reverts && (task.state === 'landing' || task.state === 'done' && !tasks.find(t => t.id === task.reverts!.task)?.undone))) {
      throw new ForemanError('An undo is landing. Start the release after its original task shows Undone.', 409);
    }
    return cut();
  });
}

const drafting = new WeakMap<ForemanStore, Map<string, number>>();

export async function duringBaseNotesDraft<T>(store: ForemanStore, project: string, draft: () => Promise<T>) {
  let projects = drafting.get(store);
  if (!projects) { projects = new Map(); drafting.set(store, projects); }
  projects.set(project, (projects.get(project) ?? 0) + 1);
  try { return await draft(); }
  finally {
    const remaining = projects.get(project)! - 1;
    if (remaining) projects.set(project, remaining);
    else projects.delete(project);
  }
}

export async function saveAndroidConnection(store: ForemanStore, id: string, input: Record<string, unknown>) {
  const project = await store.getProject(id);
  return withLock('android-settings:' + store.root + ':' + id, async () => {
    const saved = await androidConnection(store, id);
    const connection = { ...saved };
    const fields = ['path', 'alias', 'store_password', 'key_password'] as const;
    if (fields.some(key => input[key] !== undefined)) {
      const upload = { ...saved?.upload } as AndroidUploadKey;
      for (const key of fields) {
        const value = input[key];
        if (value === undefined || value === '' && key.endsWith('_password')) continue;
        if (typeof value !== 'string' || value.includes('\0') || value.length > 4096) throw new ForemanError('Enter valid upload keystore details.');
        upload[key] = key.endsWith('_password') ? value : value.trim();
      }
      if (fields.some(key => !upload[key]) || upload.alias.startsWith('-')) throw new ForemanError('Enter the keystore path, alias and both passwords.');
      upload.path = await validateUploadPath(store, project, upload);
      const signal = AbortSignal.timeout(20000);
      const tools = await androidBuildTools(undefined, undefined, signal);
      if (!tools.java || !await signingTools(tools.java)) throw new ForemanError('Install the Android SDK and a Java JDK so Foreman can check the upload key.');
      if (!await checkUploadKey(tools.java, upload, signal)) throw new ForemanError('Foreman could not open the upload key. Check its path, alias and both passwords, then save again.');
      connection.upload = upload;
    }
    if (input.play_file !== undefined) {
      if (typeof input.play_file !== 'string' || input.play_file.length > 32768) throw new ForemanError('Choose a Google Play service account JSON key file.');
      connection.play = playKey(input.play_file);
    } else if (input.remove_play === true) delete connection.play;
    await updateSecrets(store, secrets => {
      secrets.projects ??= {};
      (secrets.projects[id] ??= {}).android_release = connection;
    });
    return androidConnectionView(connection);
  });
}

export async function androidReleaseRoutes(store: ForemanStore, releases: ReleaseManager, req: IncomingMessage, res: ServerResponse, match: RegExpMatchArray, method: string) {
  const [, id, action] = match;
  if (action === 'settings' && method === 'GET') {
    const project = await store.getProject(id), signal = AbortSignal.timeout(5000);
    const ref = await androidSource(project, signal).catch(() => undefined);
    const available = Boolean(ref && await androidReleaseSource(project, ref, 0, signal));
    send(res, { available, ...androidConnectionView(await androidConnection(store, id)) });
  } else if (action === 'settings') {
    send(res, await saveAndroidConnection(store, id, await body(req)));
  } else if (action === 'check') {
    send(res, await releases.androidView(id, true));
  } else if (!action) {
    const { notes } = await body(req);
    if (typeof notes !== 'string') throw new ForemanError('Send the reviewed Android tester notes as text.');
    await withReleaseCut(store, id, async () => {
      if (drafting.get(store)?.has(id)) throw new ForemanError('Wait for the tester notes to finish drafting, then review them before cutting.', 409);
      send(res, { state: await releases.start(id, notes, undefined, true) });
    });
  } else if (action === 'push') {
    send(res, { state: await releases.pushNow(id, undefined, true) });
  } else {
    const { file, name } = await releases.androidArtifact(id);
    const handle = await open(file, 'r').catch(() => { throw new ForemanError('The signed bundle is no longer in the cache. Cut another Android release.', 404); });
    try {
      const info = await handle.stat();
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': info.size,
        'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' });
      await pipeline(handle.createReadStream(), res);
    } finally { await handle.close(); }
  }
}
