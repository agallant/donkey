import { defineConfig } from 'vitest/config';
import { pwa } from './tools/pwa.ts';

// BASE_PATH is set by CI ("/donkey/", "/donkey/pr-preview/pr-N/"); "/" for local dev.
const base = process.env.BASE_PATH || '/';

export default defineConfig({
  base,
  define: {
    __BUILD_SHA__: JSON.stringify((process.env.BUILD_SHA || 'dev').slice(0, 7)),
    __BUILD_LABEL__: JSON.stringify(process.env.BUILD_LABEL || 'local'),
  },
  build: {
    target: 'es2022',
    sourcemap: true,
  },
  worker: { format: 'es' },
  plugins: [
    pwa({
      base,
      name: 'Donkey Synth',
      shortName: 'Donkey',
      description: 'A polyphonic wavetable synthesizer with filters, envelopes, LFOs, a mod matrix and effects.',
      themeColor: '#17181c',
      backgroundColor: '#17181c',
    }),
  ],
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
  },
});
