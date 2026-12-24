/** What a store's API may take to answer, and how much it may send. */
const TIMEOUT_MS = 15_000;
const MAX_BYTES = 8 * 1024 * 1024;

export interface StoreAnswer { ok: boolean; status: number; text: string }

/**
 * One call to a store's API: no redirect followed, the whole exchange bound in
 * time, the body in size. The hourly sweep makes these calls for one app after
 * the other, so a call that never ends would hold every app's work.
 */
export async function storeRequest(fetchImpl: typeof fetch, url: string, init: RequestInit): Promise<StoreAnswer> {
  const res = await fetchImpl(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (res.body) {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > MAX_BYTES) throw new Error(`The store's answer is larger than ${MAX_BYTES} bytes`);
      chunks.push(chunk);
    }
  }
  return { ok: res.ok, status: res.status, text: Buffer.concat(chunks).toString('utf8') };
}
