/**
 * chunk-fetch.ts — load one block of the boot disk, synchronously.
 *
 * BasiliskII reads its disk from inside Wasm and can't wait for a Promise,
 * so this blocks. A failed read must never be answered with made-up data:
 * the Mac would treat it as real disk contents and could crash or misbehave
 * much later. So retry, and if that doesn't help, throw.
 */

/** Pauses before the 2nd, 3rd and 4th attempts. The Mac is frozen meanwhile. */
export const CHUNK_RETRY_DELAYS_MS = [250, 1000, 3000];

export interface ChunkResponse {
  status: number;
  body: ArrayBuffer | null;
}

export interface ChunkFetchDeps {
  /** One synchronous GET. Throws on a network failure. */
  get(url: string): ChunkResponse;
  sleep(ms: number): void;
}

export function fetchChunk(
  url: string,
  { get, sleep }: ChunkFetchDeps = { get: syncGet, sleep: blockFor },
): Uint8Array {
  let why = "";
  for (let attempt = 0; ; attempt++) {
    try {
      const { status, body } = get(url);
      if (status === 200 && body && body.byteLength > 0) return new Uint8Array(body);
      why = status === 200 ? "empty response" : `HTTP ${status}`;
    } catch (err) {
      why = err instanceof Error ? err.message : String(err);
    }
    if (attempt >= CHUNK_RETRY_DELAYS_MS.length) break;
    sleep(CHUNK_RETRY_DELAYS_MS[attempt]!);
  }
  console.error(`[worker] disk read failed: ${url} (${why})`);
  throw new Error(
    "Part of the Mac's disk couldn't be downloaded. " +
      "Check your connection, then start the Mac again.",
  );
}

function syncGet(url: string): ChunkResponse {
  const xhr = new XMLHttpRequest();
  xhr.open("GET", url, false);
  xhr.responseType = "arraybuffer";
  xhr.send();
  return { status: xhr.status, body: xhr.response as ArrayBuffer | null };
}

function blockFor(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
