import { describe, expect, it } from 'vitest';
import { engineBytes, fetchEngine } from '../src/audio/engine-bytes';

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

  it('fetches once for every caller, gives each its own copy, and tries again after a failure', async () => {
    let calls = 0;
    let fail = true;
    const get = (() => {
      calls++;
      return Promise.resolve(fail ? new Response(null, { status: 503 }) : new Response(new Uint8Array([1, 2, 3])));
    }) as typeof fetch;
    // A failure isn't kept: the next start asks again.
    await expect(engineBytes(get)).resolves.toBeNull();
    fail = false;
    const [a, b] = await Promise.all([engineBytes(get), engineBytes(get)]);
    expect(calls).toBe(2);
    expect(a && new Uint8Array(a)).toEqual(new Uint8Array([1, 2, 3]));
    expect(a).not.toBe(b); // one may be transferred to the worklet without emptying the other
    // Once had, the bytes are kept.
    await engineBytes(get);
    expect(calls).toBe(2);
  });
});
