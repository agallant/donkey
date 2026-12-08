//! Synthetic reverb impulse responses (src/dsp/reverb.ts).

pub const MAX_SECONDS: f64 = 8.0;

pub fn impulse_response(seconds: f64, damp: f64, sr: f64, mut rnd: impl FnMut() -> f64) -> (Vec<f32>, Vec<f32>) {
    let secs = seconds.min(MAX_SECONDS);
    let len = crate::js::round(secs * sr).max(1.0) as usize;
    let mut left = vec![0f32; len];
    let mut right = vec![0f32; len];
    let decay = 1000f64.ln() / (secs * sr);
    for ch in [&mut left, &mut right] {
        let mut lp = 0.0;
        for (i, s) in ch.iter_mut().enumerate() {
            let t = i as f64 / len as f64;
            let a = (1.0 - damp * (0.35 + 0.6 * t)).max(0.02);
            lp += (rnd() * 2.0 - 1.0 - lp) * a;
            let fade_in = if i < 64 { i as f64 / 64.0 } else { 1.0 };
            *s = (lp * (-decay * i as f64).exp() * fade_in) as f32;
        }
    }
    let mut e = 0.0;
    for i in 0..len {
        e += left[i] as f64 * left[i] as f64 + right[i] as f64 * right[i] as f64;
    }
    let g = 1.0 / (e.max(1e-9) / 2.0).sqrt() * 0.6;
    for i in 0..len {
        left[i] = (left[i] as f64 * g) as f32;
        right[i] = (right[i] as f64 * g) as f32;
    }
    (left, right)
}
