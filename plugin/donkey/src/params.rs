//! Every synth parameter as a host parameter, plus the state that isn't a parameter (custom
//! tables, tuning, MIDI settings, and what the interface keeps).
//!
//! Continuous parameters are exposed as their knob position (0–1) and mapped to a value with the
//! web app's own curves (params.rs), so automation moves exactly like the on-screen knob and the
//! host shows the same text ("1.20 kHz", "350 ms"). Whole-number and choice parameters are exposed
//! as integers, switches as booleans.

use donkey_dsp::generated::{INIT, PARAMS};
use donkey_dsp::params::{from_norm, to_norm, ParamDef, ParamKind};
use nih_plug::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

pub enum AnyParam {
    Float(FloatParam),
    Int(IntParam),
    Bool(BoolParam),
}

impl AnyParam {
    pub fn ptr(&self) -> ParamPtr {
        match self {
            AnyParam::Float(p) => p.as_ptr(),
            AnyParam::Int(p) => p.as_ptr(),
            AnyParam::Bool(p) => p.as_ptr(),
        }
    }

    /// Normalised value as the host set it (without modulation).
    pub fn normalized_unmodulated(&self) -> f32 {
        match self {
            AnyParam::Float(p) => p.unmodulated_normalized_value(),
            AnyParam::Int(p) => p.unmodulated_normalized_value(),
            AnyParam::Bool(p) => p.unmodulated_normalized_value(),
        }
    }

    /// Normalised value, including any modulation the host applies.
    pub fn normalized(&self) -> f32 {
        match self {
            AnyParam::Float(p) => p.modulated_normalized_value(),
            AnyParam::Int(p) => p.modulated_normalized_value(),
            AnyParam::Bool(p) => p.modulated_normalized_value(),
        }
    }
}

/// The engine value a parameter's normalised host value stands for.
pub fn plain(d: &ParamDef, normalized: f32) -> f64 {
    match d.kind {
        ParamKind::Lin | ParamKind::Exp | ParamKind::Pow => from_norm(d, normalized as f64),
        ParamKind::Bool => (normalized >= 0.5) as i32 as f64,
        // nih-plug's integer ranges map min..max linearly, rounding to the nearest step.
        _ => (d.min + ((d.max - d.min) * normalized as f64).round()).clamp(d.min, d.max),
    }
}

/// The normalised host value for an engine value.
pub fn normalized(d: &ParamDef, v: f64) -> f32 {
    match d.kind {
        ParamKind::Lin | ParamKind::Exp | ParamKind::Pow => to_norm(d, v) as f32,
        ParamKind::Bool => (v >= 0.5) as i32 as f32,
        _ => {
            if d.max == d.min {
                0.0
            } else {
                ((v.round().clamp(d.min, d.max) - d.min) / (d.max - d.min)) as f32
            }
        }
    }
}

/// Human-readable value, e.g. "1.20 kHz", "350 ms", "Saw Up" (params.ts formatValue).
pub fn format_value(d: &ParamDef, v: f64) -> String {
    match d.kind {
        ParamKind::Choice => return d.choices.get(v.round().max(0.0) as usize).map_or_else(|| v.to_string(), |s| s.to_string()),
        ParamKind::Bool => return if v >= 0.5 { "On" } else { "Off" }.into(),
        _ => {}
    }
    let sign = |v: f64| if v > 0.0 { "+" } else { "" };
    match d.unit {
        "s" => {
            return if v < 0.001 {
                "0 ms".into()
            } else if v < 1.0 {
                format!("{:.*} ms", if v < 0.01 { 1 } else { 0 }, v * 1000.0)
            } else {
                format!("{v:.2} s")
            }
        }
        "Hz" => {
            return if v >= 1000.0 {
                format!("{:.*} kHz", if v >= 10000.0 { 1 } else { 2 }, v / 1000.0)
            } else if v < 1.0 {
                format!("{v:.2} Hz")
            } else {
                format!("{:.*} Hz", if v < 10.0 { 1 } else { 0 }, v)
            }
        }
        "ms" => return format!("{} ms", v.round()),
        "dB" => return format!("{}{v:.1} dB", sign(v)),
        _ => {}
    }
    if d.kind == ParamKind::Int {
        let s = if d.bipolar { sign(v) } else { "" };
        return if d.unit.is_empty() { format!("{s}{v}") } else { format!("{s}{v} {}", d.unit) };
    }
    if d.unit == "ct" {
        return format!("{}{v:.0} ct", sign(v));
    }
    if d.bipolar {
        if d.id.ends_with("pan") {
            return if v.abs() < 0.005 { "C".into() } else { format!("{}{}", if v < 0.0 { "L" } else { "R" }, (v.abs() * 100.0).round()) };
        }
        return format!("{}{:.0}%", sign(v), v * 100.0);
    }
    if d.min >= 0.0 && d.max <= 1.0 {
        return format!("{:.0}%", v * 100.0);
    }
    format!("{v:.2}")
}

/// Reads typed text back into a value: a number in the units shown (with "k" for thousands, and
/// ms or s for times), or a choice's name.
pub fn parse_value(d: &ParamDef, text: &str) -> Option<f64> {
    let t = text.trim();
    match d.kind {
        ParamKind::Choice => return d.choices.iter().position(|c| c.eq_ignore_ascii_case(t)).map(|i| i as f64).or_else(|| t.parse().ok()),
        ParamKind::Bool => {
            return match t.to_ascii_lowercase().as_str() {
                "on" | "1" | "true" | "yes" => Some(1.0),
                "off" | "0" | "false" | "no" => Some(0.0),
                _ => None,
            }
        }
        _ => {}
    }
    let lower = t.to_ascii_lowercase();
    if d.bipolar && d.id.ends_with("pan") {
        if lower == "c" {
            return Some(0.0);
        }
        if let Some(n) = lower.strip_prefix('l').and_then(|n| n.trim().parse::<f64>().ok()) {
            return Some(-n / 100.0);
        }
        if let Some(n) = lower.strip_prefix('r').and_then(|n| n.trim().parse::<f64>().ok()) {
            return Some(n / 100.0);
        }
    }
    let end = lower.find(|c: char| !(c.is_ascii_digit() || c == '.' || c == '-' || c == '+')).unwrap_or(lower.len());
    let n: f64 = lower[..end].parse().ok()?;
    let unit = lower[end..].trim();
    let v = match (d.unit, unit) {
        ("s", "ms") => n / 1000.0,
        ("s", _) => n,
        ("ms", "s") => n * 1000.0,
        ("Hz", u) if u.starts_with('k') => n * 1000.0,
        (_, "%") => n / 100.0,
        (_, _) if d.bipolar && d.unit.is_empty() && d.kind == ParamKind::Lin && d.max <= 1.0 => n / 100.0,
        (_, _) if d.unit.is_empty() && d.min >= 0.0 && d.max <= 1.0 && d.kind == ParamKind::Lin => n / 100.0,
        _ => n,
    };
    Some(v)
}

/// "osc1" → "Osc 1", "fx.delay" → "Delay", "arp.s12" → "Step 12".
fn pretty(segment: &str) -> String {
    let split = segment.find(|c: char| c.is_ascii_digit()).unwrap_or(segment.len());
    let (word, num) = segment.split_at(split);
    let word = match word {
        "osc" => "Osc",
        "f" => "Filter",
        "env" => "Env",
        "lfo" => "LFO",
        "mod" => "Mod",
        "part" => "Part",
        "macro" => "Macro",
        "s" => "Step",
        "fx" => "FX",
        "arp" => "Arp",
        "chain" => "Chain",
        "eq" => "EQ",
        "comp" => "Compressor",
        "dist" => "Distortion",
        "amp" => "Amp",
        other => {
            let mut c = other.chars();
            return match c.next() {
                Some(f) => f.to_ascii_uppercase().to_string() + c.as_str() + if num.is_empty() { "" } else { " " } + num,
                None => num.to_string(),
            };
        }
    };
    if num.is_empty() {
        word.to_string()
    } else {
        format!("{word} {num}")
    }
}

/// The host's group path for a parameter ("Arp/Step 12") and its full name ("Arp Step 12 Gate").
pub fn group_and_name(d: &ParamDef) -> (String, String) {
    let parts: Vec<&str> = d.id.split('.').collect();
    let groups: Vec<String> = parts[..parts.len() - 1].iter().map(|s| pretty(s)).collect();
    let mut name = groups.iter().filter(|g| *g != "FX").cloned().collect::<Vec<_>>().join(" ");
    if !d.label.starts_with(&name) {
        if !name.is_empty() {
            name.push(' ');
        }
        name.push_str(d.label);
    } else {
        name = d.label.to_string();
    }
    (groups.join("/"), name)
}

/// What the plugin keeps besides parameter values.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct Extra {
    /// Each oscillator's custom table, as its patch string (resynth.ts); empty for none.
    pub user_tables: Vec<String>,
    /// 128 key pitches in semitones, or None for equal temperament.
    pub tuning: Option<Vec<f64>>,
    /// The interface's description of the tuning (its scale and root, as JSON).
    pub tuning_setting: String,
    /// "auto", "on" or "off".
    pub mpe: String,
    pub aux_cc: u8,
    /// Overload protection (on unless switched off).
    pub guard_off: bool,
    /// Whatever the interface keeps with a project (patch name, macro names, ...), as JSON.
    pub ui: String,
    /// The sound the patch morphs into (every setting), or None for none.
    pub morph: Option<Vec<f32>>,
}

pub struct DonkeyParams {
    pub list: Vec<AnyParam>,
    groups: Vec<(String, String)>,
    pub extra: Mutex<Extra>,
    /// Bumped whenever `extra` is replaced by a restored state, so the plugin re-reads it.
    pub extra_seq: std::sync::atomic::AtomicU32,
}

impl DonkeyParams {
    pub fn new() -> Self {
        let mut list = Vec::with_capacity(PARAMS.len());
        let mut groups = Vec::with_capacity(PARAMS.len());
        for (i, d) in PARAMS.iter().enumerate() {
            let def: &'static ParamDef = d;
            // A new instance starts on the Init sound, as the web app does.
            let start = INIT.iter().find(|&&(j, _)| j == i).map_or(d.def, |&(_, v)| v);
            let (group, name) = group_and_name(d);
            let p = match d.kind {
                ParamKind::Lin | ParamKind::Exp | ParamKind::Pow => AnyParam::Float(
                    FloatParam::new(name, to_norm(d, start) as f32, FloatRange::Linear { min: 0.0, max: 1.0 })
                        .with_value_to_string(Arc::new(move |n| format_value(def, from_norm(def, n as f64))))
                        .with_string_to_value(Arc::new(move |s| parse_value(def, s).map(|v| to_norm(def, v) as f32))),
                ),
                ParamKind::Bool => AnyParam::Bool(BoolParam::new(name, start >= 0.5)),
                ParamKind::Int | ParamKind::Choice => AnyParam::Int(
                    IntParam::new(name, start.round() as i32, IntRange::Linear { min: d.min as i32, max: d.max as i32 })
                        .with_value_to_string(Arc::new(move |v| format_value(def, v as f64)))
                        .with_string_to_value(Arc::new(move |s| parse_value(def, s).map(|v| v.round() as i32))),
                ),
            };
            list.push(p);
            groups.push((d.id.to_string(), group));
        }
        Self { list, groups, extra: Mutex::new(Extra::default()), extra_seq: Default::default() }
    }
}

impl Default for DonkeyParams {
    fn default() -> Self {
        Self::new()
    }
}

const EXTRA_KEY: &str = "donkey";

unsafe impl Params for DonkeyParams {
    fn param_map(&self) -> Vec<(String, ParamPtr, String)> {
        self.list.iter().zip(&self.groups).map(|(p, (id, group))| (id.clone(), p.ptr(), group.clone())).collect()
    }

    fn serialize_fields(&self) -> BTreeMap<String, String> {
        let extra = self.extra.lock().map(|e| e.clone()).unwrap_or_default();
        let mut m = BTreeMap::new();
        if let Ok(s) = serde_json::to_string(&extra) {
            m.insert(EXTRA_KEY.to_string(), s);
        }
        m
    }

    fn deserialize_fields(&self, serialized: &BTreeMap<String, String>) {
        let extra = serialized.get(EXTRA_KEY).and_then(|s| serde_json::from_str::<Extra>(s).ok()).unwrap_or_default();
        if let Ok(mut e) = self.extra.lock() {
            *e = extra;
        }
        self.extra_seq.fetch_add(1, std::sync::atomic::Ordering::Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use donkey_dsp::params::index_of;

    fn def(id: &str) -> &'static ParamDef {
        &PARAMS[index_of(id).unwrap()]
    }

    #[test]
    fn names_and_groups() {
        assert_eq!(group_and_name(def("osc1.level")), ("Osc 1".into(), "Osc 1 Level".into()));
        assert_eq!(group_and_name(def("arp.s12.gate")), ("Arp/Step 12".into(), "Arp Step 12 Gate".into()));
        assert_eq!(group_and_name(def("fx.delay.tone")).0, "FX/Delay");
        assert_eq!(group_and_name(def("macro1")), ("".into(), "Macro 1".into()));
        // Every name is unique, so hosts' parameter lists can be told apart.
        let mut names: Vec<String> = PARAMS.iter().map(|d| group_and_name(d).1).collect();
        let n = names.len();
        names.sort();
        names.dedup();
        assert_eq!(names.len(), n, "duplicate parameter names");
    }

    #[test]
    fn values_survive_the_host() {
        for d in PARAMS.iter() {
            for v in [d.min, d.def, d.max] {
                let back = plain(d, normalized(d, v));
                let tol = 1e-5 * (d.max - d.min).abs().max(1.0);
                assert!((back - v).abs() <= tol, "{}: {v} came back as {back}", d.id);
            }
        }
    }

    #[test]
    fn times_read_in_either_unit() {
        let ms = def("fx.delay.time");
        assert_eq!(ms.unit, "ms");
        assert_eq!(parse_value(ms, "1 s"), Some(1000.0));
        assert_eq!(parse_value(ms, "250"), Some(250.0));
        assert_eq!(parse_value(ms, "250 ms"), Some(250.0));
        let s = PARAMS.iter().find(|d| d.unit == "s").expect("a parameter in seconds");
        assert_eq!(parse_value(s, "250 ms"), Some(0.25));
        assert_eq!(parse_value(s, "2"), Some(2.0));
    }

    #[test]
    fn text_round_trips() {
        for d in PARAMS.iter() {
            let text = format_value(d, d.def);
            let v = parse_value(d, &text).unwrap_or_else(|| panic!("{}: can't read {text:?}", d.id));
            let shown = format_value(d, v);
            assert_eq!(shown, text, "{}", d.id);
        }
    }
}
