//! Donkey's sound engine, ported from the TypeScript in `src/dsp` (and the effects rack in
//! `src/audio/fx.ts`) for the native plugin. The port follows the original line by line, down to
//! where values are rounded to 32-bit floats, so golden tests can compare the two sample by
//! sample (see `tests/golden.rs`). A change to the TypeScript engine needs the same change here.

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
pub mod guard;
pub mod wavetables;

pub use generated::{D, P, PARAMS, PARAM_COUNT};
