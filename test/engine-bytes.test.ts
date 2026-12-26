import { describe, expect, it } from 'vitest';
import { fetchEngine } from '../src/audio/engine-bytes';

describe('Fetching the WebAssembly engine', () => {
  it('gives up on a stalled download so the TypeScript engine can play', async () => {
    let aborted = false;
    // A response that never arrives, as on a stalled network, until the request is aborted.
    const stalled = ((_url: string, init?: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new DOMException('aborted', 'AbortError'));
        });
      })) as typeof fetch;
    await expect(fetchEngine('engine.wasm', 20, stalled)).resolves.toBeNull();
    expect(aborted).toBe(true);
  });

  it('gives up on a body that stalls after the headers', async () => {
    const slowBody = ((_url: string, init?: RequestInit) =>
      Promise.resolve({
        ok: true,
        arrayBuffer: () =>
          new Promise<ArrayBuffer>((_, reject) =>
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))),
          ),
      } as Response)) as typeof fetch;
    await expect(fetchEngine('engine.wasm', 20, slowBody)).resolves.toBeNull();
  });

  it('hands over the bytes that arrive in time, and nothing for a failed request', async () => {
    const ok = (() => Promise.resolve(new Response(new Uint8Array([0, 97, 115, 109])))) as typeof fetch;
    const got = await fetchEngine('engine.wasm', 1000, ok);
    expect(got && new Uint8Array(got)).toEqual(new Uint8Array([0, 97, 115, 109]));
    const missing = (() => Promise.resolve(new Response(null, { status: 404 }))) as typeof fetch;
    await expect(fetchEngine('engine.wasm', 1000, missing)).resolves.toBeNull();
  });
});
