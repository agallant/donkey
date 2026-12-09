//! Compares the native effects rack with the browser's, rendered by tools/fx-golden.ts
//! (`npm run plugin:fx-golden`, which needs Playwright and Chromium). Skips when the renders are
//! missing unless FX_GOLDEN_REQUIRED is set.
//!
//! The browser builds the rack from its own audio nodes, so parity here is close rather than
//! exact: each scenario has a floor on the signal-to-error ratio.

use donkey_dsp::fx::reverb_ir::impulse_response;
use donkey_dsp::fx::{Convolver, FxChain, QUANTUM};
use donkey_dsp::rng::Rng;
use serde::Deserialize;
use std::path::PathBuf;

#[derive(Deserialize)]
struct Change {
    at: usize,
    values: Vec<f32>,
}

#[derive(Deserialize)]
struct Scenario {
    name: String,
    frames: usize,
    values: Vec<f32>,
    changes: Vec<Change>,
    #[serde(rename = "irSeed")]
    ir_seed: u32,
}

#[derive(Deserialize)]
struct Manifest {
    sr: f64,
    scenarios: Vec<Scenario>,
}

fn dir() -> PathBuf {
    std::env::var_os("FX_GOLDEN_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../target/fx-golden"))
}

fn read_f32(path: &PathBuf) -> Vec<f32> {
    let bytes = std::fs::read(path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    assert_eq!(bytes.len() % 4, 0, "{} is not a whole number of samples", path.display());
    bytes.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect()
}

pub fn render(sr: f64, frames: usize, values: &[f32], changes: &[(usize, Vec<f32>)], input: &[f32], ir_seed: u32) -> (Vec<f32>, Vec<f32>) {
    let mut fx = FxChain::new(sr);
    let (mut out_l, mut out_r) = (vec![0f32; frames], vec![0f32; frames]);
    let mut v = values.to_vec();
    let mut buf = [[0f32; QUANTUM]; 6];
    for q in 0..frames / QUANTUM {
        for (at, nv) in changes {
            if *at == q {
                v = nv.clone();
            }
        }
        fx.update(&v);
        if let Some(req) = fx.wanted_reverb() {
            let mut rng = Rng::new(ir_seed);
            let (l, r) = impulse_response(req.size, req.damp, sr, || rng.next());
            fx.set_reverb(req, Box::new(Convolver::new(&l, &r)));
        }
        for i in 0..QUANTUM {
            let f = (q * QUANTUM + i) * 4;
            for c in 0..4 {
                buf[c][i] = input[f + c];
            }
        }
        let [il, ir, dl, dr, ol, or] = &mut buf;
        fx.process(il, ir, dl, dr, ol, or);
        out_l[q * QUANTUM..(q + 1) * QUANTUM].copy_from_slice(ol);
        out_r[q * QUANTUM..(q + 1) * QUANTUM].copy_from_slice(or);
    }
    (out_l, out_r)
}

/// Signal-to-error ratio in dB, and the largest sample difference.
fn compare(want: &[f32], l: &[f32], r: &[f32]) -> (f64, f64) {
    assert_eq!(want.len(), l.len() * 2, "the reference has the wrong length");
    // A NaN would make the ratio NaN, which no floor comparison catches.
    assert!(l.iter().chain(r).all(|v| v.is_finite()), "the port produced a sample that isn't a finite number");
    let (mut sig, mut err, mut worst) = (0.0, 0.0, 0f64);
    for i in 0..l.len() {
        for (c, got) in [l[i], r[i]].into_iter().enumerate() {
            let w = want[i * 2 + c] as f64;
            let d = got as f64 - w;
            sig += w * w;
            err += d * d;
            worst = worst.max(d.abs());
        }
    }
    (10.0 * (sig / err.max(1e-30)).log10(), worst)
}

/// Least signal-to-error ratio (dB) accepted per scenario, a few dB under what the port reaches.
/// Static processing matches to float rounding. Where a delay time or an LFO glides, browsers'
/// float arithmetic (in the oscillator's phase, and in feedback loops that start on the edge of
/// stability while their gains glide in from the nodes' defaults) leaves differences around
/// −40 to −70 dB.
fn floor(name: &str) -> f64 {
    match name {
        "chorus" | "phaser" | "changes" | "everything" => 36.0,
        "delay" | "delay-pingpong" | "reverb" => 60.0,
        "limiter" => 85.0,
        _ => 95.0,
    }
}

#[test]
fn fx_matches_browser() {
    let dir = dir();
    let Ok(text) = std::fs::read_to_string(dir.join("manifest.json")) else {
        assert!(std::env::var_os("FX_GOLDEN_REQUIRED").is_none(), "no effects renders in {}", dir.display());
        eprintln!("skipping: no effects renders in {} (run `npm run plugin:fx-golden`)", dir.display());
        return;
    };
    let m: Manifest = serde_json::from_str(&text).unwrap();
    let mut failures = vec![];
    for s in &m.scenarios {
        let input = read_f32(&dir.join(format!("{}.in.f32", s.name)));
        assert_eq!(s.frames % QUANTUM, 0, "{}: frames must be whole quanta", s.name);
        assert_eq!(input.len(), s.frames * 4, "{}: input has the wrong length", s.name);
        let want = read_f32(&dir.join(format!("{}.f32", s.name)));
        let changes: Vec<_> = s.changes.iter().map(|c| (c.at, c.values.clone())).collect();
        let (l, r) = render(m.sr, s.frames, &s.values, &changes, &input, s.ir_seed);
        let (snr, worst) = compare(&want, &l, &r);
        let ok = snr >= floor(&s.name);
        println!("{:<16} {:>7.1} dB  worst {:.2e}{}", s.name, snr, worst, if ok { "" } else { "  FAIL" });
        if !ok {
            failures.push(s.name.clone());
        }
    }
    assert!(failures.is_empty(), "below the floor: {failures:?}");
}
