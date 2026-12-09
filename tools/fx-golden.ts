// Renders the web app's effects rack in Chromium (through Playwright) for the plugin's effects
// tests (plugin/dsp/tests/fx_golden.rs), which run the same input and settings through the native
// rack and compare. The browser builds the rack from its own audio nodes, so this checks the
// native versions of those nodes against a real implementation.
//
// Needs Playwright: it loads `playwright` from wherever Node finds it, or the module named by
// PLAYWRIGHT_MODULE (CI uses the project's playwright-core dev dependency, which has no browsers of
// its own), and uses Playwright's Chromium unless CHROME_PATH names a browser to launch instead.
//   npm run plugin:fx-golden [dir]      (default dir: plugin/target/fx-golden)

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { type Scenario, testInput, values } from './fx-golden-page';

const dir = resolve(process.argv[2] ?? 'plugin/target/fx-golden');
mkdirSync(dir, { recursive: true });
const FRAMES = 48000;

const sc = (name: string, set: Record<string, number>, extra: Partial<Scenario> = {}): Scenario => ({
  name,
  frames: FRAMES,
  set: { 'fx.comp.on': 0, ...set },
  changes: [],
  direct: false,
  irSeed: 7,
  ...extra,
});

const scenarios: Scenario[] = [
  sc('bypass', {}),
  sc('volume', { 'master.volume': 1 }),
  sc('direct', {}, { direct: true }),
  ...['Soft', 'Hard', 'Fold', 'Tube', 'Crush'].map((_, i) =>
    sc(`dist-${i}`, { 'fx.dist.on': 1, 'fx.dist.type': i, 'fx.dist.drive': 0.5, 'fx.dist.tone': 8000, 'fx.dist.mix': 0.75 }),
  ),
  sc('chorus', { 'fx.chorus.on': 1, 'fx.chorus.rate': 1.5, 'fx.chorus.depth': 0.8, 'fx.chorus.mix': 0.5 }),
  sc('phaser', { 'fx.phaser.on': 1, 'fx.phaser.rate': 0.8, 'fx.phaser.depth': 0.7, 'fx.phaser.feedback': 0.6, 'fx.phaser.mix': 0.5 }),
  sc('delay', { 'fx.delay.on': 1, 'fx.delay.sync': 0, 'fx.delay.time': 120, 'fx.delay.feedback': 0.6, 'fx.delay.pingpong': 0, 'fx.delay.mix': 0.5 }),
  sc('delay-pingpong', { 'fx.delay.on': 1, 'fx.delay.sync': 13, 'global.tempo': 150, 'fx.delay.feedback': 0.5, 'fx.delay.mix': 0.5 }),
  sc('reverb', { 'fx.reverb.on': 1, 'fx.reverb.size': 1.5, 'fx.reverb.damp': 0.4, 'fx.reverb.predelay': 30, 'fx.reverb.mix': 0.5 }),
  sc('reverb-nopre', { 'fx.reverb.on': 1, 'fx.reverb.size': 1.5, 'fx.reverb.damp': 0.4, 'fx.reverb.predelay': 0, 'fx.reverb.mix': 0.5 }),
  sc('reverb-short', { 'fx.reverb.on': 1, 'fx.reverb.size': 0.3, 'fx.reverb.damp': 0, 'fx.reverb.predelay': 0, 'fx.reverb.mix': 0.5 }),
  sc('eq', { 'fx.eq.on': 1, 'fx.eq.low': 6, 'fx.eq.mid': -9, 'fx.eq.midFreq': 1200, 'fx.eq.high': 4 }),
  sc('comp', { 'fx.comp.on': 1, 'fx.comp.amount': 0.7 }),
  sc('limiter', { 'master.volume': 1, 'fx.eq.on': 1, 'fx.eq.low': 15, 'fx.eq.mid': 15, 'fx.eq.midFreq': 300 }),
  sc(
    'changes',
    { 'fx.delay.on': 1, 'fx.delay.sync': 0, 'fx.delay.time': 200, 'fx.chorus.on': 1, 'fx.comp.on': 1 },
    { changes: [{ at: 150, set: { 'fx.delay.time': 90, 'fx.chorus.depth': 1, 'fx.dist.on': 1, 'master.volume': 0.4 } }] },
  ),
  sc('everything', {
    'fx.dist.on': 1,
    'fx.chorus.on': 1,
    'fx.phaser.on': 1,
    'fx.delay.on': 1,
    'fx.reverb.on': 1,
    'fx.eq.on': 1,
    'fx.comp.on': 1,
  }, { direct: true }),
];

/** The little of Playwright this uses. */
interface Playwright {
  chromium: {
    launch(options: { executablePath?: string }): Promise<{
      newPage(): Promise<{
        setContent(html: string): Promise<void>;
        addScriptTag(options: { content: string }): Promise<unknown>;
        evaluate<T, A>(fn: (arg: A) => Promise<T>, arg: A): Promise<T>;
      }>;
      close(): Promise<void>;
    }>;
  };
}

const require = createRequire(resolve('package.json'));
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? 'playwright') as Playwright;
const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
const page = await browser.newPage();
await page.setContent('<!doctype html><title>fx</title>');
await page.addScriptTag({ content: readFileSync(resolve('node_modules/.cache/fx-golden-page.js'), 'utf8') });

const f32 = (chans: ArrayLike<number>[]) => {
  const n = chans[0].length;
  const out = new Float32Array(n * chans.length);
  for (let i = 0; i < n; i++) for (let c = 0; c < chans.length; c++) out[i * chans.length + c] = chans[c][i];
  return Buffer.from(out.buffer);
};

const manifest = [];
for (const s of scenarios) {
  const out = await page.evaluate((sc: Scenario) => (window as unknown as { renderFx: (s: Scenario) => Promise<number[][]> }).renderFx(sc), s);
  writeFileSync(resolve(dir, `${s.name}.f32`), f32(out));
  writeFileSync(resolve(dir, `${s.name}.in.f32`), f32(testInput(s.frames, s.direct)));
  let v = values(s.set);
  const changes = s.changes.map((c) => ({ at: c.at, values: (v = values(c.set, v)) }));
  manifest.push({ name: s.name, frames: s.frames, values: values(s.set), changes, irSeed: s.irSeed });
  console.log(s.name);
}
writeFileSync(resolve(dir, 'manifest.json'), JSON.stringify({ sr: 48000, scenarios: manifest }));
await browser.close();
