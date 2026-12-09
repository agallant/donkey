//! Microtuning (src/dsp/tuning.ts). Scales are read and turned into a key table by the UI; the
//! engine only needs the table, and equal temperament as the fallback.

pub const KEYS: usize = 128;

/// Equal temperament: each key plays itself.
pub fn equal_table() -> [f32; KEYS] {
    std::array::from_fn(|k| k as f32)
}
