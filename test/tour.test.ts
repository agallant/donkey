import { describe, expect, it } from 'vitest';
import { TOUR_STEPS, placeCard } from '../src/ui/tour';

const view = { width: 390, height: 800 };
const card = { width: 340, height: 160 };

describe('first-run tour', () => {
  it('starts with a welcome and points every other card at something', () => {
    expect(TOUR_STEPS[0].target).toBeUndefined();
    for (const s of TOUR_STEPS.slice(1)) expect(s.target).toBeTruthy();
    for (const s of TOUR_STEPS) expect(s.text.length).toBeLessThan(220);
  });

  it('centres a card with nothing to point at', () => {
    expect(placeCard(null, card, view)).toEqual({ top: 320, left: 25 });
  });

  it('puts the card below a target near the top and above one near the bottom', () => {
    const top = placeCard({ top: 10, left: 300, width: 44, height: 44 }, card, view);
    expect(top.top).toBe(64);
    expect(top.left).toBe(390 - 340 - 12); // pushed back on screen
    const bottom = placeCard({ top: 560, left: 0, width: 390, height: 240 }, card, view);
    expect(bottom.top).toBe(560 - 10 - 160);
  });

  it('stays on screen when the target fills it', () => {
    const p = placeCard({ top: 0, left: 0, width: 390, height: 800 }, card, view);
    expect(p.top).toBeGreaterThanOrEqual(12);
    expect(p.top + card.height).toBeLessThanOrEqual(800 - 12);
  });
});
