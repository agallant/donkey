//! `BiquadFilterNode`: the Web Audio specification's filter formulas (the Audio EQ Cookbook, with
//! lowpass resonance in dB), run in double precision like the browsers do.

use std::f64::consts::PI;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Lowpass,
    Allpass,
    Peaking,
    Lowshelf,
    Highshelf,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Coefs {
    pub b0: f64,
    pub b1: f64,
    pub b2: f64,
    pub a1: f64,
    pub a2: f64,
}

/// Normalised coefficients for `kind` at `freq` Hz (clamped to [0, Nyquist]), `q` and `gain` dB.
pub fn coefs(kind: Kind, freq: f64, q: f64, gain: f64, sr: f64) -> Coefs {
    let nyquist = sr / 2.0;
    let f = freq.clamp(0.0, nyquist) / nyquist; // 0..1
    let w0 = PI * f;
    let (sn, cs) = w0.sin_cos();
    let a = 10f64.powf(gain / 40.0);
    let (b0, b1, b2, a0, a1, a2);
    match kind {
        Kind::Lowpass => {
            if f >= 1.0 {
                return Coefs { b0: 1.0, ..Default::default() };
            }
            if f <= 0.0 {
                return Coefs::default();
            }
            let alpha = sn / (2.0 * 10f64.powf(q / 20.0));
            b0 = (1.0 - cs) / 2.0;
            b1 = 1.0 - cs;
            b2 = (1.0 - cs) / 2.0;
            a0 = 1.0 + alpha;
            a1 = -2.0 * cs;
            a2 = 1.0 - alpha;
        }
        Kind::Allpass => {
            if f <= 0.0 || f >= 1.0 {
                return Coefs { b0: 1.0, ..Default::default() };
            }
            if q <= 0.0 {
                return Coefs { b0: -1.0, ..Default::default() };
            }
            let alpha = sn / (2.0 * q);
            b0 = 1.0 - alpha;
            b1 = -2.0 * cs;
            b2 = 1.0 + alpha;
            a0 = 1.0 + alpha;
            a1 = -2.0 * cs;
            a2 = 1.0 - alpha;
        }
        Kind::Peaking => {
            if f <= 0.0 || f >= 1.0 {
                return Coefs { b0: 1.0, ..Default::default() };
            }
            if q <= 0.0 {
                return Coefs { b0: a * a, ..Default::default() };
            }
            let alpha = sn / (2.0 * q);
            b0 = 1.0 + alpha * a;
            b1 = -2.0 * cs;
            b2 = 1.0 - alpha * a;
            a0 = 1.0 + alpha / a;
            a1 = -2.0 * cs;
            a2 = 1.0 - alpha / a;
        }
        Kind::Lowshelf | Kind::Highshelf => {
            let high = kind == Kind::Highshelf;
            if f >= 1.0 {
                return Coefs { b0: if high { 1.0 } else { a * a }, ..Default::default() };
            }
            if f <= 0.0 {
                return Coefs { b0: if high { a * a } else { 1.0 }, ..Default::default() };
            }
            // Shelf slope S = 1.
            let alpha = sn / 2.0 * 2f64.sqrt();
            let k = 2.0 * a.sqrt() * alpha;
            let (ap, am) = (a + 1.0, a - 1.0);
            if high {
                b0 = a * (ap + am * cs + k);
                b1 = -2.0 * a * (am + ap * cs);
                b2 = a * (ap + am * cs - k);
                a0 = ap - am * cs + k;
                a1 = 2.0 * (am - ap * cs);
                a2 = ap - am * cs - k;
            } else {
                b0 = a * (ap - am * cs + k);
                b1 = 2.0 * a * (am - ap * cs);
                b2 = a * (ap - am * cs - k);
                a0 = ap + am * cs + k;
                a1 = -2.0 * (am + ap * cs);
                a2 = ap + am * cs - k;
            }
        }
    }
    Coefs { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 }
}

/// Direct form I state for one channel.
#[derive(Clone, Copy, Debug, Default)]
pub struct State {
    x1: f64,
    x2: f64,
    y1: f64,
    y2: f64,
}

impl State {
    #[inline]
    pub fn tick(&mut self, c: &Coefs, x: f64) -> f64 {
        let y = c.b0 * x + c.b1 * self.x1 + c.b2 * self.x2 - c.a1 * self.y1 - c.a2 * self.y2;
        self.x2 = self.x1;
        self.x1 = x;
        self.y2 = self.y1;
        // Flush denormals so a decaying tail doesn't slow everything down.
        self.y1 = if y.abs() < 1e-30 { 0.0 } else { y };
        self.y1
    }
    pub fn reset(&mut self) {
        *self = State::default();
    }
}

/// Magnitude response at `hz` (for tests).
pub fn magnitude(c: &Coefs, hz: f64, sr: f64) -> f64 {
    let w = 2.0 * PI * hz / sr;
    let (s1, c1) = w.sin_cos();
    let (s2, c2) = (2.0 * w).sin_cos();
    let nr = c.b0 + c.b1 * c1 + c.b2 * c2;
    let ni = -(c.b1 * s1 + c.b2 * s2);
    let dr = 1.0 + c.a1 * c1 + c.a2 * c2;
    let di = -(c.a1 * s1 + c.a2 * s2);
    ((nr * nr + ni * ni) / (dr * dr + di * di)).sqrt()
}
