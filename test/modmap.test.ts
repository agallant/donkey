import { describe, expect, it } from 'vitest';
import { DEST_NAMES, SOURCES, pi } from '../src/dsp/params';
import { ModMap } from '../src/ui/modmap';
import { Store } from '../src/ui/store';

describe('ModMap', () => {
  it('reports the range the matrix can move a parameter', async () => {
    const s = new Store();
    for (let k = 1; k <= 16; k++) s.set(pi(`mod${k}.src`), 0);
    const m = new ModMap(s);
    const cutoff = pi('f1.cutoff');
    let seen: { lo: number; hi: number } | undefined;
    m.watch(cutoff, (r) => (seen = r));
    expect(seen).toBeUndefined();
    s.set(pi('mod1.src'), SOURCES.indexOf('LFO 1')); // bipolar
    s.set(pi('mod1.dst'), DEST_NAMES.indexOf('F1 Cutoff'));
    s.set(pi('mod1.amt'), 0.3);
    s.set(pi('mod2.src'), SOURCES.indexOf('Env 2')); // unipolar
    s.set(pi('mod2.dst'), DEST_NAMES.indexOf('F1 Cutoff'));
    s.set(pi('mod2.amt'), -0.2);
    await Promise.resolve();
    expect(seen?.lo).toBeCloseTo(-0.5);
    expect(seen?.hi).toBeCloseTo(0.3);
  });
});
