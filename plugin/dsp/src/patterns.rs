//! Factory step patterns, as engine arrays (src/dsp/patterns.ts). The data is generated.

#[derive(Debug)]
pub struct PatternData {
    /// Index into ARP_MODES.
    pub mode: usize,
    pub steps: usize,
    pub beats: f64,
    pub gate: f64,
    pub swing: f64,
    pub on: &'static [f64],
    pub tr: &'static [f64],
    pub vel: &'static [f64],
    pub step_gate: &'static [f64],
    pub prob: &'static [f64],
    pub rat: &'static [f64],
    pub tie: &'static [f64],
}
