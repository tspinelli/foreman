import { createPrivateKey, sign } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { withLock } from '../core/files.ts';
import { ForemanError } from '../core/index.ts';
import type { AndroidPlayKey } from '../core/settings.ts';

const host = 'https://androidpublisher.googleapis.com';
const tokenUrl = 'https://oauth2.googleapis.com/token';
const scope = 'https://www.googleapis.com/auth/androidpublisher';
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

export function playKey(source: string): AndroidPlayKey {
  try {
    const { type, client_email, private_key } = JSON.parse(source);
    if (type !== 'service_account' || typeof client_email !== 'string' || typeof private_key !== 'string'
      || !/^[\w.+-]+@[\w.-]+\.gserviceaccount\.com$/.test(client_email)
      || createPrivateKey(private_key).asymmetricKeyType !== 'rsa') throw new Error();
    return { email: client_email, private_key };
  } catch { throw new ForemanError('Choose a Google Play service account JSON key file.'); }
}

class PlayError extends Error {
  readonly missingApp: boolean;
  readonly draft: boolean;
  constructor(message: string, missingApp = false, draft = false) {
    super(message);
    this.missingApp = missingApp;
    this.draft = draft;
  }
}

export function playErrorDetail(error: unknown) {
  // Never include response bodies, request headers or arbitrary exception text in the release log.
  return error instanceof PlayError ? error.message : 'Foreman could not complete the request to Google Play.';
}

type PlayResponse = { error?: { message?: unknown }; access_token?: unknown; id?: unknown; versionCode?: unknown };

async function request(url: string, options: RequestInit, signal: AbortSignal, timeout = 15000, send = fetch) {
  const response = await send(url, { ...options, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]) });
  const data = (await response.json().catch(() => null) ?? {}) as PlayResponse;
  const message = data.error?.message;
  if (!response.ok) throw new PlayError('Google returned HTTP ' + response.status + '.',
    response.status === 404 && url.startsWith(host) && url.endsWith('/edits'),
    response.status === 400 && typeof message === 'string' && /only (?:draft releases|releases with status draft) may be created on (?:a )?draft app/i.test(message));
  return data;
}

async function accessToken(key: AndroidPlayKey, signal: AbortSignal, send: typeof fetch) {
  const iat = Math.floor(Date.now() / 1000);
  const message = [encode({ alg: 'RS256', typ: 'JWT' }), encode({ iss: key.email, scope, aud: tokenUrl, iat, exp: iat + 3600 })].join('.');
  const assertion = message + '.' + sign('RSA-SHA256', Buffer.from(message), key.private_key).toString('base64url');
  const token = await request(tokenUrl, { method: 'POST', body: new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion,
  }) }, signal, 15000, send);
  if (typeof token.access_token !== 'string' || !token.access_token) throw new PlayError('Google Play sign-in did not return an access token.');
  return token.access_token;
}

async function withEdit<T>(key: AndroidPlayKey, app: string, signal: AbortSignal, send: typeof fetch,
  use: (call: (suffix: string, options?: RequestInit, timeout?: number) => Promise<PlayResponse>, edit: string) => Promise<T>) {
  return withLock('play-edit:' + key.email + ':' + app, async () => {
    const token = await accessToken(key, signal, send);
    const path = '/androidpublisher/v3/applications/' + encodeURIComponent(app) + '/edits';
    const authorization = 'Bearer ' + token;
    let committed = false;
    const call = async (suffix: string, options: RequestInit = {}, timeout?: number) => {
      const value = await request(host + suffix, { ...options, headers: { authorization, ...options.headers } }, signal, timeout, send);
      if (suffix.includes(':commit')) committed = true;
      return value;
    };
    const { id } = await call(path, { method: 'POST' });
    if (typeof id !== 'string' || !id) throw new PlayError('Google Play did not open an edit.');
    const edit = path + '/' + encodeURIComponent(id);
    try { return await use(call, edit); }
    finally {
      if (!committed) await request(host + edit, { method: 'DELETE', headers: { authorization } }, AbortSignal.timeout(5000), 5000, send).catch(() => {});
    }
  });
}

export async function checkPlay(key: AndroidPlayKey, app: string, signal: AbortSignal, send = fetch) {
  try { await withEdit(key, app, signal, send, async () => {}); return { status: 'ready' } as const; }
  catch (error) {
    signal.throwIfAborted();
    const status = error instanceof PlayError && error.missingApp ? 'missing' : 'unknown';
    return { status, detail: playErrorDetail(error) };
  }
}

export function uploadToPlay(key: AndroidPlayKey, app: string, bundle: string, code: number, notes: string, signal: AbortSignal, send = fetch) {
  return withEdit(key, app, signal, send, async (call, edit) => {
    const { versionCode } = await call('/upload' + edit + '/bundles?uploadType=media', {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: await openAsBlob(bundle),
    }, 5 * 60_000);
    if (Number(versionCode) !== code) throw new PlayError('Google Play read a different build number.');
    const update = (status: 'completed' | 'draft') => call(edit + '/tracks/internal', {
      method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ track: 'internal', releases: [{
        versionCodes: [String(code)], status, ...(notes ? { releaseNotes: [{ language: 'en-US', text: notes }] } : {}),
      }] }),
    });
    const commit = (draft = false) => call(edit + ':commit' + (draft ? '?changesNotSentForReview=true' : '?changesInReviewBehavior=ERROR_IF_IN_REVIEW'), { method: 'POST' });
    try { await update('completed'); await commit(); return 'uploaded'; }
    catch (error) {
      if (!(error instanceof PlayError && error.draft)) throw error;
      await update('draft'); await commit(true); return 'draft';
    }
  });
}
