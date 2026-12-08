//! Stereo multimode voice filter (src/dsp/filter.ts).

use std::f64::consts::PI;

pub mod ft {
    pub const OFF: i32 = 0;
    pub const LP12: i32 = 1;
    pub const LP24: i32 = 2;
    pub const BP: i32 = 3;
    pub const HP12: i32 = 4;
    pub const HP24: i32 = 5;
    pub const NOTCH: i32 = 6;
    pub const PEAK: i32 = 7;
    pub const COMB_POS: i32 = 8;
    pub const COMB_NEG: i32 = 9;
    pub const FORMANT: i32 = 10;
}

const MAX_COMB: usize = 8192;

/// Cheap tanh-like soft clipper.
#[inline]
pub fn soft_clip(x: f64) -> f64 {
    if x > 3.0 {
        return 1.0;
    }
    if x < -3.0 {
        return -1.0;
    }
    let x2 = x * x;
    (x * (27.0 + x2)) / (27.0 + 9.0 * x2)
}

#[derive(Clone, Copy, Debug)]
struct SvfCoef {
    k: f64,
    a1: f64,
    a2: f64,
    a3: f64,
}

impl Default for SvfCoef {
    fn default() -> Self {
        Self { k: 1.0, a1: 0.0, a2: 0.0, a3: 0.0 }
    }
}

impl SvfCoef {
    fn set(&mut self, fc: f64, sr: f64, k: f64) {
        let g = ((PI * fc.min(sr * 0.45)) / sr).tan();
        self.k = k;
        self.a1 = 1.0 / (1.0 + g * (g + k));
        self.a2 = g * self.a1;
        self.a3 = g * self.a2;
    }
}

#[derive(Clone, Copy, Debug, Default)]
struct SvfState {
    ic1: f64,
    ic2: f64,
    low: f64,
    band: f64,
}

impl SvfState {
    #[inline]
    fn tick(&mut self, x: f64, c: &SvfCoef) {
        let v3 = x - self.ic2;
        let v1 = c.a1 * self.ic1 + c.a2 * v3;
        let v2 = self.ic2 + c.a2 * self.ic1 + c.a3 * v3;
        self.ic1 = 2.0 * v1 - self.ic1;
        self.ic2 = 2.0 * v2 - self.ic2;
        self.low = v2;
        self.band = v1;
    }
    fn reset(&mut self) {
        *self = Self::default();
    }
}

pub const VOWELS: [[f64; 3]; 5] = [
    [800.0, 1150.0, 2900.0],
    [400.0, 1700.0, 2600.0],
    [300.0, 2300.0, 3000.0],
    [450.0, 800.0, 2830.0],
    [325.0, 700.0, 2530.0],
];
pub const FORMANT_GAIN: [f64; 3] = [1.0, 0.7, 0.45];

#[derive(Clone, Debug)]
pub struct Filter {
    pub kind: i32,
    drive: f64,
    drive_out: f64,
    c1: SvfCoef,
    c2: SvfCoef,
    fc: [SvfCoef; 3],
    s_l: [SvfState; 3],
    s_r: [SvfState; 3],
    g: f64,
    lk: f64,
    lad_l: [f64; 4],
    lad_r: [f64; 4],
    comb_l: Option<Box<[f32]>>,
    comb_r: Option<Box<[f32]>>,
    comb_pos: usize,
    comb_delay: f64,
    comb_fb: f64,
    damp_l: f64,
    damp_r: f64,
}

impl Default for Filter {
    fn default() -> Self {
        Self {
            kind: ft::OFF,
            drive: 1.0,
            drive_out: 1.0,
            c1: SvfCoef::default(),
            c2: SvfCoef::default(),
            fc: [SvfCoef::default(); 3],
            s_l: [SvfState::default(); 3],
            s_r: [SvfState::default(); 3],
            g: 0.0,
            lk: 0.0,
            lad_l: [0.0; 4],
            lad_r: [0.0; 4],
            comb_l: None,
            comb_r: None,
            comb_pos: 0,
            comb_delay: 1.0,
            comb_fb: 0.0,
            damp_l: 0.0,
            damp_r: 0.0,
        }
    }
}

impl Filter {
    pub fn reset(&mut self) {
        for s in self.s_l.iter_mut().chain(self.s_r.iter_mut()) {
            s.reset();
        }
        self.lad_l = [0.0; 4];
        self.lad_r = [0.0; 4];
        if let Some(b) = self.comb_l.as_mut() {
            b.fill(0.0);
        }
        if let Some(b) = self.comb_r.as_mut() {
            b.fill(0.0);
        }
        self.damp_l = 0.0;
        self.damp_r = 0.0;
    }

    /// False once any state has gone non-finite.
    pub fn healthy(&self) -> bool {
        let mut sum = self.damp_l + self.damp_r;
        for i in 0..3 {
            sum += self.s_l[i].ic1 + self.s_l[i].ic2 + self.s_r[i].ic1 + self.s_r[i].ic2;
        }
        for i in 0..4 {
            sum += self.lad_l[i] + self.lad_r[i];
        }
        sum.is_finite()
    }

    /// Allocates the comb delay lines ahead of time, so switching to a comb never allocates on the
    /// audio thread. (The TypeScript filter makes them on first use.)
    pub fn prepare(&mut self) {
        if self.comb_l.is_none() {
            self.comb_l = Some(vec![0.0; MAX_COMB].into_boxed_slice());
            self.comb_r = Some(vec![0.0; MAX_COMB].into_boxed_slice());
        }
    }

    pub fn set(&mut self, kind: i32, cutoff: f64, cutoff_norm: f64, res: f64, drive: f64, sr: f64) {
        if kind != self.kind {
            self.kind = kind;
            self.reset();
        }
        self.drive = 1.0 + drive * drive * 24.0;
        self.drive_out = 1.0 / (1.0 + drive * 1.5);
        let fc = cutoff.min(sr * 0.45).max(10.0);
        match kind {
            ft::LP24 => {
                let g = ((PI * fc) / sr).tan();
                self.g = g / (1.0 + g);
                self.lk = res * 4.1;
            }
            ft::HP24 => {
                self.c1.set(fc, sr, 1.414);
                self.c2.set(fc, sr, 2.0 - 1.98 * res);
            }
            ft::COMB_POS | ft::COMB_NEG => {
                self.prepare();
                self.comb_delay = (sr / fc).min((MAX_COMB - 2) as f64).max(2.0);
                self.comb_fb = (if kind == ft::COMB_POS { 1.0 } else { -1.0 }) * (res * 1.05).min(0.985);
            }
            ft::FORMANT => {
                let x = cutoff_norm.clamp(0.0, 1.0) * (VOWELS.len() - 1) as f64;
                let i = (x.floor() as usize).min(VOWELS.len() - 2);
                let f = x - i as f64;
                let k = 0.5 - res * 0.42;
                for b in 0..3 {
                    self.fc[b].set(VOWELS[i][b] + (VOWELS[i + 1][b] - VOWELS[i][b]) * f, sr, k);
                }
            }
            _ => self.c1.set(fc, sr, 2.0 - 1.98 * res),
        }
    }

    /// Filters n samples of L/R in place.
    pub fn process(&mut self, l: &mut [f32], r: &mut [f32], n: usize) {
        let kind = self.kind;
        if kind == ft::OFF {
            return;
        }
        let drv = self.drive;
        let d_out = self.drive_out;
        let shaped = drv > 1.001;
        match kind {
            ft::LP24 => {
                let (g, k) = (self.g, self.lk);
                ladder(l, n, &mut self.lad_l, g, k, drv, d_out);
                ladder(r, n, &mut self.lad_r, g, k, drv, d_out);
            }
            ft::COMB_POS | ft::COMB_NEG => self.comb(l, r, n, drv, d_out, shaped),
            ft::FORMANT => {
                let fc = self.fc;
                formant(l, n, &mut self.s_l, &fc, drv, d_out, shaped);
                formant(r, n, &mut self.s_r, &fc, drv, d_out, shaped);
            }
            _ => {
                let (c1, c2) = (self.c1, self.c2);
                svf(l, n, &mut self.s_l, kind, &c1, &c2, drv, d_out, shaped);
                svf(r, n, &mut self.s_r, kind, &c1, &c2, drv, d_out, shaped);
            }
        }
    }

    fn comb(&mut self, l: &mut [f32], r: &mut [f32], n: usize, drv: f64, d_out: f64, shaped: bool) {
        let bl = self.comb_l.as_mut().expect("comb buffers");
        let br = self.comb_r.as_mut().expect("comb buffers");
        let d = self.comb_delay;
        let fb = self.comb_fb;
        let norm = 1.0 - fb.abs() * 0.6;
        let mut pos = self.comb_pos;
        let mut dl = self.damp_l;
        let mut dr = self.damp_r;
        for i in 0..n {
            let mut rp = pos as f64 - d;
            if rp < 0.0 {
                rp += MAX_COMB as f64;
            }
            let ri = rp as usize;
            let f = rp - ri as f64;
            let ri1 = if ri + 1 == MAX_COMB { 0 } else { ri + 1 };
            let tl = bl[ri] as f64 + (bl[ri1] as f64 - bl[ri] as f64) * f;
            let tr = br[ri] as f64 + (br[ri1] as f64 - br[ri] as f64) * f;
            dl += (tl - dl) * 0.7;
            dr += (tr - dr) * 0.7;
            let xl = if shaped { soft_clip(l[i] as f64 * drv) * d_out } else { l[i] as f64 };
            let xr = if shaped { soft_clip(r[i] as f64 * drv) * d_out } else { r[i] as f64 };
            let yl = soft_clip(xl + fb * dl);
            let yr = soft_clip(xr + fb * dr);
            bl[pos] = yl as f32;
            br[pos] = yr as f32;
            l[i] = (yl * norm) as f32;
            r[i] = (yr * norm) as f32;
            pos = if pos + 1 == MAX_COMB { 0 } else { pos + 1 };
        }
        self.comb_pos = pos;
        self.damp_l = dl;
        self.damp_r = dr;
    }
}

#[allow(clippy::too_many_arguments)]
fn svf(buf: &mut [f32], n: usize, st: &mut [SvfState; 3], kind: i32, c: &SvfCoef, c2: &SvfCoef, drv: f64, d_out: f64, shaped: bool) {
    let k = c.k;
    for i in 0..n {
        let x = if shaped { soft_clip(buf[i] as f64 * drv) * d_out } else { buf[i] as f64 };
        st[0].tick(x, c);
        let s = st[0];
        let y = match kind {
            ft::LP12 => s.low,
            ft::BP => s.band * k,
            ft::HP12 => x - k * s.band - s.low,
            ft::NOTCH => x - k * s.band,
            ft::PEAK => 2.0 * s.low - x + k * s.band,
            ft::HP24 => {
                let hp = x - k * s.band - s.low;
                st[1].tick(hp, c2);
                hp - c2.k * st[1].band - st[1].low
            }
            _ => x,
        };
        buf[i] = y as f32;
    }
}

fn ladder(buf: &mut [f32], n: usize, s: &mut [f64; 4], g: f64, k: f64, drv: f64, d_out: f64) {
    let g2 = g * g;
    let g3 = g2 * g;
    let g4 = g3 * g;
    let b = 1.0 - g;
    let comp = 1.0 + k * 0.45;
    for i in 0..n {
        let x = buf[i] as f64 * drv;
        let big_s = g3 * b * s[0] + g2 * b * s[1] + g * b * s[2] + b * s[3];
        let y4 = (g4 * x + big_s) / (1.0 + k * g4);
        let mut u = soft_clip(x - k * y4);
        for sj in s.iter_mut() {
            let v = (u - *sj) * g;
            let y = v + *sj;
            *sj = y + v;
            u = y;
        }
        buf[i] = (u * comp * d_out) as f32;
    }
}

fn formant(buf: &mut [f32], n: usize, st: &mut [SvfState; 3], fc: &[SvfCoef; 3], drv: f64, d_out: f64, shaped: bool) {
    for i in 0..n {
        let x = if shaped { soft_clip(buf[i] as f64 * drv) * d_out } else { buf[i] as f64 };
        st[0].tick(x, &fc[0]);
        st[1].tick(x, &fc[1]);
        st[2].tick(x, &fc[2]);
        buf[i] = ((st[0].band * fc[0].k * FORMANT_GAIN[0] + st[1].band * fc[1].k * FORMANT_GAIN[1] + st[2].band * fc[2].k * FORMANT_GAIN[2]) * 1.6) as f32;
    }
}
