//! Donkey's sound engine for the browser: donkey-dsp, compiled to WebAssembly, which the web app's
//! audio worklet plays through (src/audio/wasm.ts). The same synth as the plugin's, so a sound
//! feature is written once, in Rust.
//!
//! A plain C ABI keeps it free of a bindings generator. Arrays go through the module's memory:
//! the page asks for room with `donkey_alloc` / `donkey_alloc_f64`, writes into it, and passes the
//! offset and length. Every function takes the engine `donkey_new` returned.

use donkey_dsp::generated::{src, MOD_SLOTS};
use donkey_dsp::rng::Rng;
use donkey_dsp::synth::Synth;
use donkey_dsp::voice::slot_values;
use std::slice;
use std::sync::Arc;

/// What `donkey_stats` fills in: the newest voice's 4 envelopes and 4 LFOs, then what each
/// mod-matrix slot adds to its target.
pub const STATS: usize = 8 + MOD_SLOTS;

pub struct Engine {
    synth: Synth,
    stats: [f32; STATS],
}

/// Room for `len` floats in the module's memory (zeroed), for the page to write an array into.
#[no_mangle]
pub extern "C" fn donkey_alloc(len: usize) -> *mut f32 {
    let mut v = vec![0f32; len.max(1)];
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

/// Gives back room from `donkey_alloc`.
///
/// # Safety
/// `p` and `len` must be what `donkey_alloc` returned and was given, not freed already.
#[no_mangle]
pub unsafe extern "C" fn donkey_free(p: *mut f32, len: usize) {
    drop(Vec::from_raw_parts(p, len.max(1), len.max(1)));
}

/// Room for `len` doubles (a tuning's 128 pitches).
#[no_mangle]
pub extern "C" fn donkey_alloc_f64(len: usize) -> *mut f64 {
    let mut v = vec![0f64; len.max(1)];
    let p = v.as_mut_ptr();
    std::mem::forget(v);
    p
}

/// # Safety
/// As for `donkey_free`, with `donkey_alloc_f64`.
#[no_mangle]
pub unsafe extern "C" fn donkey_free_f64(p: *mut f64, len: usize) {
    drop(Vec::from_raw_parts(p, len.max(1), len.max(1)));
}

/// How many settings this build of the engine has: the page checks it against its own, so an
/// out-of-date build is never played with the wrong settings.
#[no_mangle]
pub extern "C" fn donkey_param_count() -> usize {
    donkey_dsp::generated::PARAM_COUNT
}

/// A new engine at sample rate `sr`, its random numbers from `seed`.
#[no_mangle]
pub extern "C" fn donkey_new(sr: f64, seed: u32) -> *mut Engine {
    Box::into_raw(Box::new(Engine { synth: Synth::new(sr, Rng::new(seed)), stats: [0.0; STATS] }))
}

/// Frees an engine from `donkey_new`.
///
/// # Safety
/// `e` came from `donkey_new` and isn't used again.
#[no_mangle]
pub unsafe extern "C" fn donkey_drop(e: *mut Engine) {
    drop(Box::from_raw(e));
}

/// # Safety
/// For each function below: `e` is an engine from `donkey_new`, and any pointer and length name
/// room the page was given with `donkey_alloc` (or `donkey_alloc_f64`), which a null pointer or
/// zero length may stand in for where the function says so.
unsafe fn engine<'a>(e: *mut Engine) -> &'a mut Engine {
    &mut *e
}

unsafe fn floats<'a>(p: *const f32, len: usize) -> Option<&'a [f32]> {
    if p.is_null() || len == 0 {
        None
    } else {
        Some(slice::from_raw_parts(p, len))
    }
}

/// # Safety
/// See `engine`.
#[no_mangle]
pub unsafe extern "C" fn donkey_set_param(e: *mut Engine, index: usize, value: f64) {
    engine(e).synth.set_param(index, value);
}

/// The value setting `index` plays at now (blended into a morph target, under a clock's tempo).
///
/// # Safety
/// See `engine`.
#[no_mangle]
pub unsafe extern "C" fn donkey_param(e: *mut Engine, index: usize) -> f32 {
    engine(e).synth.params().get(index).copied().unwrap_or(0.0)
}

/// # Safety
/// See `engine`.
#[no_mangle]
pub unsafe extern "C" fn donkey_set_all(e: *mut Engine, values: *const f32, len: usize) {
    if let Some(v) = floats(values, len) {
        engine(e).synth.set_all(v);
    }
}

/// The sound to morph into; a null pointer (or no values) for none.
///
/// # Safety
/// See `engine`.
#[no_mangle]
pub unsafe extern "C" fn donkey_set_morph(e: *mut Engine, values: *const f32, len: usize) {
    engine(e).synth.set_morph(floats(values, len));
}

/// How far into the morph target the synth plays now (0 without one): the Morph knob plus what
/// Morph By follows.
///
/// # Safety
/// See `engine`.
#[no_mangle]
pub unsafe extern "C" fn donkey_morph(e: *mut Engine) -> f64 {
    engine(e).synth.morph()
}

/// # Safety
/// See `engine`.
#[no_mangle]
pub unsafe extern "C" fn donkey_set_tempo(e: *mut Engine, bpm: f64) {
    engine(e).synth.set_tempo(bpm);
}

/// Where an outside clock is, in beats; a negative or non-number beat for no clock.
///
/// # Safety
/// See `engine`.
#[no_mangle]
pub unsafe extern "C" fn donkey_set_transport(e: *mut Engine, beat: f64) {
    engine(e).synth.set_transport(if beat.is_finite() && beat >= 0.0 { Some(beat) } else { None });
}

/// # Safety
/// See `engine`.
#[no_mangle]
pub unsafe extern "C" fn donkey_set_table(e: *mut Engine, index: usize, data: *const f32, len: usize) {
    if let Some(d) = floats(data, len) {
        engine(e).synth.set_table(index, Arc::from(d));
    }
}

/// Oscillator `o`'s recorded sound; a null pointer for none.
///
/// # Safety
/// See `engine`.
#[no_mangle]
pub unsafe extern "C" fn donkey_set_sample(e: *mut Engine, o: usize, data: *const f32, len: usize) {
    let sound = floats(data, len).filter(|d| d.len() > 1).map(Arc::from);
    engine(e).synth.set_sample(o, sound);
}

/// 128 key pitches in semitones; a null pointer (or any other length) for equal temperament.
///
/// # Safety
/// See `engine`.
#[no_mangle]
pub unsafe extern "C" fn donkey_set_tuning(e: *mut Engine, pitches: *const f64, len: usize) {
    let p = if pitches.is_null() || len != 128 { None } else { Some(slice::from_raw_parts(pitches, len)) };
    engine(e).synth.set_tuning(p);
}

/// # Safety
/// See `engine`.
#[no_mangle]
pub unsafe extern "C" fn donkey_note_on(e: *mut Engine, note: i32, velocity: f64, channel: i32) {
    engine(e).synth.note_on(note, velocity, channel);
}

/// # Safety
/// See `engine`.
#[no_mangle]
pub unsafe extern "C" fn donkey_note_off(e: *mut Engine, note: i32, channel: i32) {
    engine(e).synth.note_off(note, channel);
}

/// A continuous control: 0 pitch bend, 1 mod wheel, 2 pressure, 3 Aux, 4 XY pad `i`.
///
/// # Safety
/// See `engine`.
#[no_mangle]
pub unsafe extern "C" fn donkey_control(e: *mut Engine, kind: u32, i: u32, v: f64) {
    let s = &mut engine(e).synth;
    match kind {
        0 => s.set_bend(v),
        1 => s.set_mod_wheel(v),
        2 => s.set_pressure(v),
        3 => s.set_aux(v),
        4 => s.set_xy(i as usize, v),
        _ => {}
    }
}

/// Per-channel (note -1) or per-note expression: kind 0 pitch, 1 pressure, 2 slide.
///
/// # Safety
/// See `engine`.
#[no_mangle]
pub unsafe extern "C" fn donkey_expression(e: *mut Engine, kind: u32, channel: i32, v: f64, note: i32) {
    engine(e).synth.expression(kind as usize, channel, v, note);
}

/// # Safety
/// See `engine`.
#[no_mangle]
pub unsafe extern "C" fn donkey_reset_expression(e: *mut Engine) {
    engine(e).synth.reset_expression();
}

/// # Safety
/// See `engine`.
#[no_mangle]
pub unsafe extern "C" fn donkey_sustain(e: *mut Engine, on: u32) {
    engine(e).synth.set_sustain(on != 0);
}

/// # Safety
/// See `engine`.
#[no_mangle]
pub unsafe extern "C" fn donkey_all_notes_off(e: *mut Engine, hard: u32) {
    engine(e).synth.all_notes_off(hard != 0);
}

/// # Safety
/// See `engine`.
#[no_mangle]
pub unsafe extern "C" fn donkey_set_voice_cap(e: *mut Engine, n: usize) {
    engine(e).synth.set_voice_cap(n);
}

/// # Safety
/// See `engine`.
#[no_mangle]
pub unsafe extern "C" fn donkey_voice_cap(e: *mut Engine) -> usize {
    engine(e).synth.voice_cap()
}

/// # Safety
/// See `engine`.
#[no_mangle]
pub unsafe extern "C" fn donkey_active_voices(e: *mut Engine) -> usize {
    engine(e).synth.active_voices()
}

/// Renders `n` frames into `l` and `r` (what goes to the effects) and, unless `dl` is null, the
/// share of each part outside its FX Send into `dl` and `dr`.
///
/// # Safety
/// See `engine`: each buffer holds at least `n` floats.
#[no_mangle]
pub unsafe extern "C" fn donkey_process(e: *mut Engine, l: *mut f32, r: *mut f32, dl: *mut f32, dr: *mut f32, n: usize) {
    let (l, r) = (slice::from_raw_parts_mut(l, n), slice::from_raw_parts_mut(r, n));
    let dry = if dl.is_null() || dr.is_null() { None } else { Some((slice::from_raw_parts_mut(dl, n), slice::from_raw_parts_mut(dr, n))) };
    engine(e).synth.process(l, r, n, dry);
}

/// Fills in and returns the live values (see STATS) for the interface's meters and knobs.
///
/// # Safety
/// See `engine`.
#[no_mangle]
pub unsafe extern "C" fn donkey_stats(e: *mut Engine) -> *const f32 {
    let en = engine(e);
    let newest = en.synth.newest();
    for i in 0..4 {
        en.stats[i] = newest.map_or(0.0, |v| v.src[src::ENV1 + i]);
        en.stats[4 + i] = newest.map_or(0.0, |v| v.src[src::LFO1 + i]);
    }
    let mut slots = [0.0; MOD_SLOTS];
    slot_values(en.synth.params(), newest.map(|v| &v.src), &mut slots);
    en.stats[8..].copy_from_slice(&slots);
    en.stats.as_ptr()
}

#[cfg(test)]
mod tests {
    use super::*;
    use donkey_dsp::generated::PARAM_COUNT;

    #[test]
    fn plays_through_the_c_interface() {
        unsafe {
            let e = donkey_new(48_000.0, 7);
            let n = 128;
            let (l, r, dl, dr) = (donkey_alloc(n), donkey_alloc(n), donkey_alloc(n), donkey_alloc(n));
            let table = donkey_alloc(2048);
            for i in 0..2048 {
                *table.add(i) = (i as f32 / 2048.0 * std::f32::consts::TAU).sin();
            }
            for slot in 0..32 {
                donkey_set_table(e, slot, table, 2048);
            }
            donkey_note_on(e, 60, 0.9, 0);
            let mut energy = 0.0;
            for _ in 0..20 {
                donkey_process(e, l, r, dl, dr, n);
                energy += slice::from_raw_parts(l, n).iter().map(|x| x * x).sum::<f32>();
            }
            assert!(energy > 0.0);
            assert_eq!(donkey_active_voices(e), 1);
            let stats = slice::from_raw_parts(donkey_stats(e), STATS);
            assert!(stats[0] > 0.0, "the amp envelope is open");
            // A morph target, and none again.
            let to = donkey_alloc(PARAM_COUNT);
            slice::from_raw_parts_mut(to, PARAM_COUNT).copy_from_slice(&donkey_dsp::params::default_values());
            donkey_set_morph(e, to, PARAM_COUNT);
            assert_eq!(donkey_morph(e), 0.0, "the knob starts at zero");
            donkey_set_morph(e, std::ptr::null(), 0);
            donkey_all_notes_off(e, 1);
            for p in [l, r, dl, dr] {
                donkey_free(p, n);
            }
            donkey_free(table, 2048);
            donkey_free(to, PARAM_COUNT);
            donkey_drop(e);
        }
    }
}
