# Donkey plugin

The native version of Donkey for DAWs, built from the same sound engine as the web app.

This folder is a Cargo workspace:

- `dsp`: the sound engine, ported from `src/dsp` to Rust.
- `donkey`: the plugin. [nih-plug](https://github.com/robbert-vdh/nih-plug) provides the CLAP
  plugin, and [clap-wrapper](https://github.com/free-audio/clap-wrapper) (through the
  `clap-wrapper` crate) adds VST3 and Audio Unit entry points to the same library.

## Building the plugin

```sh
cd plugin && cargo build --release -p donkey && cd ..
npm run plugin:bundle -- plugin/target/release/libdonkey.so plugin/target/bundle   # .dylib on macOS, donkey.dll on Windows
```

That writes `Donkey.clap` and `Donkey.vst3` (plus `Donkey.component` on macOS) to
`plugin/target/bundle`. Copy them to the host's plugin folder, e.g. `~/.clap` and `~/.vst3` on
Linux, `~/Library/Audio/Plug-Ins/{CLAP,VST3,Components}` on macOS (sign them first with
`codesign --force --sign - <bundle>`), or `C:\Program Files\Common Files\{CLAP,VST3}` on Windows.
The **Plugin** workflow builds all three platforms, runs the CLAP, VST3 and Audio Unit
validators, and keeps the bundles as a downloadable artifact.

How the plugin plays:

- Every synth setting is a host parameter (named like "Osc 1 Level", grouped by section), mapped
  with the same knob curves as the web app, so automation moves like the on-screen knob.
- MIDI works as in the web app (MPE, poly and channel pressure, the Aux controller), plus CLAP
  note expressions for per-note pitch, pressure and brightness.
- The host's tempo drives the arpeggiator, synced LFOs and delay while the host reports one.
- Effects run in 128-frame blocks like Web Audio, and the output limiter looks 6 ms ahead, so the
  plugin reports 128 frames plus 6 ms of latency (416 frames at 48 kHz) for the host to compensate.
  The compressor's own look-ahead delays only its wet signal, as in the web app, so it isn't
  reported.
  The synth renders in its 32-frame control blocks whatever the host's buffer size, so a patch
  sounds the same at any buffer size; each note starts at the beginning of its block (at most
  0.7 ms early at 48 kHz).
- Wavetables and reverb impulse responses are built on a background thread; nothing on the
  audio thread waits for them.

## Keeping the port in step

The Rust engine follows the TypeScript line by line, down to where values are rounded to 32-bit
floats, so the two can be compared sample by sample:

- `npm run plugin:spec` regenerates `dsp/src/generated.rs` (the parameter list and layout) from
  `src/dsp/params.ts`. CI fails if it is out of date.
- `npm run plugin:golden` renders reference output from the TypeScript engine into
  `target/golden`, and `cargo test --release` (run here) compares the port with it: the
  built-in wavetables, and seeded scenarios played through the whole synth (notes, the arpeggiator,
  modulation, MPE, tuning...) compared sample by sample.
- `npm run plugin:fx-golden` renders the web app's effects rack in Chromium (it needs Playwright,
  which isn't a project dependency) into `target/fx-golden`, for `tests/fx_golden.rs`. The web
  app builds its effects from the browser's audio nodes, so `dsp/src/fx` reimplements those nodes
  the way Chromium runs them, and the test holds each scenario to a floor on the
  signal-to-error ratio. CI runs it on Linux with the runner's Chrome.

A change to the TypeScript engine needs the same change in `dsp`, or the golden tests fail.
