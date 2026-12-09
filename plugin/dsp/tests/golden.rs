//! Golden tests: the TypeScript engine renders reference output (tools/golden.ts, run by
//! `npm run plugin:golden`), and the Rust port must produce the same. The two use the same seeded
//! random numbers, so any difference beyond float rounding is a porting bug.
//!
//! The renders live in plugin/target/golden (or $GOLDEN_DIR). Without them the test is skipped,
//! unless $GOLDEN_REQUIRED is set (as in CI).

use donkey_dsp::wavetables::build_table;
use serde::Deserialize;
use std::path::PathBuf;

#[derive(Deserialize)]
struct Manifest {
    tables: usize,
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
