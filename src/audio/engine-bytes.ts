// The compiled Rust engine (plugin/wasm, built with `npm run engine:wasm`), fetched once.

import engineUrl from './donkey.wasm?url';

/** How long sound waits for the engine before starting with the TypeScript one instead. */
export const ENGINE_WAIT_MS = 8000;

let bytes: Promise<ArrayBuffer | null> | null = null;

/** Fetches the engine, giving up (null) after `ms`: a stalled download mustn't keep sound from starting. */
export function fetchEngine(url: string, ms: number, get: typeof fetch = fetch): Promise<ArrayBuffer | null> {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), ms);
  return get(url, { signal: stop.signal })
    .then((r) => (r.ok ? r.arrayBuffer() : null))
    .catch(() => null)
    .finally(() => clearTimeout(timer));
}

/**
 * The engine's bytes, or null if they can't be had in time (offline before the first visit
 * finished, a stalled download): the callers then play the TypeScript engine, which sounds the same.
 */
export function engineBytes(get: typeof fetch = fetch): Promise<ArrayBuffer | null> {
  const got = (bytes ??= fetchEngine(engineUrl, ENGINE_WAIT_MS, get).then((b) => {
    if (!b) bytes = null; // try again next time
    return b;
  }));
  // Each caller gets its own copy: one may be handed (transferred) to the audio worklet.
  return got.then((b) => (b ? b.slice(0) : null));
}
