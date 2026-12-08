//! Donkey's sound engine, ported from the TypeScript in `src/dsp` for the native plugin. So far
//! this holds the building blocks: parameters (including the effects' parameter list; the effects
//! rack itself comes in a later step), envelopes, LFOs, filters, wavetables, tuning and the load
//! guard. The port follows the original line by line, down to where values are rounded to 32-bit
//! floats, so the two can be compared sample by sample: `tests/golden.rs` checks the built-in
//! wavetables against the TypeScript's, and comparisons of whole renders follow with the synth.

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
pub mod guard;
pub mod wavetables;

pub use generated::{D, P, PARAMS, PARAM_COUNT};
