//! Donkey's sound engine, ported from the TypeScript in `src/dsp` for the native plugin: the
//! building blocks (parameters, envelopes, LFOs, filters, wavetables, tuning, the load guard), the
//! voices, voice allocation, the arpeggiator and step patterns, the synth that runs them, and the
//! effects rack (`fx`, from `src/audio/fx.ts`). The synth follows the original line by line, down
//! to where values are rounded to 32-bit floats, so the two can be compared sample by sample:
//! `tests/golden.rs` checks the built-in wavetables and whole renders of the synth against the
//! TypeScript's. The web app's effects are the browser's own audio nodes, so `fx` reimplements
//! them as Chromium runs them, and `tests/fx_golden.rs` compares it with renders from Chromium.

// The port mirrors the TypeScript closely: index loops stay index loops, and min/max chains keep
// JavaScript's NaN behaviour (which `clamp` doesn't share). Published constants keep their digits.
#![allow(
    clippy::needless_range_loop,
    clippy::manual_clamp,
    clippy::neg_cmp_op_on_partial_ord,
    clippy::excessive_precision,
    clippy::should_implement_trait
)]

pub mod envelope;
pub mod fft;
pub mod filter;
pub mod fx;
pub mod generated;
pub mod js;
pub mod lfo;
pub mod params;
pub mod patterns;
pub mod resynth;
pub mod rng;
pub mod tuning;
pub mod voice;
pub mod alloc;
pub mod synth;
pub mod arp;
pub mod grains;
pub mod guard;
pub mod keys;
pub mod wavetables;

pub use generated::{D, P, PARAMS, PARAM_COUNT};
