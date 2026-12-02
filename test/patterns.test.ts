import { describe, expect, it } from 'vitest';
import { ARP_MODES, defaultValues, pi } from '../src/dsp/params';
import { FACTORY_PATTERNS } from '../src/dsp/patterns';
import { applyPattern, currentPatternName } from '../src/presets/pattern-apply';

describe('applying a pattern', () => {
  it('sets the sequencer and leaves the sound alone', () => {
    const start = defaultValues();
    start[pi('f1.cutoff')] = 1234;
    const out = applyPattern(start, 'Acid Trot');
    expect(out[pi('f1.cutoff')]).toBe(1234);
    expect(ARP_MODES[out[pi('arp.mode')]]).toBe('Seq');
    expect(out[pi('arp.steps')]).toBe(16);
    expect(out[pi('arp.s2.tr')]).toBe(12);
    expect(out[pi('arp.s2.gate')]).toBeLessThan(1); // a short-gate step
    expect(out[pi('arp.s8.prob')]).toBeCloseTo(0.5, 5); // the eighth step is "x+10?"
  });

  it('clears the steps of a longer pattern when a shorter one replaces it', () => {
    const long = applyPattern(defaultValues(), 'Pentatonic Climb');
    expect(long[pi('arp.s12.tr')]).toBe(0);
    const short = applyPattern(applyPattern(defaultValues(), 'Cascade'), 'Waltz Time');
    expect(short[pi('arp.steps')]).toBe(3);
    expect(short[pi('arp.s5.tr')]).toBe(0);
    expect(short[pi('arp.s5.on')]).toBe(1);
  });

  it('recognises each factory pattern once applied', () => {
    for (const p of FACTORY_PATTERNS) expect(currentPatternName(applyPattern(defaultValues(), p.name))).toBe(p.name);
    expect(currentPatternName(defaultValues())).toBeUndefined();
  });
});
