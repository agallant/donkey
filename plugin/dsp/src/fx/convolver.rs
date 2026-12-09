//! `ConvolverNode` (stereo impulse response, `normalize = false`): left convolves with the left
//! response and right with the right, with no added latency.
//!
//! Two uniformly partitioned stages share the work. The head covers the first 8192 frames of the
//! response in 128-frame partitions, one render quantum at a time. The tail covers the rest in
//! 4096-frame partitions; its input block for each hop is complete a full hop before its output is
//! due, so its transforms and multiply-adds are spread evenly over the 32 quanta in between rather
//! than landing in one quantum.
//!
//! Building one (`Convolver::new`) allocates and transforms the whole response, so do it away from
//! the audio thread and hand the finished convolver over.

use realfft::num_complex::Complex;
use realfft::{ComplexToReal, RealFftPlanner, RealToComplex};
use std::sync::Arc;

/// Frames per render quantum, and per head partition.
pub const QUANTUM: usize = 128;
const HEAD_LEN: usize = 8192;
const HEAD_PARTS: usize = HEAD_LEN / QUANTUM;
const HOP: usize = 4096;
const QUANTA_PER_HOP: usize = HOP / QUANTUM;

type C = Complex<f32>;

struct Plan {
    fwd: Arc<dyn RealToComplex<f32>>,
    inv: Arc<dyn ComplexToReal<f32>>,
    scratch: Vec<C>,
}

impl Plan {
    fn new(planner: &mut RealFftPlanner<f32>, n: usize) -> Self {
        let fwd = planner.plan_fft_forward(n);
        let inv = planner.plan_fft_inverse(n);
        let len = fwd.get_scratch_len().max(inv.get_scratch_len());
        Plan { fwd, inv, scratch: vec![C::default(); len] }
    }
    fn forward(&mut self, input: &mut [f32], out: &mut [C]) {
        self.fwd.process_with_scratch(input, out, &mut self.scratch).expect("fft sizes");
    }
    fn inverse(&mut self, input: &mut [C], out: &mut [f32]) {
        // The DC and Nyquist bins of a real signal's spectrum are real; clear rounding noise.
        input[0].im = 0.0;
        let last = input.len() - 1;
        input[last].im = 0.0;
        self.inv.process_with_scratch(input, out, &mut self.scratch).expect("fft sizes");
    }
}

/// Partitioned spectra of one channel's response.
fn partitions(plan: &mut Plan, ir: &[f32], size: usize, count: usize) -> Vec<C> {
    let bins = size + 1;
    let mut out = vec![C::default(); count * bins];
    let mut buf = vec![0f32; 2 * size];
    for p in 0..count {
        buf.fill(0.0);
        let start = (p * size).min(ir.len());
        let end = ((p + 1) * size).min(ir.len());
        buf[..end - start].copy_from_slice(&ir[start..end]);
        plan.forward(&mut buf, &mut out[p * bins..(p + 1) * bins]);
    }
    out
}

/// One uniformly partitioned overlap-save stage for one channel.
struct Stage {
    size: usize,
    parts: usize,
    /// Response spectra, `parts × (size+1)`.
    h: Vec<C>,
    /// Spectra of recent input windows (a ring, `parts × (size+1)`), newest at `newest`.
    x: Vec<C>,
    newest: usize,
    /// Windows transformed since the last reset (up to `parts`); older slots of `x` count as
    /// silence, so a reset doesn't have to clear the whole ring at once.
    filled: usize,
    acc: Vec<C>,
    /// The time-domain window being transformed: previous block, then current block.
    window: Vec<f32>,
    out: Vec<f32>,
}

impl Stage {
    fn new(plan: &mut Plan, ir: &[f32], size: usize, parts: usize) -> Self {
        let bins = size + 1;
        Stage {
            size,
            parts,
            h: partitions(plan, ir, size, parts),
            x: vec![C::default(); parts * bins],
            newest: 0,
            filled: parts,
            acc: vec![C::default(); bins],
            window: vec![0.0; 2 * size],
            out: vec![0.0; 2 * size],
        }
    }
    /// Transforms `window` into the newest slot of the ring.
    fn push_window(&mut self, plan: &mut Plan, scratch: &mut [f32]) {
        let bins = self.size + 1;
        self.newest = if self.newest == 0 { self.parts - 1 } else { self.newest - 1 };
        scratch.copy_from_slice(&self.window);
        plan.forward(scratch, &mut self.x[self.newest * bins..(self.newest + 1) * bins]);
        self.filled = (self.filled + 1).min(self.parts);
        self.acc.fill(C::default());
    }
    /// Adds partitions `from..to` (partition p meets the input from p windows ago).
    fn accumulate(&mut self, from: usize, to: usize) {
        let bins = self.size + 1;
        for p in from..to.min(self.filled) {
            let slot = (self.newest + p) % self.parts;
            let x = &self.x[slot * bins..(slot + 1) * bins];
            let h = &self.h[p * bins..(p + 1) * bins];
            for ((a, x), h) in self.acc.iter_mut().zip(x).zip(h) {
                *a += x * h;
            }
        }
    }
    /// Inverse-transforms the sum; the valid output is the second half of `out`.
    fn finish(&mut self, plan: &mut Plan) {
        plan.inverse(&mut self.acc, &mut self.out);
        let scale = 1.0 / (2 * self.size) as f32;
        for s in &mut self.out[self.size..] {
            *s *= scale;
        }
    }
    /// Back to silence. The input ring isn't cleared (it can be megabytes, too much for one
    /// render quantum); its slots are ignored until they are written again.
    fn reset(&mut self) {
        self.filled = 0;
        self.acc.fill(C::default());
        self.window.fill(0.0);
        self.out.fill(0.0);
    }
}

struct Channel {
    head: Stage,
    tail: Option<Stage>,
    /// Tail output for the current hop, read a quantum at a time.
    tail_out: Vec<f32>,
}

pub struct Convolver {
    head_plan: Plan,
    tail_plan: Option<Plan>,
    ch: [Channel; 2],
    head_scratch: Vec<f32>,
    tail_scratch: Vec<f32>,
    /// Quantum index within the tail hop.
    q: usize,
    len: usize,
}

impl Convolver {
    pub fn new(left: &[f32], right: &[f32]) -> Self {
        let mut planner = RealFftPlanner::<f32>::new();
        let mut head_plan = Plan::new(&mut planner, 2 * QUANTUM);
        let len = left.len().max(right.len());
        let tail_len = len.saturating_sub(HEAD_LEN);
        let tail_parts = tail_len.div_ceil(HOP);
        let mut tail_plan = (tail_parts > 0).then(|| Plan::new(&mut planner, 2 * HOP));
        let mut channel = |ir: &[f32]| {
            let head = Stage::new(&mut head_plan, &ir[..ir.len().min(HEAD_LEN)], QUANTUM, HEAD_PARTS.min(len.div_ceil(QUANTUM)).max(1));
            let tail = tail_plan.as_mut().map(|plan| Stage::new(plan, ir.get(HEAD_LEN..).unwrap_or(&[]), HOP, tail_parts));
            Channel { head, tail, tail_out: vec![0.0; HOP] }
        };
        let ch = [channel(left), channel(right)];
        Convolver {
            head_plan,
            tail_plan,
            ch,
            head_scratch: vec![0.0; 2 * QUANTUM],
            tail_scratch: vec![0.0; 2 * HOP],
            q: 0,
            len,
        }
    }

    /// Response length in frames.
    pub fn len(&self) -> usize {
        self.len
    }
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    pub fn reset(&mut self) {
        for c in &mut self.ch {
            c.head.reset();
            if let Some(t) = &mut c.tail {
                t.reset();
            }
            c.tail_out.fill(0.0);
        }
        self.q = 0;
    }

    /// Convolves one quantum of each channel in place.
    pub fn process(&mut self, l: &mut [f32], r: &mut [f32]) {
        assert!(l.len() == QUANTUM && r.len() == QUANTUM, "the convolver runs a render quantum at a time");
        let q = self.q;
        for (c, io) in self.ch.iter_mut().zip([l, r]) {
            // Tail: queue this quantum's input, and do this quantum's share of the hop's work.
            if let (Some(t), Some(plan)) = (&mut c.tail, &mut self.tail_plan) {
                // Quantum 0 transforms the window the last hop completed ([block before last, last
                // block]) and slides it along, the last quantum transforms back, and the ones
                // between share the partitions.
                let middle = QUANTA_PER_HOP - 2;
                let per = t.parts.div_ceil(middle);
                if q == 0 {
                    t.push_window(plan, &mut self.tail_scratch);
                    t.window.copy_within(HOP.., 0);
                } else if q < QUANTA_PER_HOP - 1 {
                    t.accumulate((q - 1) * per, q * per);
                } else {
                    t.finish(plan);
                }
                t.window[HOP + q * QUANTUM..HOP + (q + 1) * QUANTUM].copy_from_slice(io);
            }
            // Head: overlap-save over [previous quantum, this quantum].
            let h = &mut c.head;
            h.window.copy_within(QUANTUM.., 0);
            h.window[QUANTUM..].copy_from_slice(io);
            h.push_window(&mut self.head_plan, &mut self.head_scratch);
            h.accumulate(0, h.parts);
            h.finish(&mut self.head_plan);
            let tail = &c.tail_out[q * QUANTUM..(q + 1) * QUANTUM];
            for ((o, y), t) in io.iter_mut().zip(&h.out[QUANTUM..]).zip(tail) {
                *o = y + t;
            }
        }
        self.q += 1;
        if self.q == QUANTA_PER_HOP {
            self.q = 0;
            for c in &mut self.ch {
                if let Some(t) = &mut c.tail {
                    // This hop's sum is next hop's output.
                    c.tail_out.copy_from_slice(&t.out[HOP..]);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rng::Rng;

    /// Matches direct convolution for responses that end inside the head, on its edge, and deep
    /// into the tail, with input that keeps going.
    #[test]
    fn matches_direct_convolution() {
        let mut rng = Rng::new(3);
        for len in [1, 100, HEAD_LEN, HEAD_LEN + 1, HEAD_LEN + HOP, 30_000, 72_000] {
            let ir_l: Vec<f32> = (0..len).map(|i| ((rng.next() * 2.0 - 1.0) * (-(i as f64) / 9000.0).exp()) as f32).collect();
            let ir_r: Vec<f32> = (0..len).map(|_| (rng.next() * 2.0 - 1.0) as f32 * 0.1).collect();
            let frames = 128 * 700;
            let x: Vec<f32> = (0..frames).map(|i| ((i as f64 * 0.05).sin() * 0.5 + (rng.next() - 0.5) * 0.2) as f32).collect();
            let mut c = Convolver::new(&ir_l, &ir_r);
            let (mut out_l, mut out_r) = (vec![0f32; frames], vec![0f32; frames]);
            for q in 0..frames / QUANTUM {
                let s = q * QUANTUM..(q + 1) * QUANTUM;
                let mut l = x[s.clone()].to_vec();
                let mut r: Vec<f32> = l.iter().map(|v| -v).collect();
                c.process(&mut l, &mut r);
                out_l[s.clone()].copy_from_slice(&l);
                out_r[s].copy_from_slice(&r);
            }
            for n in (0..frames).step_by(997) {
                let (mut yl, mut yr) = (0.0, 0.0);
                for k in 0..=n.min(len - 1) {
                    yl += ir_l[k] as f64 * x[n - k] as f64;
                    yr -= ir_r[k] as f64 * x[n - k] as f64;
                }
                let tol = 1e-4 * (1.0 + yl.abs());
                assert!((out_l[n] as f64 - yl).abs() < tol, "len {len} left at {n}: {} vs {yl}", out_l[n]);
                assert!((out_r[n] as f64 - yr).abs() < tol, "len {len} right at {n}: {} vs {yr}", out_r[n]);
            }
        }
    }

    /// After a reset, a convolver sounds exactly like a new one, though it skipped clearing its input history.
    #[test]
    fn a_reset_convolver_matches_a_new_one() {
        let mut rng = Rng::new(5);
        let len = HEAD_LEN + 3 * HOP + 17;
        let ir: Vec<f32> = (0..len).map(|_| (rng.next() * 2.0 - 1.0) as f32 * 0.05).collect();
        let mut used = Convolver::new(&ir, &ir);
        let mut fresh = Convolver::new(&ir, &ir);
        let noise = |rng: &mut Rng| -> Vec<f32> { (0..QUANTUM).map(|_| (rng.next() - 0.5) as f32).collect() };
        for _ in 0..300 {
            let (mut l, mut r) = (noise(&mut rng), noise(&mut rng));
            used.process(&mut l, &mut r);
        }
        used.reset();
        for _ in 0..200 {
            let l = noise(&mut rng);
            let (mut a, mut b) = (l.clone(), l.clone());
            let (mut c, mut d) = (l.clone(), l);
            used.process(&mut a, &mut b);
            fresh.process(&mut c, &mut d);
            assert_eq!(a, c);
            assert_eq!(b, d);
        }
    }

    #[test]
    fn an_empty_response_is_silent() {
        let mut c = Convolver::new(&[], &[]);
        assert!(c.is_empty());
        let (mut l, mut r) = (vec![1f32; QUANTUM], vec![-1f32; QUANTUM]);
        c.process(&mut l, &mut r);
        assert!(l.iter().chain(&r).all(|&x| x == 0.0));
    }
}
