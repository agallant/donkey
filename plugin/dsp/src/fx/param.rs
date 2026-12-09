//! An `AudioParam` reduced to what the effects rack uses: an immediate `value =` and
//! `setTargetAtTime`, evaluated sample by sample like a Web Audio a-rate parameter.
//!
//! A glide is computed the way Chromium computes it, in 32-bit floats four frames at a time: from
//! the value at the start of each group of four, the group's values are
//! `value + (target − value)·(0, c₁, c₂, c₃)`, where cₖ = 1 − (1 − c)ᵏ is the exact k-step
//! coefficient, and the value moves on by `(target − value)·c₄`. The rounding of that scheme adds
//! up over a long glide, and delay times are sensitive to it.
//!
//! Like browsers, a glide ends at the first render quantum that starts ten time constants or more
//! after it began, where the value jumps the last small step onto the target. The rack issues
//! glides at quantum boundaries, so quantum boundaries fall every 128 frames of a glide.

use super::convolver::QUANTUM;

#[derive(Clone, Copy, Debug)]
pub struct Smooth {
    /// The value at the start of the current group of four.
    value: f32,
    target: f32,
    /// Whether a glide is under way.
    gliding: bool,
    /// 1 − (1 − c)ᵏ for k = 0..3 (the group's offsets) and k = 4 (the step to the next group).
    c: [f32; 4],
    c4: f32,
    group: [f32; 4],
    /// Position in the group.
    at: usize,
    /// Frames since the glide began, and the frame from which it may end.
    elapsed: usize,
    end: f64,
}

impl Smooth {
    pub fn new(value: f64) -> Self {
        let v = value as f32;
        Smooth { value: v, target: v, gliding: false, c: [0.0; 4], c4: 0.0, group: [v; 4], at: 0, elapsed: 0, end: 0.0 }
    }
    /// `param.value = v`: jumps straight there.
    pub fn set(&mut self, v: f64) {
        self.value = v as f32;
        self.target = v as f32;
        self.gliding = false;
    }
    /// `param.setTargetAtTime(target, now, tau)`, with `now` at a quantum boundary.
    pub fn set_target(&mut self, target: f64, tau: f64, sr: f64) {
        // Continue from where the current glide is (mid-group values are never pending here, as
        // targets are set between quanta).
        if self.gliding && self.at != 0 {
            self.value = self.group[self.at];
        }
        self.target = target as f32;
        if tau <= 0.0 || self.value == self.target {
            self.value = self.target;
            self.gliding = false;
            return;
        }
        let c0 = (1.0 - (-1.0 / (tau * sr)).exp()) as f32;
        let c1 = c0 * (2.0 - c0);
        let c2 = c0 * ((c0 - 3.0) * c0 + 3.0);
        let c3 = c0 * (c0 * ((4.0 - c0) * c0 - 6.0) + 4.0);
        self.c = [0.0, c0, c1, c2];
        self.c4 = c3;
        self.gliding = true;
        self.at = 0;
        self.elapsed = 0;
        self.end = 10.0 * tau * sr;
    }
    /// Lands on the target now (for a fresh start, where gliding from defaults isn't wanted).
    pub fn snap(&mut self) {
        self.value = self.target;
        self.gliding = false;
        self.at = 0;
    }
    pub fn value(&self) -> f64 {
        // At a group boundary the next value is `value` itself (the group starts from it).
        if self.gliding && self.at != 0 {
            self.group[self.at] as f64
        } else {
            self.value as f64
        }
    }
    pub fn target(&self) -> f64 {
        self.target as f64
    }
    pub fn moving(&self) -> bool {
        self.gliding
    }
    #[inline]
    fn step(&mut self) -> f64 {
        if self.at == 0 {
            let delta = self.target - self.value;
            for j in 0..4 {
                self.group[j] = self.value + delta * self.c[j];
            }
            self.value += delta * self.c4;
        }
        let v = self.group[self.at];
        self.at = (self.at + 1) & 3;
        v as f64
    }
    /// The value for this sample, then one step on.
    #[inline]
    pub fn next(&mut self) -> f64 {
        if !self.gliding {
            return self.value as f64;
        }
        if self.elapsed % QUANTUM == 0 && self.elapsed as f64 >= self.end {
            self.snap();
            return self.value as f64;
        }
        self.elapsed += 1;
        self.step()
    }
    /// Like `next`, but without the clock moving on: browsers re-run a gliding parameter's
    /// automation for each channel of some multi-channel nodes, so later channels step it again
    /// within the same quantum.
    #[inline]
    pub fn next_again(&mut self) -> f64 {
        if !self.gliding {
            return self.value as f64;
        }
        self.step()
    }
}

#[cfg(test)]
mod tests {

    #[test]
    fn value_reads_the_next_sample_of_a_glide() {
        let mut p = Smooth::new(0.0);
        p.set_target(1.0, 0.01, 48_000.0);
        for _ in 0..1000 {
            let v = p.value();
            assert_eq!(v, p.next());
        }
    }

    use super::*;

    /// Values measured from Chromium's `setTargetAtTime` (a constant source gliding 0 → 1 with
    /// τ = 20 ms at 48 kHz), and the frame where it lands on the target.
    #[test]
    fn glides_like_a_browser() {
        let mut s = Smooth::new(0.0);
        s.set_target(1.0, 0.02, 48000.0);
        let v: Vec<f64> = (0..9601).map(|_| s.next()).collect();
        assert_eq!(v[0], 0.0);
        assert!((v[1] - 0.0010411243420094252).abs() < 1e-9);
        assert!((v[1000] - 0.6471339464187622).abs() < 1e-6);
        assert!((v[9599] - 0.9999542832374573).abs() < 1e-6);
        assert_eq!(v[9600], 1.0);
    }
}
