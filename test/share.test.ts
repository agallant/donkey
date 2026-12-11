import { describe, expect, it } from 'vitest';
import { FACTORY } from '../src/presets/factory';
import { patchToValues } from '../src/presets/patch';
import { encodeUserTable } from '../src/dsp/resynth';
import { MAX_PACKED, packSound, shareLink, soundInHash, unpackSound } from '../src/presets/share';
import { LIVE_URL, MAX_QR_LINK, shareBase } from '../src/ui/share';

describe('sharing a sound as a link', () => {
  it('opens every factory preset exactly as it was shared, packed or plain', async () => {
    for (const deflate of [true, false]) {
      for (const p of FACTORY) {
        const back = await unpackSound(await packSound(p, deflate));
        expect(back.name).toBe(p.name);
        expect(back.category).toBe(p.category);
        expect(back.tags ?? []).toEqual(p.tags ?? []);
        expect(Array.from(patchToValues(back))).toEqual(Array.from(patchToValues(p)));
      }
    }
  });

  it('keeps macro names and custom tables', async () => {
    const src = FACTORY.find((p) => p.macros?.some(Boolean)) ?? FACTORY[0];
    const back = await unpackSound(await packSound(src));
    expect(back.macros ?? []).toEqual(src.macros ?? []);
    const spectra = new Float32Array(4096).map((_, i) => Math.sin(i * 0.37));
    const table = encodeUserTable(spectra);
    const withTable = { ...src, values: { ...src.values, 'osc1.type': 'Table' }, tables: { osc1: table } };
    const link = shareLink(LIVE_URL, await packSound(withTable));
    expect((await unpackSound(link.split('#sound=')[1])).tables).toEqual({ osc1: table });
  });

  it('makes links short enough for a QR code for every factory preset', async () => {
    for (const p of FACTORY) expect(shareLink(LIVE_URL, await packSound(p)).length).toBeLessThan(MAX_QR_LINK);
  });

  it('only uses characters that survive in a URL', async () => {
    for (const p of FACTORY.slice(0, 20)) expect(await packSound(p)).toMatch(/^[zj][\w-]+$/);
  });

  it('finds the sound in the address and nothing else', () => {
    expect(soundInHash('#sound=zAbC-_1')).toBe('zAbC-_1');
    expect(soundInHash('#other=1&sound=jXY')).toBe('jXY');
    expect(soundInHash('')).toBeNull();
    expect(soundInHash('#sound=')).toBeNull();
    expect(soundInHash('#tab=osc')).toBeNull();
    expect(shareLink('https://example.com/donkey/', 'zAB')).toBe('https://example.com/donkey/#sound=zAB');
  });

  it('turns damaged or hostile links into a readable message', async () => {
    const good = await packSound(FACTORY[3]);
    await expect(unpackSound(good.slice(0, good.length >> 1))).rejects.toThrow(/damaged/);
    await expect(unpackSound('zno+way')).rejects.toThrow(/damaged/);
    await expect(unpackSound('q' + good.slice(1))).rejects.toThrow(/damaged/);
    await expect(unpackSound('z' + 'A'.repeat(MAX_PACKED))).rejects.toThrow(/too long/);
    // Valid packing, but not a patch.
    const notPatch = 'j' + btoa('{"hello":1}').replace(/=+$/, '');
    await expect(unpackSound(notPatch)).rejects.toThrow(/not a Donkey patch/);
  });

  it('will not unpack a small link into something huge', async () => {
    const huge = new TextEncoder().encode(`{"name":"x","values":{},"pad":"${' '.repeat(3_000_000)}"}`);
    const z = new Blob([huge]).stream().pipeThrough(new CompressionStream('deflate-raw'));
    const bytes = new Uint8Array(await new Response(z).arrayBuffer());
    let s = '';
    for (const b of bytes) s += String.fromCharCode(b);
    const packed = 'z' + btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(packed.length).toBeLessThan(MAX_PACKED);
    await expect(unpackSound(packed)).rejects.toThrow(/damaged|too long/);
  });

  it('points links made inside the plugin, or from a local file, at the live app', () => {
    const web = { origin: 'https://agallant.github.io', protocol: 'https:' };
    expect(shareBase(false, web, '/donkey/')).toBe('https://agallant.github.io/donkey/');
    expect(shareBase(false, web, '/donkey/pr-preview/pr-9/')).toBe('https://agallant.github.io/donkey/pr-preview/pr-9/');
    expect(shareBase(true, { origin: 'http://127.0.0.1:47800', protocol: 'http:' }, '/')).toBe(LIVE_URL);
    expect(shareBase(false, { origin: 'null', protocol: 'file:' }, '/')).toBe(LIVE_URL);
  });
});
