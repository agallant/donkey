//! Golden tests: the TypeScript engine renders a set of scenarios (tools/golden.ts, run by
//! `npm run plugin:golden`), and the Rust port must render the same audio. Every factory preset
//! is played, plus targeted scenarios for each feature. The two engines use the same seeded
//! random numbers, so any difference beyond float rounding is a porting bug.
//!
//! The renders live in plugin/target/golden (or $GOLDEN_DIR). Without them the test is skipped,
//! unless $GOLDEN_REQUIRED is set (as in CI).

use donkey_dsp::generated::{CLASSIC_INDEX, FIRST_ADDITIVE, FIRST_USER, OSC_COUNT, P};
use donkey_dsp::params::index_of;
use donkey_dsp::grains::decode_sample;
use donkey_dsp::resynth::{decode_user_table, USER_HARMONICS};
use donkey_dsp::rng::Rng;
use donkey_dsp::synth::Synth;
use donkey_dsp::wavetables::{additive_spec, build_additive, build_table, build_user};
use serde::Deserialize;
use std::path::PathBuf;
use std::sync::Arc;

#[derive(Deserialize)]
struct Manifest {
    sr: f64,
    quantum: usize,
    tables: usize,
    scenarios: Vec<Scenario>,
}

#[derive(Deserialize)]
struct Scenario {
    name: String,
    frames: usize,
    seed: u32,
    values: Vec<f32>,
    tables: Vec<String>,
    events: Vec<Event>,
    file: String,
}

#[derive(Deserialize)]
#[serde(tag = "t")]
enum Event {
    #[serde(rename = "on")]
    On { at: usize, note: i32, vel: f64, ch: Option<i32> },
    #[serde(rename = "off")]
    Off { at: usize, note: i32, ch: Option<i32> },
    #[serde(rename = "param")]
    Param { at: usize, id: String, v: f64 },
    #[serde(rename = "sustain")]
    Sustain { at: usize, on: bool },
    #[serde(rename = "bend")]
    Bend { at: usize, v: f64 },
    #[serde(rename = "wheel")]
    Wheel { at: usize, v: f64 },
    #[serde(rename = "pressure")]
    Pressure { at: usize, v: f64 },
    #[serde(rename = "aux")]
    Aux { at: usize, v: f64 },
    #[serde(rename = "xy")]
    Xy { at: usize, i: usize, v: f64 },
    #[serde(rename = "expr")]
    Expr { at: usize, k: usize, ch: i32, v: f64, note: i32 },
    #[serde(rename = "exprReset")]
    ExprReset { at: usize },
    #[serde(rename = "tuning")]
    Tuning { at: usize, pitches: Option<Vec<f64>> },
    #[serde(rename = "cap")]
    Cap { at: usize, n: usize },
    #[serde(rename = "panic")]
    Panic { at: usize },
    #[serde(rename = "transport")]
    Transport { at: usize, beat: Option<f64> },
    #[serde(rename = "morph")]
    Morph { at: usize, values: Option<Vec<f32>> },
}

impl Event {
    fn at(&self) -> usize {
        match self {
            Event::On { at, .. }
            | Event::Off { at, .. }
            | Event::Param { at, .. }
            | Event::Sustain { at, .. }
            | Event::Bend { at, .. }
            | Event::Wheel { at, .. }
            | Event::Pressure { at, .. }
            | Event::Aux { at, .. }
            | Event::Xy { at, .. }
            | Event::Expr { at, .. }
            | Event::ExprReset { at }
            | Event::Tuning { at, .. }
            | Event::Cap { at, .. }
            | Event::Panic { at }
            | Event::Transport { at, .. }
            | Event::Morph { at, .. } => *at,
        }
    }
}

fn dir() -> Option<PathBuf> {
    let d = std::env::var("GOLDEN_DIR").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../target/golden"));
    if d.join("manifest.json").exists() {
        return Some(d);
    }
    assert!(std::env::var("GOLDEN_REQUIRED").is_err(), "No golden renders in {}: run `npm run plugin:golden`", d.display());
    eprintln!("Skipping: no golden renders in {} (run `npm run plugin:golden`)", d.display());
    None
}

fn read_f32(path: PathBuf) -> Vec<f32> {
    let bytes = std::fs::read(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
    assert_eq!(bytes.len() % 4, 0, "{} is not a whole number of samples", path.display());
    bytes.chunks_exact(4).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect()
}

fn manifest(d: &PathBuf) -> Manifest {
    serde_json::from_slice(&std::fs::read(d.join("manifest.json")).unwrap()).unwrap()
}

#[test]
fn wavetables_match() {
    let Some(d) = dir() else { return };
    let m = manifest(&d);
    for i in 0..m.tables {
        let want = read_f32(d.join(format!("table-{i}.f32")));
        let got = build_table(i);
        assert_eq!(got.len(), want.len(), "table {i} has the wrong length");
        assert!(got.iter().all(|v| v.is_finite()), "table {i} has a sample that isn't a finite number");
        let err = want.iter().zip(&got).map(|(a, b)| (a - b).abs()).fold(0f32, f32::max);
        assert!(err < 1e-5, "table {i} differs by {err}");
    }
}

struct Tables {
    builtins: Vec<Arc<[f32]>>,
}

fn load_tables(s: &mut Synth, t: &Tables, user: &[String]) {
    for (i, tab) in t.builtins.iter().enumerate() {
        s.set_table(i, tab.clone());
    }
    for o in 0..OSC_COUNT {
        if s.params()[P.osc[o].kind] == 3.0 {
            let spec = additive_spec(s.params(), o);
            s.set_table(FIRST_ADDITIVE + o, build_additive(&spec).into());
        }
        if let Some(spectra) = user.get(o).and_then(|u| decode_user_table(u)) {
            s.set_table(FIRST_USER + o, build_user(&spectra, USER_HARMONICS).into());
        }
        s.set_sample(o, user.get(o).and_then(|u| decode_sample(u)).map(Into::into));
    }
}

#[test]
fn scenarios_match() {
    let Some(d) = dir() else { return };
    let m = manifest(&d);
    let tables = Tables { builtins: (0..=CLASSIC_INDEX).map(|i| build_table(i).into()).collect() };
    let q = m.quantum;
    let mut failures = Vec::new();
    let mut worst = 0f32;
    for sc in &m.scenarios {
        let want = read_f32(d.join(&sc.file));
        assert_eq!(sc.frames % q, 0, "{}: frames must be whole quanta", sc.file);
        assert_eq!(want.len(), sc.frames * 4, "{}: reference has the wrong length", sc.file);
        let mut s = Synth::new(m.sr, Rng::new(sc.seed));
        s.set_all(&sc.values);
        load_tables(&mut s, &tables, &sc.tables);
        let (mut l, mut r, mut dl, mut dr) = (vec![0f32; q], vec![0f32; q], vec![0f32; q], vec![0f32; q]);
        let mut e = 0;
        let mut first_bad: Option<(usize, f32, f32)> = None;
        let mut bad_alloc: Option<String> = None;
        let mut max_err = 0f32;
        let mut peak = 0f32;
        for f in (0..sc.frames).step_by(q) {
            while e < sc.events.len() && sc.events[e].at() <= f {
                match &sc.events[e] {
                    Event::On { note, vel, ch, .. } => s.note_on(*note, *vel, ch.unwrap_or(0)),
                    Event::Off { note, ch, .. } => s.note_off(*note, ch.unwrap_or(0)),
                    Event::Param { id, v, .. } => {
                        s.set_param(index_of(id).unwrap_or_else(|| panic!("param {id}")), *v);
                        load_tables(&mut s, &tables, &sc.tables);
                    }
                    Event::Sustain { on, .. } => s.set_sustain(*on),
                    Event::Bend { v, .. } => s.set_bend(*v),
                    Event::Wheel { v, .. } => s.set_mod_wheel(*v),
                    Event::Pressure { v, .. } => s.set_pressure(*v),
                    Event::Aux { v, .. } => s.set_aux(*v),
                    Event::Xy { i, v, .. } => s.set_xy(*i, *v),
                    Event::Expr { k, ch, v, note, .. } => s.expression(*k, *ch, *v, *note),
                    Event::ExprReset { .. } => s.reset_expression(),
                    Event::Tuning { pitches, .. } => s.set_tuning(pitches.as_deref()),
                    Event::Cap { n, .. } => s.set_voice_cap(*n),
                    Event::Panic { .. } => {
                        s.all_notes_off(true);
                        s.reset_expression();
                    }
                    Event::Transport { beat, .. } => s.set_transport(*beat),
                    Event::Morph { values, .. } => s.set_morph(values.as_deref()),
                }
                e += 1;
            }
            s.process(&mut l, &mut r, q, Some((&mut dl, &mut dr)));
            let broken = s.check_allocation(false);
            if !broken.is_empty() && bad_alloc.is_none() {
                bad_alloc = Some(format!("{}: at frame {f}, {}", sc.name, broken.join("; ")));
            }
            for i in 0..q {
                for (c, x) in [l[i], r[i], dl[i], dr[i]].into_iter().enumerate() {
                    let w = want[(f + i) * 4 + c];
                    peak = peak.max(w.abs());
                    let err = (x - w).abs();
                    if !(err <= 1e-5) && first_bad.is_none() {
                        first_bad = Some((f + i, w, x));
                    }
                    if err > max_err || err.is_nan() {
                        max_err = if err.is_nan() { f32::INFINITY } else { err };
                    }
                }
            }
        }
        worst = worst.max(max_err);
        failures.extend(bad_alloc);
        if let Some((at, w, x)) = first_bad {
            failures.push(format!("{}: max error {max_err:.2e} (peak {peak:.3}); first at frame {at}: want {w}, got {x}", sc.name));
        }
    }
    eprintln!("{} scenarios, worst error {worst:.2e}", m.scenarios.len());
    assert!(failures.is_empty(), "{} of {} scenarios differ:\n{}", failures.len(), m.scenarios.len(), failures.join("\n"));
}
