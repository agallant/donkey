// Descriptive tags (and macro names) for the factory presets, kept apart from the sound data.

import type { Patch } from './patch';

type Meta = Pick<Patch, 'tags' | 'macros'>;

export const FACTORY_META: Record<string, Meta> = {
  'Donkey Bass': { tags: ['Warm', 'Mono', 'Punchy'] },
  'Rubber Sub': { tags: ['Dark', 'Mono', 'Soft'] },
  'Reese Tunnel': { tags: ['Dark', 'Wide', 'Gritty'] },
  'Acid Mule': { tags: ['Aggressive', 'Mono', 'Funky'], macros: ['Drive', 'Cutoff'] },
  'Sync Stallion': { tags: ['Bright', 'Aggressive', 'Modern'] },
  'Vowel Lead': { tags: ['Vocal', 'Mono', 'Warm'] },
  'CZ Resonance': { tags: ['Bright', 'Vintage', 'Clean'] },
  'Glass Bells': { tags: ['Bell', 'Bright', 'Clean'] },
  'Tine Piano': { tags: ['Warm', 'Plucky', 'Vintage'] },
  'Barn Organ': { tags: ['Warm', 'Sustained', 'Vintage'] },
  'Savanna Pad': { tags: ['Warm', 'Wide', 'Evolving'], macros: ['Morph', 'Resonance'] },
  'Vowel Choir': { tags: ['Vocal', 'Wide', 'Sustained'] },
  'Glass Drift': { tags: ['Bright', 'Evolving', 'Ambient'] },
  'Dark Matter': { tags: ['Dark', 'Evolving', 'Ambient'] },
  'Pluck Mule': { tags: ['Plucky', 'Bright', 'Clean'] },
  'Comb Harp': { tags: ['Plucky', 'Bell', 'Modern'] },
  'Digi Pluck': { tags: ['Plucky', 'Lo-fi', 'Modern'] },
  'Brass Section': { tags: ['Warm', 'Wide', 'Sustained'] },
  'Analog Strings': { tags: ['Warm', 'Wide', 'Vintage'] },
  'Arp Machine': { tags: ['Rhythmic', 'Bright', 'Modern'] },
  'Wobble Hooves': { tags: ['Aggressive', 'Rhythmic', 'Gritty'] },
  'Rising Tide': { tags: ['Evolving', 'Wide', 'Ambient'] },
  'Hoof Kick': { tags: ['Punchy', 'Percussive', 'Dark'] },
  'Snare Crack': { tags: ['Percussive', 'Punchy', 'Gritty'] },
  'Vocal Wah': { tags: ['Vocal', 'Funky', 'Mono'] },
};

/**
 * Output level trims so every factory preset plays at about the same loudness (see
 * test/presets.test.ts). Generated: run `npm run levels` after adding or editing presets.
 */
export const FACTORY_LEVELS: Record<string, Record<string, number>> = {
  "Donkey Bass": {"amp.level":0.544},
  "Rubber Sub": {"amp.level":0.566},
  "Reese Tunnel": {"amp.level":0.469},
  "Acid Mule": {"amp.level":0.591},
  "Sync Stallion": {"amp.level":0.852},
  "Vowel Lead": {"amp.level":0.905},
  "CZ Resonance": {"amp.level":0.928},
  "Glass Bells": {"amp.level":0.475},
  "Tine Piano": {"amp.level":0.457},
  "Barn Organ": {"amp.level":0.568},
  "Savanna Pad": {"amp.level":0.61},
  "Vowel Choir": {"amp.level":0.715},
  "Glass Drift": {"amp.level":0.682},
  "Dark Matter": {"amp.level":1,"osc1.level":0.878},
  "Pluck Mule": {"amp.level":0.714},
  "Comb Harp": {"amp.level":1},
  "Digi Pluck": {"amp.level":0.847},
  "Brass Section": {"amp.level":0.616},
  "Analog Strings": {"amp.level":0.614},
  "Arp Machine": {"amp.level":1,"osc1.level":0.81},
  "Wobble Hooves": {"amp.level":0.419},
  "Rising Tide": {"amp.level":0.553},
  "Hoof Kick": {"amp.level":0.516},
  "Vocal Wah": {"amp.level":0.58},
};
