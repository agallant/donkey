# Donkey

A polyphonic wavetable synthesizer that runs in the browser, built for phones and tablets
(and fine on a desktop). Its architecture takes after big modular soft synths: morphing
wavetable oscillators, multimode filters, plenty of envelopes and LFOs, and a modulation matrix
that ties them together. No server, no account: everything runs and stays on your device.
It's also a **plugin for your DAW** (VST3, CLAP and, on macOS, Audio Unit), with the same sound
engine and the same interface.

**Play it:** https://agallant.github.io/donkey/ ·
**Get the plugin:** https://github.com/agallant/donkey/releases/latest (or **Download plugin** in
the app's About screen)

## What's in it

- **4 oscillators** per voice. Each is **Basic** (plain sine, triangle, saw or square with
  pulse width — the Init patch is a plain saw), **FM** (two operators: ratio, index, feedback and
  one-tap starting points like Bell and E-Piano; the index is a mod-matrix target), **Additive**
  (16 paintable harmonic bars in two spectra, A and B, that Position morphs between, plus tilt and
  odd/even) or **Table**: 14 band-limited, morphable tables (Analog,
  Pulse Width, Harmonic Sweep, Formant, Organ, Sync Sweep, Fold, Phase Dist, Odd / Even,
  Partials, Digital, Comb Saw, Grit, Brass), up to 8-voice unison with detune and stereo spread,
  and warp modes: Bend, Squeeze, Sync, Quantize, FM and ring modulation from the previous
  oscillator. **Sample** plays a sound you load or record (up to 4 s) as a cloud of short grains:
  Position picks where in the sound they come from (a mod-matrix target), Scan moves along it by
  itself, Spray scatters the grains, Grain Size and Density shape the cloud, and the keys set the
  pitch (middle C plays the sound as recorded). The sound is saved with the preset.
  Plus a noise source with colour. **Custom tables**: a Table oscillator can be made
  from any sound (load a file, or record a few seconds from the mic): one cycle at 16 points through
  it, pitch-tracked and phase-aligned, which Position sweeps through. It's saved inside the preset.
- **2 filters**, serial or parallel: LP 12/24 (ladder), BP, HP 12/24, Notch, Peak, Comb ±
  and a vowel Formant filter, with drive, key tracking and a dedicated envelope amount.
- **4 DAHDSR envelopes** with curve and velocity, **4 LFOs** (7 shapes, tempo sync, delay,
  fade-in, retrigger, free-running or one shot). **Draw your own shape**: pick *Drawn* and draw
  up to 16 steps with a finger, then turn *Smooth* from stepped to a curve through them. In *One
  Shot* mode an LFO plays its shape once per note and holds the end, so a drawn shape is an
  envelope.
- **16-slot modulation matrix**: 29 sources (envelopes, LFOs, velocity, key, mod wheel, pitch
  bend, pressure, slide, aux, two XY pads, four macro knobs, per-note random, alternate, gate…) to 42
  targets, each slot with a second "scaled by" source. Knobs show a teal ring for how far the
  matrix can move them (an upper bound: routes that cancel each other out still widen it).
- **Live visuals**: the FX tab shows the output as a waveform or a spectrum (so does the small
  display in the header on wider screens; tap it to switch), and while a note plays, every knob the
  matrix moves shows a dot on its teal ring where the modulation has it right now.
- **Filter response graph** showing both filters and their combination as routed, and
  **undo / redo** for every edit and preset change (↶ ↷, or Ctrl/⌘+Z and Ctrl/⌘+Shift+Z).
- **Up to 16 voices**, poly / mono / legato with glide, analog-style drift, an **arpeggiator**
  (up, down, up-down, random, as played, chord; swing, gate, octaves, latch) and a **step
  sequencer** (Seq mode plays the key you hold, transposed per step): up to 32 steps, each with
  transpose, velocity, gate, chance to play, 1–4 repeats and ties, plus two **modulation lanes**:
  each step sets values (draw them across the steps) that reach the mod matrix as Step A and Step B,
  to move a filter, a wavetable position, a level or pan from step to step; tap tempo. 41 **factory
  patterns** (basslines, riffs, arps, chord stabs, odd meters, Euclidean rhythms) apply to any
  sound, and a **pattern chain** plays up to eight of them in turn.
  **Export** (Pattern → Export…) saves what the arp or sequencer plays for a DAW: as a MIDI file,
  or as a **WAV loop** of the sound itself, effects included, with the release and effect tails
  carried round into the start so it loops seamlessly (tails are cut after 8 seconds, so a very long
  delay or reverb can lose its last echoes).
- **Parts** (a closed section at the bottom of the Osc tab): put oscillators in Parts A–D to layer
  sounds or split the keyboard, each with level, pan, key range, MIDI channel, an optional own
  envelope, voice mode (poly, mono or legato per part), Tone, an **FX Send** (keep a bass dry
  under a pad that swims in reverb), and each part takes the keys directly, through the shared arp, or through its **own
  arp pattern** (any factory pattern, at its own rate), so one patch can be a small band with
  different parts playing different patterns.
- **Effects**: distortion (5 types), chorus, phaser, tempo-synced ping-pong delay, reverb, 3-band
  EQ, compressor and an output limiter.
- **Morph between two presets** (Play → Morph): pick another preset to morph into, then turn
  *Morph* to blend every setting from this sound to that one (knobs glide; switches and choices
  change halfway). *Morph By* adds the mod wheel, a macro, an XY pad or Aux to the knob, and in a
  DAW *Morph* is automatable. The target is saved with the patch; *Keep this blend* makes the blend
  a sound of its own.
- **116 factory presets** (and growing: packs of basses, leads, pads and keys, plucks and drums, and
  a **Multis** section of multi-part ensemble patches, marked with a parts badge), tagged by character (Warm, Wide, Plucky…) with search, tag filters,
  favourites and a recent list, each trimmed to the same loudness (`npm run levels` re-trims after
  edits); presets can name their macros; user presets saved on the device, import/export as JSON, **share a sound as a link or QR code** (Presets → Share sound…: the sound
  travels inside the link, so whoever opens it hears it straight away; a Sample oscillator's recording
  makes the link long, and one over about 3 seconds is too long for a link, so export that sound as a file), and a
  "surprise me" randomizer that stays musical: it can mutate the current sound by an amount you
  choose or roll a new one, limited to the oscillators, filters, envelopes, matrix, effects and/or the
  sequence (long-press the 🎲 for its settings).
- **Record a take**: the ● button in the keyboard bar records what you hear (after the effects) to
  a 24-bit WAV, up to 10 minutes; listen back, then share it (where the browser can) or save it.
- **Load meter and overload protection**: the synth's load shows under the voice count. If a slow
  device stays near its limit for a while, the voice limit drops a step until there's room again
  (turn it off under About → Performance).
- **Microtuning** (About → Tuning): equal temperament unless you pick another tuning: just
  intonation, Pythagorean, meantone, Werckmeister III, 19 equal, quarter tones, or any Scala
  `.scl` file, on a root of your choice. It applies to every preset on the device.
- **Playing**: a multi-touch keyboard (strike lower for louder, slide up for pressure, slide
  sideways to glide), pitch bend and mod wheels, hold (sustain), octave shift, XY pads, your
  computer keyboard (A–L, W–P; Z/X for octave) and Web MIDI where the browser supports it (not
  Safari). MIDI covers notes, pitch bend, mod wheel, sustain and aftertouch, plus the expressive
  extras: polyphonic aftertouch, **MPE** (per-note pitch, pressure and CC74 slide) and one mappable
  **Aux** controller such as a ribbon (set under About). Patches can use Pressure, Slide and Aux in
  the mod matrix; they rest at zero, so every patch still plays on a plain keyboard.
  With a MIDI device connected, **MIDI learn** (under About) ties its knobs and faders to any
  knob on screen: tap a knob, move a control. Pairings stay on the device for every patch.
  Controls that already have a job can't be learned: mod wheel (CC1), sustain (CC64), slide
  (CC74), bank select and RPN data (CC0, 6, 32, 38, 98–101), channel-mode messages (CC120 and
  up), and whichever CC is set as Aux. Moving one of those while learning leaves the knob waiting.
  **MIDI clock** (under About): *Follow* takes the tempo from a drum machine, DAW or app sending
  clock, and while it plays (Start / Continue, song position) the arpeggiator and sequencer land
  on its beats: a key pressed late waits for the next step. *Send* sends clock (with Start and
  Stop) to every MIDI output at Donkey's tempo, so other gear follows Donkey.
- **Scale and chord keys**: the *Scale* button in the keyboard bar (*Key* on narrow phones, and
  the Play tab's Voice panel) locks the keys to a key and scale (major, minor, the modes, harmonic
  minor, pentatonics, blues), so there are no wrong notes: shaded keys play the scale note below.
  A chord (octave, fifth, triad, seventh, sus 2, sus 4, ninth) plays from one finger and fits the
  scale; the arpeggiator runs through it. It's applied in the sound engine, so a MIDI keyboard
  and, in the plugin, your DAW's notes follow it too. It stays as it is when you change presets.
- **A quick tour** on the first visit: six cards pointing at the keys, the presets, the dice, the
  sections and the menu. Skip it any time; *Take the tour* in the menu (☰) starts it again.

## Install it

Open the link on your phone or tablet, then:

- **iPhone / iPad (Safari):** Share → *Add to Home Screen*.
- **Android (Chrome):** menu → *Install app* (or *Add to Home screen*).
- **Desktop (Chrome / Edge):** the install icon in the address bar.

After the first visit it works offline. Presets you save live in the browser's storage on that
device; use **Export my presets** in the preset browser to keep a backup (Safari can clear
storage for sites that aren't on the home screen).

### As a plugin

Download the zip for your system from the
[latest release](https://github.com/agallant/donkey/releases/latest): macOS (Apple silicon and
Intel, macOS 11 or later with Safari 15.4 or later), Windows 10 or later, or Linux (x86-64). `INSTALL.txt` inside says which folder each format goes in.

In a DAW the arpeggiator and sequencer follow the project's tempo, and while the transport plays
they land on its beats.

- **macOS:** Audio Unit (Logic, GarageBand), VST3 and CLAP. The plugin isn't notarized by Apple,
  so run the one-line `xattr` command from `INSTALL.txt` once after copying it, or macOS won't
  open it.
- **Windows:** VST3 and CLAP. The download isn't code-signed, so Windows may warn about it. The
  window needs the WebView2 Runtime, which up-to-date Windows includes.
- **Linux:** VST3 and CLAP. The interface opens in your web browser: opening Donkey's window in
  the DAW opens a tab with the full app, which works while that window is open. The window keeps
  a button to open the tab again and, where WebKitGTK 4.1 is installed, one to show the interface
  in the window itself instead.

Every setting is a host parameter you can automate, and patches load and save with the project.

**Moving presets between the app and the plugin.** Both use the same preset files
(`.donkey.json`), recorded sounds and custom tables included. In the preset browser, **Export
sound** or **Export my presets** makes a file, and **Import…** opens one on the other side. In
the app, the file downloads as usual. In the plugin's own window, the plugin saves it to your
Downloads folder and says where. On Linux with the interface in a browser tab, the browser
downloads it. To get a file onto a phone or tablet, use AirDrop, email or a cloud drive.

How it's built and how it plays: [plugin/README.md](plugin/README.md).

## Develop

Needs Node 24 (see `.nvmrc`).

```sh
npm install
npm run dev        # http://localhost:5173
npm test           # DSP, preset and engine tests (headless, no audio device needed)
npm run typecheck
npm run build      # static site in dist/
```

### How it's built

- **TypeScript + Vite**, no UI framework: the interface is generated from one parameter table
  (`src/dsp/params.ts`), so the engine, the UI and the preset format can't drift apart.
- **One sound engine for the app and the plugin.** The audio worklet (`src/audio/worklet.ts`)
  plays the plugin's Rust engine (`plugin/dsp`), compiled to WebAssembly (`plugin/wasm`, built
  into `src/audio/donkey.wasm` with `npm run engine:wasm`; needs Rust and
  `rustup target add wasm32-unknown-unknown`). Control-rate modulation runs every 32 samples,
  audio sample-accurately. The TypeScript engine in `src/dsp/` is the reference the Rust one is
  tested against sample by sample, and what plays in a browser that can't run WebAssembly; About
  shows which one is playing. If the engine can't be fetched within a few seconds, sound starts
  on the TypeScript engine. After any sound change, redo the WebAssembly build:
  `test/wasm.test.ts` compares the committed build with the TypeScript engine on every factory
  preset, with bend, mod wheel, pressure and Aux moving, so it catches most stale builds, but
  not a change those presets and controllers never reach.
- **Wavetables and reverb impulse responses** are computed in a Web Worker
  (`src/audio/compute.worker.ts`) so the UI never stalls. Each table is stored at 10 mip levels
  so high notes don't alias.
- **Effects** use native Web Audio nodes (`src/audio/fx.ts`), which are cheap on phones.
- **PWA**: `tools/pwa.ts` is a small Vite plugin that writes the manifest (scope and start URL
  from `BASE_PATH`) and a service worker that precaches the build. New versions activate at once
  and the app offers a reload.

| Path | What |
| --- | --- |
| `src/dsp/` | Synth engine: params, wavetables, oscillators/voices, filters, envelopes, LFOs, arpeggiator |
| `src/audio/` | AudioContext, worklet, compute worker, effects rack |
| `src/ui/` | Controls, keyboard, displays, preset browser, MIDI and computer-keyboard input |
| `src/presets/` | Patch format, factory presets, user library, randomizer |
| `test/` | Vitest tests |

Changes land through pull requests, reviewed by CodeRabbit and gated by CI, CodeQL and a
Lighthouse audit of a live preview; see [.github/setup/README.md](.github/setup/README.md) for
the pipeline.
