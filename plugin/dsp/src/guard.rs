//! Overload protection (src/dsp/guard.ts): lowers the voice limit a step when rendering stays
//! close to running out of time, and raises it back slowly once there is room again.

use crate::generated::MAX_VOICES;

pub const SMOOTH: f64 = 0.5;
pub const HIGH: f64 = 0.9;
pub const HOLD_HIGH: f64 = 1.5;
pub const LOW: f64 = 0.55;
pub const HOLD_LOW: f64 = 6.0;
pub const FLOOR: usize = 2;

#[derive(Clone, Debug)]
pub struct LoadGuard {
    /// Smoothed load: the share of real time spent rendering.
    pub load: f64,
    /// The voice limit it imposes, or 0 for none.
    pub cap: usize,
    pub enabled: bool,
    over: f64,
    under: f64,
}

impl Default for LoadGuard {
    fn default() -> Self {
        Self { load: 0.0, cap: 0, enabled: true, over: 0.0, under: 0.0 }
    }
}

impl LoadGuard {
    /// One reading: `busy` seconds spent rendering `span` seconds of audio with `sounding` voices.
    pub fn update(&mut self, busy: f64, span: f64, sounding: usize) -> usize {
        if !(span > 0.0) || !busy.is_finite() {
            return self.cap;
        }
        let a = 1.0 - (-span / SMOOTH).exp();
        self.load += a * ((busy / span).max(0.0) - self.load);
        if !self.enabled {
            self.cap = 0;
            self.over = 0.0;
            self.under = 0.0;
            return 0;
        }
        if self.load > HIGH {
            self.over += span;
            self.under = 0.0;
        } else if self.load < LOW {
            self.under += span;
            self.over = 0.0;
        } else {
            self.over = 0.0;
            self.under = 0.0;
        }
        if self.over >= HOLD_HIGH {
            let from = if self.cap > 0 { self.cap.min(sounding.max(FLOOR)) } else { sounding.max(FLOOR) };
            self.cap = FLOOR.max((from as f64 * 0.75).floor() as usize);
            self.over = 0.0;
        } else if self.cap > 0 && self.under >= HOLD_LOW {
            self.cap = if self.cap + 1 >= MAX_VOICES { 0 } else { self.cap + 1 };
            self.under = 0.0;
        }
        self.cap
    }

    pub fn set_enabled(&mut self, on: bool) {
        self.enabled = on;
        if !on {
            self.cap = 0;
            self.over = 0.0;
            self.under = 0.0;
        }
    }
}
