export type Transport = (url: string, init?: RequestInit) => Promise<Response>;
export async function limitedBytes(response: Response, max: number): Promise<Buffer> {
  if (!response.ok) throw new Error('The download was unavailable.');
  if (Number(response.headers.get('content-length')) > max) { await response.body?.cancel(); throw new Error('The file was too large.'); }
  const reader = response.body?.getReader(); if (!reader) return Buffer.alloc(0);
  let size = 0; const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.length; if (size > max) throw new Error('The file was too large.'); chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  return Buffer.concat(chunks);
}
export const httpReason = (status: number) => status === 401 || status === 403 ? 'check the site, email and API token.' : status === 429 ? 'the service is busy; try again shortly.' : status === 404 ? 'the issue or site could not be found.' : 'the service could not complete the request.';
