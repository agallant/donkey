// Background worker: builds wavetables and reverb impulse responses without blocking the UI.

import { CLASSIC_INDEX, HARMONICS } from '../dsp/params';
import { USER_HARMONICS, analyse, decodeUserTable, encodeUserTable } from '../dsp/resynth';
import { buildAdditive, buildTable, buildUser } from '../dsp/wavetables';
import { impulseResponse } from '../dsp/reverb';
import { encodeWav } from './wav';
import type { FromCompute, ToCompute } from './messages';

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<ToCompute>) => void) | null;
  postMessage(m: FromCompute, transfer: Transferable[]): void;
};

scope.onmessage = (e) => {
  // A dedicated worker only hears from the page that created it (whose messages carry an empty
  // origin); refuse anything claiming to come from elsewhere, and anything malformed.
  if (e.origin && e.origin !== self.location.origin) return;
  const m = e.data;
  if (!m || typeof m !== 'object' || typeof m.id !== 'number') return;
  try {
    if (m.t === 'table') {
      if (!Number.isInteger(m.index) || m.index < 0 || m.index > CLASSIC_INDEX) throw new Error(`No wavetable ${m.index}`);
      const data = buildTable(m.index);
      scope.postMessage({ t: 'table', id: m.id, index: m.index, data }, [data.buffer]);
    } else if (m.t === 'additive') {
      const ok = (x: unknown) => Array.isArray(x) && x.length === HARMONICS && x.every((n) => typeof n === 'number' && Number.isFinite(n));
      if (!ok(m.a) || !ok(m.b) || !Number.isFinite(m.tilt) || !Number.isFinite(m.oddEven)) throw new Error('Bad additive job');
      const data = buildAdditive({ a: m.a, b: m.b, tilt: m.tilt, oddEven: m.oddEven });
      scope.postMessage({ t: 'additive', id: m.id, data }, [data.buffer]);
    } else if (m.t === 'user') {
      const spectra = decodeUserTable(m.data);
      if (!spectra) throw new Error('Bad custom table');
      const data = buildUser(spectra, USER_HARMONICS);
      scope.postMessage({ t: 'user', id: m.id, data }, [data.buffer]);
    } else if (m.t === 'analyse') {
      if (!(m.samples instanceof Float32Array) || !(m.sampleRate >= 8000 && m.sampleRate <= 384000)) throw new Error('Bad sound');
      scope.postMessage({ t: 'analysed', id: m.id, data: encodeUserTable(analyse(m.samples, m.sampleRate)) }, []);
    } else if (m.t === 'ir') {
      const { left, right } = impulseResponse(m.seconds, m.damp, m.sampleRate);
      scope.postMessage({ t: 'ir', id: m.id, left, right }, [left.buffer, right.buffer]);
    } else if (m.t === 'wav') {
      const chunks = (x: unknown): x is Float32Array[] => Array.isArray(x) && x.every((c) => c instanceof Float32Array);
      if (!chunks(m.left) || !chunks(m.right) || m.left.length !== m.right.length || !(m.sampleRate >= 8000 && m.sampleRate <= 384000)) throw new Error('Bad take');
      const data = encodeWav(m.left, m.right, m.sampleRate);
      scope.postMessage({ t: 'wav', id: m.id, data }, [data]);
    } else {
      throw new Error('Unknown job');
    }
  } catch (err) {
    // Always answer, so the page's promise settles and it can retry.
    scope.postMessage({ t: 'error', id: m.id, message: err instanceof Error ? err.message : String(err) }, []);
  }
};
