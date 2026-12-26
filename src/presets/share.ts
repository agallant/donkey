// Sharing a sound as a link: the patch, packed into the part of the URL after '#'.
// That part never reaches a server, so a shared sound stays between the people who pass it on.
//
// The packed form is one letter for how it's packed, then base64url:
//   'z' — the patch's JSON, deflated (CompressionStream 'deflate-raw'),
//   'j' — the JSON as it is, for browsers without CompressionStream.
// Opening a link runs the patch through the same checks as an imported file (parseBank).

import { type Patch, parseBank } from './patch';

/** The fragment key: links look like …/donkey/#sound=z… */
export const SHARE_KEY = 'sound';
/** Longest packed sound we accept from a link (a custom table or four make a sound a few KB). */
export const MAX_PACKED = 200_000;
/** Largest unpacked JSON we read, so a small link can't unpack into something huge. */
const MAX_JSON = 1_000_000;

const b64url = (bytes: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const fromB64url = (s: string): Uint8Array => {
  if (!/^[\w-]*$/.test(s)) throw new Error('bad characters');
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

const canDeflate = (): boolean => typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';

async function pipe(bytes: Uint8Array, stream: CompressionStream | DecompressionStream, limit = Infinity): Promise<Uint8Array> {
  const reader = new Blob([bytes as BlobPart]).stream().pipeThrough(stream).getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > limit) {
      void reader.cancel();
      throw new Error('too large');
    }
    parts.push(value);
  }
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** The parts of a patch a link carries (the same fields an exported file has). */
function sharedFields(patch: Patch): Patch {
  const p: Patch = { name: patch.name, category: patch.category, values: patch.values };
  if (patch.tags?.length) p.tags = patch.tags;
  if (patch.macros?.some(Boolean)) p.macros = patch.macros;
  if (patch.tables && Object.keys(patch.tables).length) p.tables = patch.tables;
  if (patch.morph) p.morph = patch.morph;
  return p;
}

/** Packs a patch for a link. `deflate: false` packs it plainly (as browsers without CompressionStream do). */
export async function packSound(patch: Patch, deflate = canDeflate()): Promise<string> {
  const json = new TextEncoder().encode(JSON.stringify(sharedFields(patch)));
  if (deflate) return 'z' + b64url(await pipe(json, new CompressionStream('deflate-raw')));
  return 'j' + b64url(json);
}

/** Unpacks a sound from a link. Throws a readable Error when it can't be opened. */
export async function unpackSound(packed: string): Promise<Patch> {
  if (packed.length > MAX_PACKED) throw new Error('That link is too long to be a Donkey sound.');
  let json: Uint8Array;
  try {
    const bytes = fromB64url(packed.slice(1));
    if (packed[0] === 'j') json = bytes;
    else if (packed[0] === 'z') {
      if (!canDeflate()) throw new Error('This browser can’t open packed sounds.');
      json = await pipe(bytes, new DecompressionStream('deflate-raw'), MAX_JSON);
    } else throw new Error('unknown packing');
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('This browser')) throw err;
    throw new Error('That link is damaged: it may have been cut short when it was copied.');
  }
  if (json.length > MAX_JSON) throw new Error('That link is too long to be a Donkey sound.');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(json);
  } catch {
    throw new Error('That link is damaged: it may have been cut short when it was copied.');
  }
  const [patch] = parseBank(text);
  return patch;
}

/** The link that opens `packed` in the app at `base` (an absolute URL ending in '/'). */
export function shareLink(base: string, packed: string): string {
  return `${base}#${SHARE_KEY}=${packed}`;
}

/** The packed sound in a URL fragment ('#sound=…'), or null when there isn't one. */
export function soundInHash(hash: string): string | null {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const v = params.get(SHARE_KEY);
  return v ? v : null;
}
