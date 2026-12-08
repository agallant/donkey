//! The engine's random numbers. Every part of the engine draws from one generator, in the same
//! order as the TypeScript engine does, so a seeded run of each produces the same sound.

/// mulberry32, as `seeded()` in src/dsp/wavetables.ts: uniform in [0, 1).
#[derive(Clone, Debug)]
pub struct Rng {
    s: u32,
}

impl Rng {
    pub fn new(seed: u32) -> Self {
        Self { s: seed }
    }

    /// Seeded from the clock, for playing (sounds needn't repeat between runs).
    pub fn from_time() -> Self {
        let t = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u32 ^ (d.as_secs() as u32).rotate_left(16))
            .unwrap_or(0x9e37_79b9);
        Self::new(t)
    }

    #[inline]
    pub fn next(&mut self) -> f64 {
        self.s = self.s.wrapping_add(0x6d2b_79f5);
        let mut t = self.s;
        t = (t ^ (t >> 15)).wrapping_mul(t | 1);
        t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
        ((t ^ (t >> 14)) as f64) / 4_294_967_296.0
    }
}
