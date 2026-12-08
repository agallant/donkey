//! `WaveShaperNode` with `oversample = '4x'`: two 2× stages of windowed-sinc up-sampling, the curve,
//! then two half-band down-sampling stages, built the way browsers build theirs (Blackman-windowed
//! sinc kernels of 128 taps up and 256 down).

use std::f64::consts::{PI, TAU};

fn blackman(x: f64) -> f64 {
    let alpha = 0.16;
    let (a0, a1, a2) = (0.5 * (1.0 - alpha), 0.5, 0.5 * alpha);
    a0 - a1 * (TAU * x).cos() + a2 * (TAU * 2.0 * x).cos()
}

const UP_TAPS: usize = 128;
const DOWN_TAPS: usize = 256;

/// The last `n` samples, oldest first, as one contiguous slice (stored twice to avoid shifting).
struct History {
    buf: Vec<f64>,
    at: usize,
}

impl History {
    fn new(n: usize) -> Self {
        History { buf: vec![0.0; 2 * n], at: 0 }
    }
    #[inline]
    fn push(&mut self, x: f64) {
        let n = self.buf.len() / 2;
        self.buf[self.at] = x;
        self.buf[self.at + n] = x;
        self.at = if self.at + 1 == n { 0 } else { self.at + 1 };
    }
    #[inline]
    fn window(&self) -> &[f64] {
        let n = self.buf.len() / 2;
        &self.buf[self.at..self.at + n]
    }
    fn reset(&mut self) {
        self.buf.fill(0.0);
        self.at = 0;
    }
}

/// 2× up-sampler: even outputs are the input delayed by half the kernel, odd ones are
/// interpolated half a sample later.
struct Up {
    /// Reversed, so it lines up with the history window (oldest first).
    kernel: Vec<f64>,
    hist: History,
}

impl Up {
    fn new() -> Self {
        let n = UP_TAPS;
        let half = (n / 2) as f64;
        let off = -0.5;
        let mut kernel: Vec<f64> = (0..n)
            .map(|i| {
                let s = PI * (i as f64 - half - off);
                let sinc = if s == 0.0 { 1.0 } else { s.sin() / s };
                sinc * blackman((i as f64 - off) / n as f64)
            })
            .collect();
        kernel.reverse();
        Up { kernel, hist: History::new(n) }
    }
    fn process(&mut self, input: &[f64], out: &mut [f64]) {
        let n = UP_TAPS;
        for (i, &x) in input.iter().enumerate() {
            self.hist.push(x);
            let w = self.hist.window();
            let acc: f64 = self.kernel.iter().zip(w).map(|(k, x)| k * x).sum();
            out[2 * i] = w[n - 1 - n / 2];
            out[2 * i + 1] = acc;
        }
    }
    fn reset(&mut self) {
        self.hist.reset();
    }
}

/// 2× half-band down-sampler.
struct Down {
    /// The odd taps (the even ones are zero, apart from the 0.5 in the middle), reversed to line
    /// up with the history of odd-delay samples.
    odd: Vec<f64>,
    /// The odd and even frames of recent pairs.
    hist_odd: History,
    hist_even: History,
}

impl Down {
    fn new() -> Self {
        let n = DOWN_TAPS;
        let half = (n / 2) as f64;
        let mut odd: Vec<f64> = (1..n)
            .step_by(2)
            .map(|i| {
                let s = 0.5 * PI * (i as f64 - half);
                let sinc = if s == 0.0 { 1.0 } else { s.sin() / s } * 0.5;
                sinc * blackman(i as f64 / n as f64)
            })
            .collect();
        odd.reverse();
        Down { odd, hist_odd: History::new(n / 2), hist_even: History::new(n / 2) }
    }
    fn process(&mut self, input: &[f64], out: &mut [f64]) {
        let n = DOWN_TAPS;
        // y[m] = Σ h[j]·x[2m−j]: odd taps reach the odd frames of earlier pairs, and the middle
        // tap (j = n/2) the even frame of the pair n/4 back.
        for (o, pair) in out.iter_mut().zip(input.chunks_exact(2)) {
            self.hist_even.push(pair[0]);
            let acc: f64 = self.odd.iter().zip(self.hist_odd.window()).map(|(k, x)| k * x).sum();
            *o = acc + 0.5 * self.hist_even.window()[n / 2 - 1 - n / 4];
            self.hist_odd.push(pair[1]);
        }
    }
    fn reset(&mut self) {
        self.hist_odd.reset();
        self.hist_even.reset();
    }
}

/// The curve lookup: input −1..1 spans the curve, linearly interpolated, clamped at the ends.
#[inline]
pub fn curve_value(curve: &[f32], x: f64) -> f64 {
    let n = curve.len();
    let v = 0.5 * (x + 1.0) * (n - 1) as f64;
    if !(v > 0.0) {
        // Below the start, or NaN.
        return curve[0] as f64;
    }
    if v >= (n - 1) as f64 {
        return curve[n - 1] as f64;
    }
    let i = v as usize;
    let f = v - i as f64;
    (1.0 - f) * curve[i] as f64 + f * curve[i + 1] as f64
}

/// One channel of a 4× oversampled shaper.
pub struct Shaper {
    up1: Up,
    up2: Up,
    down2: Down,
    down1: Down,
    a: Vec<f64>,
    b: Vec<f64>,
}

impl Shaper {
    pub fn new(max_block: usize) -> Self {
        Shaper {
            up1: Up::new(),
            up2: Up::new(),
            down2: Down::new(),
            down1: Down::new(),
            a: vec![0.0; max_block * 4],
            b: vec![0.0; max_block * 4],
        }
    }
    /// Shapes `io` (at most `max_block` samples) in place.
    pub fn process(&mut self, curve: &[f32], io: &mut [f64]) {
        let n = io.len();
        let (a, b) = (&mut self.a, &mut self.b);
        self.up1.process(io, &mut a[..2 * n]);
        self.up2.process(&a[..2 * n], &mut b[..4 * n]);
        for x in b[..4 * n].iter_mut() {
            *x = curve_value(curve, *x);
        }
        self.down2.process(&b[..4 * n], &mut a[..2 * n]);
        self.down1.process(&a[..2 * n], io);
    }
    pub fn reset(&mut self) {
        self.up1.reset();
        self.up2.reset();
        self.down2.reset();
        self.down1.reset();
    }
}
