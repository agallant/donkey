// The compiled Rust engine (plugin/wasm, built with `npm run engine:wasm`), fetched once.

import engineUrl from './donkey.wasm?url';

let bytes: Promise<ArrayBuffer | null> | null = null;

/** The engine's bytes, or null if they can't be had (offline before the first visit finished). */
export function engineBytes(): Promise<ArrayBuffer | null> {
  bytes ??= fetch(engineUrl)
    .then((r) => (r.ok ? r.arrayBuffer() : null))
    .catch(() => null);
  // Each caller gets its own copy: one may be handed (transferred) to the audio worklet.
  return bytes.then((b) => (b ? b.slice(0) : null));
}
