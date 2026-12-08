# Donkey plugin

The native version of Donkey for DAWs, built from the same sound engine as the web app.

This folder is a Cargo workspace. So far it holds `dsp`, the sound engine ported from
`src/dsp` to Rust; the plugin wrappers and the release builds come in later steps.

## Keeping the port in step

The Rust engine follows the TypeScript line by line, down to where values are rounded to 32-bit
floats, so the two can be compared sample by sample:

- `npm run plugin:spec` regenerates `dsp/src/generated.rs` (the parameter list and layout) from
  `src/dsp/params.ts`. CI fails if it is out of date.
- `npm run plugin:golden` renders reference output from the TypeScript engine into
  `target/golden`, and `cargo test --release` (run here) compares the port with it.

A change to the TypeScript engine needs the same change in `dsp`, or the golden tests fail.
