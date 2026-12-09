//! JavaScript number semantics the port relies on, where Rust's differ.

/// `Math.round`: halves round up (towards +∞), not away from zero.
#[inline]
pub fn round(x: f64) -> f64 {
    let f = x.floor();
    if x - f >= 0.5 {
        f + 1.0
    } else {
        f
    }
}

/// A value stored into a `Float32Array`.
#[inline]
pub fn f32r(x: f64) -> f64 {
    x as f32 as f64
}

/// `Math.max` for two numbers: NaN if either is NaN (`f64::max` returns the other one).
pub fn max(a: f64, b: f64) -> f64 {
    if a.is_nan() || b.is_nan() {
        f64::NAN
    } else {
        a.max(b)
    }
}
