//! Low-frequency oscillator (src/dsp/lfo.ts).

use crate::generated::PLfo;
use crate::js::round;
use crate::rng::Rng;
use std::f64::consts::PI;

/// The Drawn shape (LfoShape.Drawn).
pub const DRAWN: i32 = 7;

/// A Drawn shape at `phase` (0..1; 1 is its end): see drawnValue in src/dsp/lfo.ts.
pub fn drawn_value(p: &[f32], d: &PLfo, phase: f64, once: bool) -> f64 {
    let n = (round(p[d.steps] as f64) as i64).clamp(2, d.points.len() as i64) as usize;
    let pos = phase * n as f64;
    let i = pos.floor() as usize;
    if i >= n {
        return p[d.points[n - 1]] as f64;
    }
    let a = p[d.points[i]] as f64;
    let smooth = p[d.smooth] as f64;
    let f = pos - i as f64;
    if smooth <= 0.0 || f < 1.0 - smooth {
        return a;
    }
    let b = if i + 1 < n {
        p[d.points[i + 1]] as f64
    } else if once {
        a
    } else {
        p[d.points[0]] as f64
    };
    let x = (f - (1.0 - smooth)) / smooth;
    a + (b - a) * (0.5 - 0.5 * (PI * x).cos())
}

#[derive(Clone, Debug)]
pub struct Lfo {
    pub phase: f64,
    age: f64,
    held: f64,
    prev: f64,
    next: f64,
}

impl Lfo {
    pub fn new(rng: &mut Rng) -> Self {
        let held = rng.next() * 2.0 - 1.0;
        let next = rng.next() * 2.0 - 1.0;
        Self { phase: 0.0, age: 0.0, held, prev: 0.0, next }
    }

    pub fn reset(&mut self, phase: f64, rng: &mut Rng) {
        self.phase = phase - phase.floor();
        self.age = 0.0;
        self.prev = self.next;
        self.next = rng.next() * 2.0 - 1.0;
        self.held = rng.next() * 2.0 - 1.0;
    }

    /// Bipolar output (-1..1) for the current phase. A Drawn shape reads its steps from `params`.
    pub fn value(&self, shape: f64, params: &[f32], drawn: &PLfo, once: bool) -> f64 {
        let p = self.phase;
        match shape as i32 {
            DRAWN => drawn_value(params, drawn, p, once),
            0 => (2.0 * PI * p).sin(),
            1 => {
                if p < 0.25 {
                    p * 4.0
                } else if p < 0.75 {
                    2.0 - p * 4.0
                } else {
                    p * 4.0 - 4.0
                }
            }
            2 => p * 2.0 - 1.0,
            3 => 1.0 - p * 2.0,
            4 => {
                if p < 0.5 {
                    1.0
                } else {
                    -1.0
                }
            }
            5 => self.held,
            6 => {
                let x = 0.5 - 0.5 * (PI * p).cos();
                self.prev + (self.next - self.prev) * x
            }
            _ => 0.0,
        }
    }

    /// Advances by dt seconds at the given rate (Hz). `once` (One Shot) stops at the shape's end.
    pub fn advance(&mut self, dt: f64, rate: f64, once: bool, rng: &mut Rng) {
        self.age += dt;
        self.phase += rate * dt;
        if self.phase >= 1.0 && once {
            self.phase = 1.0;
        } else if self.phase >= 1.0 {
            self.phase -= self.phase.floor();
            self.held = rng.next() * 2.0 - 1.0;
            self.prev = self.next;
            self.next = rng.next() * 2.0 - 1.0;
        }
    }

    /// 0..1 gain from the delay and fade-in settings.
    pub fn fade_gain(&self, delay: f64, fade: f64) -> f64 {
        let t = self.age - delay;
        if t <= 0.0 {
            return 0.0;
        }
        if fade <= 0.0 || t >= fade {
            return 1.0;
        }
        t / fade
    }
}
