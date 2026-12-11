//! Sample oscillator (src/dsp/grains.ts): plays a recorded sound as a stream of short overlapping
//! grains. The engine only unpacks sounds; preparing one from a recording happens in the UI.

use crate::resynth::decode_base64;

pub const SAMPLE_RATE: f64 = 22050.0;
pub const MAX_SAMPLE_LENGTH: usize = 22050 * 4;
pub const MIN_SAMPLE_LENGTH: usize = 64;
pub const MAX_GRAINS: usize = 10;
const SAMPLE_ROOT: f64 = 60.0;
const SPRAY_RANGE: f64 = 0.25;
const PREFIX: &str = "s1:";

/// True when a patch's sound string holds a sample (rather than a custom table).
pub fn is_sample(s: &str) -> bool {
    s.starts_with(PREFIX)
}

/// Unpacks a sound from its patch string, or None for anything that isn't one.
pub fn decode_sample(s: &str) -> Option<Vec<f32>> {
    let bytes = decode_base64(s.strip_prefix(PREFIX)?)?;
    let n = bytes.len() / 2;
    if bytes.len() % 2 != 0 || !(MIN_SAMPLE_LENGTH..=MAX_SAMPLE_LENGTH).contains(&n) {
        return None;
    }
    Some(bytes.chunks_exact(2).map(|b| (i16::from_le_bytes([b[0], b[1]]) as f64 / 32767.0) as f32).collect())
}

/// Settings for one block of grains, worked out by the voice from its parameters and modulation.
#[derive(Default, Clone, Copy)]
pub struct GrainBlock {
    pub position: f64,
    pub size: f64,
    pub density: f64,
    pub spray: f64,
    pub scan: f64,
    pub freq: f64,
}

/// The grains of one oscillator in one voice.
#[derive(Clone)]
pub struct Grains {
    at: [f64; MAX_GRAINS],
    inc: [f64; MAX_GRAINS],
    age: [f64; MAX_GRAINS],
    len: [f64; MAX_GRAINS],
    on: [bool; MAX_GRAINS],
    timer: f64,
    scanned: f64,
    seed: u32,
    /// The sound the grains are reading (where it is, and its length).
    src: (usize, usize),
}

impl Default for Grains {
    fn default() -> Self {
        Self {
            at: [0.0; MAX_GRAINS],
            inc: [0.0; MAX_GRAINS],
            age: [0.0; MAX_GRAINS],
            len: [0.0; MAX_GRAINS],
            on: [false; MAX_GRAINS],
            timer: 0.0,
            scanned: 0.0,
            seed: 1,
            src: (0, 0),
        }
    }
}

/// The seed a note's grains start from (the same mix of its start order, key and oscillator as the TypeScript).
pub fn grain_seed(order: u64, note: i32, o: usize) -> u32 {
    (order as u32).wrapping_mul(0x9e37_79b1) ^ ((note + 1) as u32).wrapping_mul(0x85eb_ca6b) ^ (o as u32 + 1)
}

/// Gain that keeps the level about the same whatever the density.
pub fn grain_gain(density: f64) -> f64 {
    1.5 / density.sqrt()
}

impl Grains {
    pub fn reset(&mut self, seed: u32) {
        self.on = [false; MAX_GRAINS];
        self.timer = 0.0;
        self.scanned = 0.0;
        self.seed = if seed == 0 { 1 } else { seed };
    }

    fn random(&mut self) -> f64 {
        let mut s = self.seed;
        s ^= s << 13;
        s ^= s >> 17;
        s ^= s << 5;
        self.seed = s;
        s as f64 / 4294967296.0
    }

    /// Adds `n` samples of grains (unscaled) to `out`.
    pub fn render(&mut self, out: &mut [f32], n: usize, data: &[f32], sr: f64, b: &GrainBlock) {
        let l = data.len();
        let lf = l as f64;
        // A new sound (shorter, say) silences the grains: their places don't fit it.
        let src = (data.as_ptr() as usize, l);
        if src != self.src {
            self.on = [false; MAX_GRAINS];
            self.src = src;
        }
        let root_hz = 440.0 * 2f64.powf((SAMPLE_ROOT - 69.0) / 12.0);
        let rate = (b.freq / root_hz) * (SAMPLE_RATE / sr);
        let len = (b.size * sr).floor().max(16.0);
        let interval = len / b.density;
        let scan_step = (b.scan * SAMPLE_RATE) / sr / lf;
        let spray = b.spray * SPRAY_RANGE;
        for i in 0..n {
            self.timer -= 1.0;
            if self.timer <= 0.0 {
                self.timer += interval;
                let r = self.random();
                if let Some(g) = self.on.iter().position(|on| !on) {
                    let mut start = b.position + self.scanned + (r * 2.0 - 1.0) * spray;
                    start -= start.floor();
                    if start >= 1.0 {
                        start = 0.0;
                    }
                    self.at[g] = start * lf;
                    // The step, less whole trips round the sound: high notes step round it many times.
                    self.inc[g] = rate - lf * (rate / lf).floor();
                    self.age[g] = 0.0;
                    self.len[g] = len;
                    self.on[g] = true;
                }
            }
            let mut v = 0.0;
            for g in 0..MAX_GRAINS {
                if !self.on[g] {
                    continue;
                }
                let x = self.age[g] / self.len[g];
                let w = 4.0 * x * (1.0 - x);
                let p = self.at[g];
                let j = p.floor() as usize;
                let j1 = if j + 1 >= l { 0 } else { j + 1 };
                let s0 = data[j] as f64;
                v += (s0 + (data[j1] as f64 - s0) * (p - j as f64)) * w * w;
                // Both are in [0, l), so one wrap brings the sum back (and rounding can't take it below 0).
                let mut q = p + self.inc[g];
                if q >= lf {
                    q -= lf;
                }
                if q >= lf || q < 0.0 {
                    q = 0.0;
                }
                self.at[g] = q;
                self.age[g] += 1.0;
                if self.age[g] >= self.len[g] {
                    self.on[g] = false;
                }
            }
            out[i] = (out[i] as f64 + v) as f32;
            let mut sc = self.scanned + scan_step;
            sc -= sc.floor();
            if sc >= 1.0 {
                sc = 0.0;
            }
            self.scanned = sc;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_what_the_app_packs() {
        // "s1:" + base64 of 64 little-endian int16s: 0, 32767, -32767, 0, ...
        let mut bytes = Vec::new();
        for i in 0..64 {
            let v: i16 = [0, 32767, -32767, 0][i % 4];
            bytes.extend_from_slice(&v.to_le_bytes());
        }
        const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut s = String::from("s1:");
        for c in bytes.chunks(3) {
            let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
            for k in 0..=c.len() {
                s.push(T[(n >> (18 - 6 * k) & 63) as usize] as char);
            }
        }
        let d = decode_sample(&s).unwrap();
        assert_eq!(d.len(), 64);
        assert_eq!((d[0], d[1], d[2]), (0.0, 1.0, -1.0));
        assert!(decode_sample("s1:AAAA").is_none(), "too short");
        assert!(decode_sample("u1:AAAA").is_none());
    }

    #[test]
    fn grains_stay_in_the_sound_and_sound_steady() {
        let data: Vec<f32> = (0..2000).map(|i| ((i as f64) * 0.05).sin() as f32).collect();
        let mut g = Grains::default();
        g.reset(grain_seed(3, 60, 0));
        let b = GrainBlock { position: 0.97, size: 0.05, density: 8.0, spray: 1.0, scan: -1.0, freq: 523.25 };
        let mut out = vec![0.0f32; 4800];
        for k in 0..150 {
            g.render(&mut out[k * 32..(k + 1) * 32], 32, &data, 48000.0, &b);
        }
        assert!(out.iter().all(|x| x.is_finite() && x.abs() < 10.0));
        assert!(out[2400..].iter().any(|x| x.abs() > 0.1), "grains keep coming");
    }

    #[test]
    fn a_shorter_sound_mid_note_silences_the_old_grains() {
        let long: Vec<f32> = (0..96000).map(|i| ((i as f64) * 0.05).sin() as f32).collect();
        let short: Vec<f32> = (0..2400).map(|i| ((i as f64) * 0.05).sin() as f32).collect();
        let mut g = Grains::default();
        g.reset(grain_seed(1, 60, 0));
        let b = GrainBlock { position: 0.95, size: 0.3, density: 4.0, spray: 0.0, scan: 0.0, freq: 261.63 };
        let mut out = vec![0.0f32; 128];
        for _ in 0..20 {
            g.render(&mut out, 128, &long, 48000.0, &b);
        }
        for _ in 0..40 {
            g.render(&mut out, 128, &short, 48000.0, &b);
            assert!(out.iter().all(|x| x.is_finite()));
        }
    }

    #[test]
    fn a_huge_pitch_stays_inside_a_tiny_sound() {
        let data: Vec<f32> = (0..65).map(|i| ((i as f64) * 0.3).sin() as f32).collect();
        // Steps of about 1e16 samples, where subtracting whole lengths after the step lost precision.
        let root_hz = 440.0 * 2f64.powf((SAMPLE_ROOT - 69.0) / 12.0);
        for k in 0..100 {
            let freq = 10f64.powf(15.95 + k as f64 * 0.0005) * root_hz * (44100.0 / SAMPLE_RATE);
            let mut g = Grains::default();
            g.reset(7);
            let b = GrainBlock { position: 0.0, size: 0.02, density: 8.0, spray: 0.0, scan: 0.0, freq };
            let mut out = vec![0.0f32; 256];
            g.render(&mut out, 256, &data, 44100.0, &b);
            assert!(out.iter().all(|x| x.is_finite()));
        }
    }
}
