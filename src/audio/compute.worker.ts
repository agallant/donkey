// Background worker: builds wavetables and reverb impulse responses without blocking the UI.

import { buildTable } from '../dsp/wavetables';
import { impulseResponse } from '../dsp/reverb';
import type { FromCompute, ToCompute } from './messages';

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<ToCompute>) => void) | null;
  postMessage(m: FromCompute, transfer: Transferable[]): void;
};

scope.onmessage = (e) => {
  const m = e.data;
  if (m.t === 'table') {
    const data = buildTable(m.index);
    scope.postMessage({ t: 'table', id: m.id, index: m.index, data }, [data.buffer]);
  } else {
    const { left, right } = impulseResponse(m.seconds, m.damp, m.sampleRate);
    scope.postMessage({ t: 'ir', id: m.id, left, right }, [left.buffer, right.buffer]);
  }
};
