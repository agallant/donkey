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
