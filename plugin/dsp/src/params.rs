//! Parameter definitions and knob mapping (src/dsp/params.ts). The list itself is generated.

use crate::generated::{DIVISION_BEATS, PARAMS, PARAM_COUNT};
use crate::js;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ParamKind {
    Lin,
    Exp,
    Pow,
    Int,
    Choice,
    Bool,
}

#[derive(Debug)]
pub struct ParamDef {
    pub id: &'static str,
    pub label: &'static str,
    pub kind: ParamKind,
    pub min: f64,
    pub max: f64,
    pub def: f64,
    /// Exponent for `Pow` params.
    pub power: f64,
    pub unit: &'static str,
    pub bipolar: bool,
    pub choices: &'static [&'static str],
}

impl ParamDef {
    pub fn continuous(&self) -> bool {
        matches!(self.kind, ParamKind::Lin | ParamKind::Exp | ParamKind::Pow)
    }
}

fn clamp01(x: f64) -> f64 {
    if x < 0.0 {
        0.0
    } else if x > 1.0 {
        1.0
    } else {
        x
    }
}

/// Knob position (0..1) for a plain value.
pub fn to_norm(d: &ParamDef, v: f64) -> f64 {
    match d.kind {
        // `js::max` keeps NaN, as Math.max does (f64::max would drop it).
        ParamKind::Exp => clamp01((js::max(v, d.min) / d.min).ln() / (d.max / d.min).ln()),
        ParamKind::Pow => clamp01(js::max((v - d.min) / (d.max - d.min), 0.0).powf(1.0 / d.power)),
        _ => {
            if d.max == d.min {
                0.0
            } else {
                clamp01((v - d.min) / (d.max - d.min))
            }
        }
    }
}

/// Plain value for a knob position (0..1). Discrete kinds snap to whole numbers.
pub fn from_norm(d: &ParamDef, n: f64) -> f64 {
    let n = clamp01(n);
    match d.kind {
        ParamKind::Exp => d.min * (d.max / d.min).powf(n),
        ParamKind::Pow => d.min + (d.max - d.min) * n.powf(d.power),
        ParamKind::Lin => d.min + (d.max - d.min) * n,
        _ => js::round(d.min + (d.max - d.min) * n),
    }
}

/// Clamp (and for discrete kinds, round) a plain value into the parameter's range.
pub fn sanitize(d: &ParamDef, v: f64) -> f64 {
    if !v.is_finite() {
        return d.def;
    }
    let c = if v < d.min {
        d.min
    } else if v > d.max {
        d.max
    } else {
        v
    };
    if d.continuous() {
        c
    } else {
        js::round(c)
    }
}

/// Default value of every parameter, as the engine stores them (32-bit).
pub fn default_values() -> Vec<f32> {
    PARAMS.iter().map(|d| d.def as f32).collect()
}

/// Index of a parameter by id.
pub fn index_of(id: &str) -> Option<usize> {
    PARAMS.iter().position(|d| d.id == id)
}

/// Beats for a sync choice (0 = not synced).
pub fn sync_beats(index: f64) -> f64 {
    if index <= 0.0 {
        0.0
    } else {
        DIVISION_BEATS[((index - 1.0) as usize).min(DIVISION_BEATS.len() - 1)]
    }
}

pub const _ASSERT: () = assert!(PARAM_COUNT > 0);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nan_stays_nan_as_in_the_web_app() {
        for d in PARAMS.iter().filter(|d| matches!(d.kind, ParamKind::Lin | ParamKind::Exp | ParamKind::Pow) && d.max > d.min) {
            assert!(to_norm(d, f64::NAN).is_nan(), "{}", d.id);
            assert!((to_norm(d, d.max) - 1.0).abs() < 1e-12, "{}", d.id);
            assert_eq!(to_norm(d, d.min - 1.0), 0.0, "{}", d.id);
        }
    }
}

/// Settings a morph leaves as the sound has them: see morphKeeps in src/dsp/params.ts.
pub fn morph_keeps(id: &str) -> bool {
    let is_macro = id.len() == 6 && id.starts_with("macro") && id.as_bytes()[5].is_ascii_digit();
    id.starts_with("morph.") || is_macro || id.starts_with("key.") || id == "global.tempo"
}

/// A setting `x` (0..1) of the way from `a` to `b`: see morphValue in src/dsp/params.ts.
pub fn morph_value(d: &ParamDef, a: f64, b: f64, x: f64) -> f64 {
    if x <= 0.0 || a == b {
        return a;
    }
    if x >= 1.0 {
        return b;
    }
    match d.kind {
        ParamKind::Lin => a + (b - a) * x,
        ParamKind::Exp | ParamKind::Pow => {
            let na = to_norm(d, a);
            from_norm(d, na + (to_norm(d, b) - na) * x)
        }
        _ => {
            if x < 0.5 {
                a
            } else {
                b
            }
        }
    }
}
