//! Mip-mapped single-cycle wavetables (src/dsp/wavetables.ts).

use crate::fft::fft;
use crate::generated::{CLASSIC_INDEX, HARMONICS};
use crate::js;
use crate::rng::Rng;
use std::f64::consts::PI;
use std::sync::OnceLock;

pub const TABLE_SIZE: usize = 2048;
pub const FRAME_STRIDE: usize = TABLE_SIZE + 1;
pub const FRAMES: usize = 16;
pub const LEVELS: usize = 10;
pub const TABLE_LENGTH: usize = LEVELS * FRAMES * FRAME_STRIDE;
const HALF: usize = TABLE_SIZE / 2;
const TWO_PI: f64 = PI * 2.0;

/// Highest harmonic kept at a mip level.
pub const fn level_harmonics(level: usize) -> usize {
    512 >> level
}

fn saw_amp(h: usize) -> f64 {
    ((if h & 1 == 1 { 1.0 } else { -1.0 }) * 2.0) / (PI * h as f64)
}

fn classic_shape(shape: usize, h: usize, cos: &mut [f64], sin: &mut [f64], w: f64) {
    let hf = h as f64;
    match shape {
        0 => {
            if h == 1 {
                sin[h] += w;
            }
        }
        1 => {
            if h & 1 == 1 {
                let sign = if ((h - 1) / 2) & 1 == 1 { -1.0 } else { 1.0 };
                sin[h] += (w * 8.0 * sign) / (PI * PI * hf * hf);
            }
        }
        2 => sin[h] += w * saw_amp(h),
        3 => {
            if h & 1 == 1 {
                sin[h] += (w * 4.0) / (PI * hf);
            }
        }
        _ => cos[h] += (w * 2.0 * (PI * hf * 0.1).sin()) / (PI * hf) * 1.6,
    }
}

const VOWELS: [[f64; 3]; 5] = [
    [800.0, 1150.0, 2900.0],
    [400.0, 1700.0, 2600.0],
    [300.0, 2300.0, 3000.0],
    [450.0, 800.0, 2830.0],
    [325.0, 700.0, 2530.0],
];

struct Grit {
    a: Vec<f64>,
    p: Vec<f64>,
}

fn grit_sets() -> &'static [Grit; 4] {
    static SETS: OnceLock<[Grit; 4]> = OnceLock::new();
    SETS.get_or_init(|| {
        let mut rnd = Rng::new(1234);
        std::array::from_fn(|_| {
            let mut a = vec![0.0; HALF];
            let mut p = vec![0.0; HALF];
            for h in 1..HALF {
                a[h] = (rnd.next() * rnd.next()) / (h as f64).powf(0.75);
                p[h] = rnd.next() * TWO_PI;
            }
            Grit { a, p }
        })
    })
}

/// How a table describes its frames: by spectrum or by waveform.
enum Def<'a> {
    Spectrum(Box<dyn FnMut(f64, &mut [f64], &mut [f64]) + 'a>),
    Wave(fn(f64, f64) -> f64),
}

fn builtin(index: usize) -> Def<'static> {
    match index {
        // Analog
        0 => Def::Spectrum(Box::new(|t, cos, sin| {
            let x = t * 4.0;
            let i = (x.floor() as usize).min(3);
            let f = x - i as f64;
            for h in 1..HALF {
                classic_shape(i, h, cos, sin, 1.0 - f);
                classic_shape(i + 1, h, cos, sin, f);
            }
        })),
        // Pulse Width
        1 => Def::Spectrum(Box::new(|t, cos, _| {
            let d = 0.5 - t * 0.48;
            for h in 1..HALF {
                cos[h] = (2.0 * (PI * h as f64 * d).sin()) / (PI * h as f64);
            }
        })),
        // Harmonic Sweep
        2 => Def::Spectrum(Box::new(|t, _, sin| {
            let hc = 4.0 * 2f64.powf(t * 5.0);
            for h in 1..HALF {
                sin[h] = saw_amp(h) / (1.0 + (h as f64 / hc).powf(4.0));
            }
        })),
        // Formant
        3 => Def::Spectrum(Box::new(|t, _, sin| {
            let x = t * (VOWELS.len() - 1) as f64;
            let i = (x.floor() as usize).min(VOWELS.len() - 2);
            let f = x - i as f64;
            let fm: [f64; 3] = std::array::from_fn(|k| VOWELS[i][k] + (VOWELS[i + 1][k] - VOWELS[i][k]) * f);
            let f0 = 110.0;
            for h in 1..HALF {
                let hz = h as f64 * f0;
                let mut a = 0.0;
                for k in 0..3 {
                    let bw = 70.0 + 40.0 * k as f64;
                    let d = (hz - fm[k]) / bw;
                    a += (if k == 0 { 1.0 } else if k == 1 { 0.6 } else { 0.3 }) / (1.0 + d * d);
                }
                sin[h] = (a / (h as f64).sqrt()) * (if h & 1 == 1 { 1.0 } else { -1.0 });
            }
        })),
        // Organ
        4 => Def::Spectrum(Box::new(|t, _, sin| {
            const REGS: [[f64; 7]; 5] = [
                [8.0, 8.0, 8.0, 0.0, 0.0, 0.0, 0.0],
                [8.0, 0.0, 8.0, 0.0, 0.0, 0.0, 0.0],
                [8.0, 8.0, 8.0, 8.0, 0.0, 0.0, 0.0],
                [8.0, 6.0, 8.0, 6.0, 4.0, 4.0, 4.0],
                [6.0, 8.0, 8.0, 8.0, 8.0, 8.0, 8.0],
            ];
            const HARMS: [usize; 7] = [1, 2, 3, 4, 5, 6, 8];
            let x = t * (REGS.len() - 1) as f64;
            let i = (x.floor() as usize).min(REGS.len() - 2);
            let f = x - i as f64;
            for (k, &h) in HARMS.iter().enumerate() {
                let level = REGS[i][k] + (REGS[i + 1][k] - REGS[i][k]) * f;
                sin[h] += if level > 0.0 { 10f64.powf(((level - 8.0) * 3.0) / 20.0) } else { 0.0 };
            }
        })),
        // Sync Sweep
        5 => Def::Wave(|t, ph| {
            let r = 1.0 + t * 7.0;
            let x = (ph * r) % 1.0;
            (1.0 - 2.0 * x) * (1.0 - ph * 0.15)
        }),
        // Fold
        6 => Def::Wave(|t, ph| {
            let g = 1.6 + t * 5.0;
            ((PI / 2.0) * g * (TWO_PI * ph).sin()).sin()
        }),
        // Phase Dist
        7 => Def::Wave(|t, ph| {
            let r = 1.0 + t * 14.0;
            (1.0 - ph) * (TWO_PI * r * ph).cos() - (1.0 - ph) * 0.5
        }),
        // Odd / Even
        8 => Def::Spectrum(Box::new(|t, _, sin| {
            for h in 1..HALF {
                let odd = if h & 1 == 1 { 1.0 } else { 0.0 };
                let even = if h == 1 || h & 1 == 0 { 1.0 } else { 0.0 };
                let w = if t < 0.5 {
                    odd + (1.0 - odd) * t * 2.0
                } else if h & 1 == 1 && h != 1 {
                    2.0 - t * 2.0
                } else {
                    even
                };
                sin[h] = (w * 2.0) / (PI * h as f64);
            }
        })),
        // Partials
        9 => Def::Spectrum(Box::new(|t, _, sin| {
            let c = 2.5 + t * 21.0;
            sin[1] = 0.6;
            for h in 1..64 {
                let d = (h as f64 - c) / 0.7;
                sin[h] += (-d * d).exp();
            }
        })),
        // Digital
        10 => Def::Wave(|t, ph| {
            let steps = js::round(2f64.powf(4.6 - t * 3.6)).max(2.0);
            let q = (ph * steps).floor() / steps;
            let v = 1.0 - 2.0 * (q + 0.5 / steps);
            let levels = 3.0 + js::round((1.0 - t) * 13.0);
            js::round(v * levels) / levels
        }),
        // Comb Saw
        11 => Def::Spectrum(Box::new(|t, _, sin| {
            let period = 2.0 + t * 10.0;
            for h in 1..HALF {
                let peak = (0.5 + 0.5 * ((TWO_PI * h as f64) / period).cos()).powf(2.0);
                sin[h] = (0.15 + 0.85 * peak) / (h as f64).powf(0.55);
            }
        })),
        // Grit
        12 => Def::Spectrum(Box::new(|t, cos, sin| {
            let sets = grit_sets();
            let x = t * 3.0;
            let i = (x.floor() as usize).min(2);
            let f = x - i as f64;
            let (a, b) = (&sets[i], &sets[i + 1]);
            for h in 1..HALF {
                cos[h] = a.a[h] * a.p[h].cos() * (1.0 - f) + b.a[h] * b.p[h].cos() * f;
                sin[h] = a.a[h] * a.p[h].sin() * (1.0 - f) + b.a[h] * b.p[h].sin() * f;
            }
        })),
        // Brass
        13 => Def::Spectrum(Box::new(|t, _, sin| {
            let bright = 3.0 + t * 17.0;
            for h in 1..HALF {
                let hf = h as f64;
                let hump = 1.0 + 1.2 * (-((hf - 4.5) / 2.2).powf(2.0)).exp();
                let even_cut = if h % 2 == 0 { 1.0 - 0.25 * (1.0 - t) } else { 1.0 };
                let fund = if h == 1 { 0.7 } else { 1.0 };
                sin[h] = (fund * even_cut * hump * (-(hf / bright).powf(2.0)).exp()) / hf.powf(0.9);
            }
        })),
        // Basic oscillators: frame 0 sine, 1 triangle, 2 saw.
        CLASSIC_INDEX => Def::Spectrum(Box::new(|t, cos, sin| {
            let f = js::round(t * (FRAMES - 1) as f64) as usize;
            for h in 1..HALF {
                classic_shape(f.min(2), h, cos, sin, 1.0);
            }
        })),
        _ => panic!("No wavetable {index}"),
    }
}

/// Builds the full mip-mapped table for one wavetable index.
pub fn build_table(index: usize) -> Vec<f32> {
    build_from_def(builtin(index))
}

/// What an additive oscillator needs to know to make its table.
#[derive(Clone, Debug, PartialEq)]
pub struct AdditiveSpec {
    pub a: [f64; HARMONICS],
    pub b: [f64; HARMONICS],
    pub tilt: f64,
    pub odd_even: f64,
}

/// Harmonic amplitudes (index 0 = fundamental) at morph position t, after tilt and odd/even.
pub fn additive_amps(s: &AdditiveSpec, t: f64, out: &mut [f64; HARMONICS]) {
    for i in 0..HARMONICS {
        let h = (i + 1) as f64;
        let base = s.a[i] + (s.b[i] - s.a[i]) * t;
        let tilt = h.powf(s.tilt);
        let family = if (i + 1) & 1 == 1 { 1.0 - (-s.odd_even).max(0.0) } else { 1.0 - s.odd_even.max(0.0) };
        out[i] = base * tilt * family;
    }
}

/// Reads an oscillator's additive settings out of a full parameter array (`osc` 0-based).
pub fn additive_spec(values: &[f32], osc: usize) -> AdditiveSpec {
    let k = format!("osc{}", osc + 1);
    let get = |id: String| values[crate::params::index_of(&id).expect("additive param")] as f64;
    AdditiveSpec {
        a: std::array::from_fn(|h| get(format!("{k}.addA{}", h + 1))),
        b: std::array::from_fn(|h| get(format!("{k}.addB{}", h + 1))),
        tilt: get(format!("{k}.addTilt")),
        odd_even: get(format!("{k}.addOdd")),
    }
}

/// An additive oscillator's table: 16 frames morphing from spectrum A to spectrum B.
pub fn build_additive(s: &AdditiveSpec) -> Vec<f32> {
    let mut amps = [0.0; HARMONICS];
    build_from_def(Def::Spectrum(Box::new(move |t, _, sin| {
        additive_amps(s, t, &mut amps);
        for h in 1..=HARMONICS {
            sin[h] = amps[h - 1];
        }
    })))
}

/// A custom table from per-frame spectra (resynth.rs): per frame, `harmonics` cos/sin pairs.
pub fn build_user(spectra: &[f32], harmonics: usize) -> Vec<f32> {
    build_from_def(Def::Spectrum(Box::new(move |t, cos, sin| {
        let base = js::round(t * (FRAMES - 1) as f64) as usize * harmonics * 2;
        let mut h = 1;
        while h <= harmonics && h < HALF {
            cos[h] = spectra[base + (h - 1) * 2] as f64;
            sin[h] = spectra[base + (h - 1) * 2 + 1] as f64;
            h += 1;
        }
    })))
}

fn build_from_def(mut def: Def) -> Vec<f32> {
    let mut out = vec![0f32; TABLE_LENGTH];
    let mut cos = vec![0.0; HALF];
    let mut sin = vec![0.0; HALF];
    let mut re = vec![0.0; TABLE_SIZE];
    let mut im = vec![0.0; TABLE_SIZE];
    for f in 0..FRAMES {
        let t = f as f64 / (FRAMES - 1) as f64;
        cos.fill(0.0);
        sin.fill(0.0);
        match &mut def {
            Def::Spectrum(spec) => spec(t, &mut cos, &mut sin),
            Def::Wave(wave) => {
                for i in 0..TABLE_SIZE {
                    re[i] = wave(t, i as f64 / TABLE_SIZE as f64);
                    im[i] = 0.0;
                }
                fft(&mut re, &mut im, false);
                for h in 1..HALF {
                    cos[h] = (2.0 * re[h]) / TABLE_SIZE as f64;
                    sin[h] = (-2.0 * im[h]) / TABLE_SIZE as f64;
                }
            }
        }
        cos[0] = 0.0;
        sin[0] = 0.0;
        let mut scale = 0.0;
        for level in 0..LEVELS {
            let top = level_harmonics(level);
            re.fill(0.0);
            im.fill(0.0);
            let mut h = 1;
            while h <= top && h < HALF {
                re[h] = (cos[h] * TABLE_SIZE as f64) / 2.0;
                im[h] = (-sin[h] * TABLE_SIZE as f64) / 2.0;
                re[TABLE_SIZE - h] = re[h];
                im[TABLE_SIZE - h] = -im[h];
                h += 1;
            }
            fft(&mut re, &mut im, true);
            if level == 0 {
                let mut peak: f64 = 0.0;
                for v in re.iter() {
                    peak = peak.max(v.abs());
                }
                scale = if peak > 1e-9 { 1.0 / peak } else { 0.0 };
            }
            let base = (level * FRAMES + f) * FRAME_STRIDE;
            for i in 0..TABLE_SIZE {
                out[base + i] = (re[i] * scale) as f32;
            }
            out[base + TABLE_SIZE] = out[base];
        }
    }
    out
}

/// A single sine frame at every level: the fallback while a table is still being built.
pub fn sine_table() -> Vec<f32> {
    let mut out = vec![0f32; TABLE_LENGTH];
    for level in 0..LEVELS {
        for f in 0..FRAMES {
            let base = (level * FRAMES + f) * FRAME_STRIDE;
            for i in 0..=TABLE_SIZE {
                out[base + i] = ((TWO_PI * i as f64) / TABLE_SIZE as f64).sin() as f32;
            }
        }
    }
    out
}

/// Mip level to use for a given phase increment (cycles per sample).
pub fn level_for(inc: f64) -> usize {
    let allowed = 0.5 / inc.max(1e-9);
    let mut level = 0;
    while level < LEVELS - 1 && level_harmonics(level) as f64 > allowed {
        level += 1;
    }
    level
}
