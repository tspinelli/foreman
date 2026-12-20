import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, copyFile, lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { safePath } from '../core/files.ts';
import type { AndroidUploadKey } from '../core/settings.ts';

const exec = promisify(execFile);
const systemEnv = { PATH: '/usr/bin:/bin', LC_ALL: 'C' };
const manifest = 'base/manifest/AndroidManifest.xml';
const output = 'android/app/build/outputs/bundle/release/app-release.aab';
const signature = /^META-INF\/(?:MANIFEST\.MF|[\w.-]+\.(?:SF|RSA|DSA|EC)|SIG-[\w.-]+)$/i;

export async function signingTools(java: string) {
  return Promise.all(['keytool', 'jarsigner'].map(tool => access(join(java, 'bin', tool), constants.X_OK))).then(() => true, () => false);
}

function keyCommand(java: string, tool: string, args: string[], key: AndroidUploadKey, signal: AbortSignal, cwd = '/') {
  return exec(join(java, 'bin', tool), ['-keystore', key.path, '-storepass:env', 'FOREMAN_STORE_PASSWORD', '-keypass:env', 'FOREMAN_KEY_PASSWORD', ...args],
  { cwd, timeout: 120000, signal, env: { ...systemEnv, FOREMAN_STORE_PASSWORD: key.store_password, FOREMAN_KEY_PASSWORD: key.key_password } });
}

export async function checkUploadKey(java: string, key: AndroidUploadKey, signal: AbortSignal) {
  return keyCommand(java, 'keytool', ['-certreq', '-alias', key.alias], key, signal).then(() => true, () => false);
}

export async function clearAndroidBundle(cwd: string) {
  await rm(await safePath(cwd, output), { force: true });
}

export async function signAndroidBundle(cwd: string, file: string, java: string, key: AndroidUploadKey,
  expected: { app: string; code: number; version: string }, signal: AbortSignal, reserve: () => Promise<void>) {
  const src = await safePath(cwd, output);
  if (!(await lstat(src).catch(() => undefined))?.isFile()) throw new Error('Gradle did not produce app-release.aab. Check the Android build output.');
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(dirname(file), '.sign-'));
  const bundle = join(stage, 'release.aab');
  const run = (tool: string, args: string[]) => exec('/usr/bin/' + tool, args, { cwd: stage, env: systemEnv, signal, timeout: 120000, encoding: 'buffer' });
  try {
    await copyFile(src, bundle, constants.COPYFILE_EXCL);
    const entries = (await run('unzip', ['-Z1', bundle])).stdout.toString().split('\n');
    const oldSignatures = entries.filter(entry => signature.test(entry));
    if (oldSignatures.length) await run('zip', ['-d', bundle, ...oldSignatures]);
    if (entries.filter(entry => entry === manifest).length !== 1) throw new Error('Manifest is missing or duplicated.');
  } catch {
    await rm(stage, { recursive: true, force: true });
    throw new Error('Foreman could not prepare the Gradle bundle for signing. Check the Android build output.');
  }
  try {
    signal.throwIfAborted();
    await reserve();
    await keyCommand(java, 'jarsigner', ['-sigfile', 'FOREMAN', bundle, key.alias], key, signal, stage)
      .catch(() => { throw new Error('Foreman could not sign the bundle. Check the upload key in Project settings.'); });
    const verified = await exec(join(java, 'bin/jarsigner'), ['-verify', bundle], { cwd: stage, env: systemEnv, signal, timeout: 120000 })
      .then(result => /^jar verified\.$/m.test(result.stdout), () => false);
    if (!verified) throw new Error('Foreman could not verify the signed Android bundle.');
    const actual = await run('unzip', ['-p', bundle, manifest]).then(result => bundleIdentity(result.stdout)).catch(() => undefined);
    if (!actual || actual.app !== expected.app || actual.code !== expected.code || actual.version !== expected.version) {
      throw new Error('The signed bundle has a different app id or version. Check the Android manifest and Gradle settings.');
    }
    signal.throwIfAborted();
    await rename(bundle, file);
  } finally { await rm(stage, { recursive: true, force: true }); }
}

// AAPT2 stores the compiled base manifest as an XmlNode, not as text XML.
function* fields(bytes: Buffer = Buffer.alloc(0)): Generator<[number, number | Buffer]> {
  let offset = 0;
  function varint() {
    let value = 0;
    for (let shift = 0; shift < 70 && offset < bytes.length; shift += 7) {
      const byte = bytes[offset++];
      value += (byte & 127) * 2 ** shift;
      if (!(byte & 128)) return value;
    }
    throw new Error('Invalid manifest varint.');
  }
  while (offset < bytes.length) {
    const tag = varint(), field = Math.floor(tag / 8), type = tag % 8;
    if (type === 0) { yield [field, varint()]; continue; }
    const length = type === 2 ? varint() : type === 1 ? 8 : type === 5 ? 4 : NaN;
    if (!Number.isSafeInteger(length) || offset + length > bytes.length) throw new Error('Invalid manifest field.');
    if (type === 2) yield [field, bytes.subarray(offset, offset + length)];
    offset += length;
  }
}

export function bundleIdentity(bytes: Buffer) {
  const get = (msg: Buffer | undefined, number: number) => [...fields(msg)].find(([id]) => id === number)?.[1];
  const child = (msg: Buffer | undefined, number: number) => {
    const value = get(msg, number);
    return Buffer.isBuffer(value) ? value : undefined;
  };
  const element = child(bytes, 1);
  if (child(element, 3)?.toString() !== 'manifest') return;
  const values = new Map<string, string>();
  for (const [field, attribute] of fields(element)) {
    if (field !== 4 || !Buffer.isBuffer(attribute)) continue;
    const name = child(attribute, 2)?.toString();
    const ns = child(attribute, 1)?.toString() ?? '';
    if (!(name === 'package' && !ns || (name === 'versionName' || name === 'versionCode' || name === 'versionCodeMajor') && ns === 'http://schemas.android.com/apk/res/android')) continue;
    if (values.has(name)) return;
    const compiled = child(attribute, 6), primitive = child(compiled, 7);
    const value = get(primitive, 6) ?? get(primitive, 7) ?? child(child(compiled, 2) ?? child(compiled, 3), 1)?.toString()
      ?? (!compiled ? child(attribute, 3)?.toString() : undefined);
    if (value === undefined) return;
    values.set(name, String(value));
  }
  if (Number(values.get('versionCodeMajor') ?? 0) !== 0) return;
  return { app: values.get('package'), code: Number(values.get('versionCode')), version: values.get('versionName') };
}
