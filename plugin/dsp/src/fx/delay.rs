//! `DelayNode`: a ring buffer read with linear interpolation, laid out and indexed the way
//! browsers do it, since that decides how finely a gliding delay time is resolved.
//!
//! The buffer holds `1 + ceil(max·sr) + 128` frames. While the delay time is automated or
//! modulated (a-rate), the read position `write index + length − delay frames` is computed in 32-bit
//! floats, as browsers' vectorised path does, so its fraction is quantised more coarsely the longer
//! the buffer. A steady delay time (k-rate) is resolved in double precision.

use super::convolver::QUANTUM;

pub struct DelayLine {
    buf: Vec<f32>,
    w: usize,
    max_seconds: f64,
    sr: f32,
    /// Frames written since the last reset (up to the buffer length). Older slots read as
    /// silence, so a reset costs nothing however long the buffer is.
    filled: usize,
    /// Where the latest frame was written.
    last: usize,
}

impl DelayLine {
    pub fn new(max_seconds: f64, sr: f64) -> Self {
        let len = 1 + (max_seconds * sr).ceil() as usize + QUANTUM;
        DelayLine { buf: vec![0.0; len], w: 0, max_seconds, sr: sr as f32, filled: len, last: len - 1 }
    }

    /// The sample in slot `i`, or silence if it predates the last reset.
    #[inline]
    fn at(&self, i: usize) -> f32 {
        let len = self.buf.len();
        if self.filled == len || (self.last + len - i) % len < self.filled {
            self.buf[i]
        } else {
            0.0
        }
    }

    /// The signal `seconds` ago relative to the frame at the write position (which must already
    /// hold this frame's input if `seconds` can be under a frame).
    #[inline]
    pub fn read(&self, seconds: f64, arate: bool) -> f64 {
        let len = self.buf.len();
        let t = (seconds as f32).clamp(0.0, self.max_seconds as f32);
        if arate {
            let frames = t * self.sr;
            let mut pos = self.w as f32 + len as f32 - frames;
            if pos >= len as f32 {
                pos -= len as f32;
            }
            let i1 = (pos as usize).min(len - 1);
            let frac = pos - i1 as f32;
            let i2 = if i1 + 1 >= len { 0 } else { i1 + 1 };
            ((1.0 - frac) * self.at(i1) + frac * self.at(i2)) as f64
        } else {
            let frames = t as f64 * self.sr as f64;
            let mut pos = self.w as f64 + len as f64 - frames;
            if pos >= len as f64 {
                pos -= len as f64;
            }
            let i1 = (pos as usize).min(len - 1);
            let frac = pos - i1 as f64;
            let i2 = if i1 + 1 >= len { 0 } else { i1 + 1 };
            let (a, b) = (self.at(i1) as f64, self.at(i2) as f64);
            (1.0 - frac) * a + frac * b
        }
    }

    /// Stores this frame's input at the write position.
    #[inline]
    pub fn write(&mut self, x: f64) {
        self.buf[self.w] = x as f32;
        if self.filled < self.buf.len() && (self.filled == 0 || self.last != self.w) {
            self.filled += 1;
        }
        self.last = self.w;
    }

    /// Moves on to the next frame.
    #[inline]
    pub fn advance(&mut self) {
        self.w = if self.w + 1 == self.buf.len() { 0 } else { self.w + 1 };
    }

    /// Writes `x`, reads `seconds` back, and moves on: a delay node that isn't in a loop.
    #[inline]
    pub fn tick(&mut self, x: f64, seconds: f64, arate: bool) -> f64 {
        self.write(x);
        let y = self.read(seconds, arate);
        self.advance();
        y
    }

    /// Back to silence, in constant time: the old samples stay in the buffer but read as zero
    /// until they are written again.
    pub fn reset(&mut self) {
        self.w = 0;
        self.filled = 0;
    }
}

/// `OscillatorNode` with a sine wave, read from a wavetable with linear interpolation as browsers
/// do (the table's resolution shows when the sine sweeps a long delay).
pub struct Sine {
    table: Vec<f32>,
    /// Read position in table frames.
    index: f64,
    /// Table frames per Hz per sample.
    scale: f32,
}

impl Sine {
    pub fn new(sr: f64) -> Self {
        let n = if sr <= 24000.0 {
            2048
        } else if sr <= 88200.0 {
            4096
        } else {
            16384
        };
        let table = (0..n).map(|i| (std::f64::consts::TAU * i as f64 / n as f64).sin() as f32).collect();
        Sine { table, index: 0.0, scale: (n as f64 / sr) as f32 }
    }
    #[inline]
    pub fn tick(&mut self, hz: f64) -> f64 {
        let n = self.table.len();
        let i = self.index.floor();
        let f = (self.index - i) as f32;
        let i = i as usize & (n - 1);
        let j = (i + 1) & (n - 1);
        let y = (1.0 - f) * self.table[i] + f * self.table[j];
        self.index += (hz as f32 * self.scale) as f64;
        if self.index >= n as f64 {
            self.index -= n as f64;
        }
        y as f64
    }
    pub fn reset(&mut self) {
        self.index = 0.0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A reset line reads as silence and then behaves exactly like a new one, at steady and
    /// gliding delay times, including across the wrap of its buffer.
    #[test]
    fn a_reset_line_matches_a_new_one() {
        let sr = 1000.0;
        let mut used = DelayLine::new(0.5, sr);
        for i in 0..1700 {
            used.tick((i as f64 * 0.37).sin(), 0.2, false);
        }
        used.reset();
        let mut fresh = DelayLine::new(0.5, sr);
        for i in 0..1500 {
            let x = (i as f64 * 0.11).cos();
            let t = 0.05 + 0.4 * ((i % 300) as f64 / 300.0);
            let arate = i % 2 == 0;
            assert_eq!(used.tick(x, t, arate), fresh.tick(x, t, arate), "frame {i}");
        }
    }
}
