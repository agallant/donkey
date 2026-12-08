//! Low-frequency oscillator (src/dsp/lfo.ts).

use crate::rng::Rng;
use std::f64::consts::PI;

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

    /// Bipolar output (-1..1) for the current phase.
    pub fn value(&self, shape: f64) -> f64 {
        let p = self.phase;
        match shape as i32 {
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
            _ => {
                let x = 0.5 - 0.5 * (PI * p).cos();
                self.prev + (self.next - self.prev) * x
            }
        }
    }

    /// Advances by dt seconds at the given rate (Hz).
    pub fn advance(&mut self, dt: f64, rate: f64, rng: &mut Rng) {
        self.age += dt;
        self.phase += rate * dt;
        if self.phase >= 1.0 {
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
