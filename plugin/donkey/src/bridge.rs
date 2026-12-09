//! The conversation between the interface (the web app, src/audio/plugin.ts) and the plugin, on
//! the main thread. Messages are JSON. Edits become host parameter changes, so a DAW can automate
//! and undo them; notes and controls go straight to the audio thread; and each poll from the page
//! is answered with what changed on the plugin's side.

use crate::engine::{user_table, Live, Msg, Stats};
use crate::midi::{valid_aux_cc, MpeMode};
use crate::params::{normalized, plain, DonkeyParams};
use donkey_dsp::generated::{OSC_COUNT, PARAMS, PARAM_COUNT};
use nih_plug::prelude::*;
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::SyncSender;
use std::sync::{Arc, Mutex};

/// What the page sends (the same shapes as the web app's worklet messages, plus a few of its own).
#[derive(Deserialize)]
#[serde(tag = "t", rename_all = "camelCase")]
enum FromPage {
    Ready,
    Poll,
    Param { i: usize, v: f64 },
    Patch { values: Vec<f64> },
    User { o: usize, data: String },
    Ui { data: String },
    /// `setting` is the interface's own description of the tuning (the scale and its root).
    Tuning { pitches: Option<Vec<f64>>, setting: Option<String> },
    Midi { mpe: String, aux: u8 },
    Guard { on: bool },
    On { note: i32, vel: f64, ch: Option<i32> },
    Off { note: i32, ch: Option<i32> },
    Bend { v: f64 },
    Wheel { v: f64 },
    Pressure { v: f64 },
    Expr { k: usize, ch: i32, v: f64, note: i32 },
    ExprReset,
    Aux { v: f64 },
    Xy { i: usize, v: f64 },
    Sustain { on: bool },
    Panic,
}

/// Sets parameters the way the host should hear about it (a gesture per change).
pub trait Setter {
    fn set(&self, index: usize, normalized: f32);
}

impl Setter for (&DonkeyParams, &dyn GuiContext) {
    fn set(&self, index: usize, n: f32) {
        let (params, ctx) = *self;
        let Some(p) = params.list.get(index) else { return };
        let ptr = p.ptr();
        // SAFETY: the pointer is to a parameter owned by `params`, which outlives this call.
        unsafe {
            ctx.raw_begin_set_parameter(ptr);
            ctx.raw_set_parameter_normalized(ptr, n);
            ctx.raw_end_set_parameter(ptr);
        }
    }
}

pub struct Bridge {
    pub params: Arc<DonkeyParams>,
    tx: SyncSender<Msg>,
    user_gen: Arc<[AtomicU32; OSC_COUNT]>,
    pub stats: Arc<Stats>,
    pub sample_rate: AtomicU32,
    index: HashMap<String, usize>,
    /// Host-side changes the page hasn't heard about yet.
    pending: Mutex<Vec<bool>>,
    any_pending: AtomicBool,
    /// The normalised value the page itself last set for each parameter (f32 bits), so the host
    /// echoing it back isn't sent to the page again.
    from_page: Vec<AtomicU32>,
    stats_seen: AtomicU32,
    /// The restored state the page last heard about (DonkeyParams::extra_seq).
    extra_seen: AtomicU32,
    /// MIDI settings for the audio thread: the MPE mode and the Aux controller (pack_midi).
    pub midi: AtomicU32,
}

fn mpe_mode(s: &str) -> MpeMode {
    match s {
        "on" => MpeMode::On,
        "off" => MpeMode::Off,
        _ => MpeMode::Auto,
    }
}

fn pack_midi(mpe: &str, aux: u8) -> u32 {
    let m = match mpe_mode(mpe) {
        MpeMode::Auto => 0,
        MpeMode::On => 1,
        MpeMode::Off => 2,
    };
    (m << 8) | u32::from(if valid_aux_cc(aux) { aux } else { 0 })
}

pub fn unpack_midi(m: u32) -> (MpeMode, u8) {
    let mode = match m >> 8 {
        1 => MpeMode::On,
        2 => MpeMode::Off,
        _ => MpeMode::Auto,
    };
    (mode, (m & 0xff) as u8)
}

impl Bridge {
    pub fn new(params: Arc<DonkeyParams>, tx: SyncSender<Msg>, user_gen: Arc<[AtomicU32; OSC_COUNT]>) -> Self {
        Self {
            params,
            tx,
            user_gen,
            stats: Arc::new(Stats::default()),
            sample_rate: AtomicU32::new(48000f32.to_bits()),
            index: PARAMS.iter().enumerate().map(|(i, d)| (d.id.to_string(), i)).collect(),
            pending: Mutex::new(vec![false; PARAM_COUNT]),
            any_pending: AtomicBool::new(false),
            from_page: (0..PARAM_COUNT).map(|_| AtomicU32::new(f32::NAN.to_bits())).collect(),
            stats_seen: AtomicU32::new(0),
            extra_seen: AtomicU32::new(0),
            midi: AtomicU32::new(0),
        }
    }

    pub fn set_midi(&self, mpe: &str, aux: u8) {
        self.midi.store(pack_midi(mpe, aux), Ordering::Release);
    }

    fn value(&self, i: usize) -> f64 {
        plain(&PARAMS[i], self.params.list[i].normalized_unmodulated())
    }

    /// The host changed a parameter (automation, its own undo, a preset).
    pub fn host_changed(&self, id: &str, n: f32) {
        let Some(&i) = self.index.get(id) else { return };
        if self.from_page[i].swap(f32::NAN.to_bits(), Ordering::AcqRel) == n.to_bits() {
            return;
        }
        if let Ok(mut p) = self.pending.lock() {
            p[i] = true;
        }
        self.any_pending.store(true, Ordering::Release);
    }

    /// Everything may have changed (a restored state).
    pub fn all_changed(&self) {
        if let Ok(mut p) = self.pending.lock() {
            p.fill(true);
        }
        self.any_pending.store(true, Ordering::Release);
    }

    fn live(&self, l: Live) {
        // A full queue means the audio thread isn't running: nothing would play it anyway.
        let _ = self.tx.try_send(Msg::Live(l));
    }

    fn set_param(&self, setter: &dyn Setter, i: usize, v: f64) {
        if i >= PARAM_COUNT {
            return;
        }
        let n = normalized(&PARAMS[i], v);
        if n == self.params.list[i].normalized_unmodulated() {
            return;
        }
        self.from_page[i].store(n.to_bits(), Ordering::Release);
        setter.set(i, n);
    }

    /// Handles one message from the page; returns the script to run in it, if any.
    pub fn handle(&self, text: &str, setter: &dyn Setter) -> Option<String> {
        let msg: FromPage = serde_json::from_str(text).ok()?;
        match msg {
            FromPage::Ready => return Some(self.init()),
            FromPage::Poll => return self.poll(),
            FromPage::Param { i, v } => self.set_param(setter, i, v),
            FromPage::Patch { values } => {
                if values.len() == PARAM_COUNT {
                    // The engine takes the whole patch at once (as the web app's does: notes stop);
                    // the host hears about each value that changed.
                    let exact: Box<[f32]> = values.iter().map(|v| *v as f32).collect();
                    let _ = self.tx.try_send(Msg::Patch(exact));
                    for (i, v) in values.iter().enumerate() {
                        self.set_param(setter, i, *v);
                    }
                }
            }
            FromPage::User { o, data } => {
                if o >= OSC_COUNT {
                    return None;
                }
                {
                    let Ok(mut e) = self.params.extra.lock() else { return None };
                    if e.user_tables.len() < OSC_COUNT {
                        e.user_tables.resize(OSC_COUNT, String::new());
                    }
                    if e.user_tables[o] == data {
                        return None;
                    }
                    e.user_tables[o] = data.clone();
                }
                let gen = self.user_gen[o].fetch_add(1, Ordering::AcqRel).wrapping_add(1);
                let tx = self.tx.clone();
                // A few milliseconds of work: off the interface's thread all the same.
                std::thread::spawn(move || {
                    let table = if data.is_empty() { None } else { user_table(&data) };
                    let _ = tx.send(Msg::User { osc: o, gen, data: table });
                });
            }
            FromPage::Ui { data } => {
                if let Ok(mut e) = self.params.extra.lock() {
                    e.ui = data;
                }
            }
            FromPage::Tuning { pitches, setting } => {
                let pitches = pitches.filter(|p| p.len() == 128);
                if let Ok(mut e) = self.params.extra.lock() {
                    e.tuning_setting = if pitches.is_some() { setting.unwrap_or_default() } else { String::new() };
                    e.tuning = pitches.clone();
                }
                let _ = self.tx.try_send(Msg::Tuning(pitches.map(Vec::into_boxed_slice)));
            }
            FromPage::Midi { mpe, aux } => {
                let aux = if valid_aux_cc(aux) { aux } else { 0 };
                let mpe = match mpe_mode(&mpe) {
                    MpeMode::Auto => "auto",
                    MpeMode::On => "on",
                    MpeMode::Off => "off",
                };
                if let Ok(mut e) = self.params.extra.lock() {
                    e.mpe = mpe.to_string();
                    e.aux_cc = aux;
                }
                self.set_midi(mpe, aux);
            }
            FromPage::Guard { on } => {
                if let Ok(mut e) = self.params.extra.lock() {
                    e.guard_off = !on;
                }
                let _ = self.tx.try_send(Msg::Guard(on));
            }
            FromPage::On { note, vel, ch } => self.live(Live::On { note, vel, ch: ch.unwrap_or(0) }),
            FromPage::Off { note, ch } => self.live(Live::Off { note, ch: ch.unwrap_or(0) }),
            FromPage::Bend { v } => self.live(Live::Bend(v)),
            FromPage::Wheel { v } => self.live(Live::Wheel(v)),
            FromPage::Pressure { v } => self.live(Live::Pressure(v)),
            FromPage::Expr { k, ch, v, note } => self.live(Live::Expr { k, ch, v, note }),
            FromPage::ExprReset => self.live(Live::ExprReset),
            FromPage::Aux { v } => self.live(Live::Aux(v)),
            FromPage::Xy { i, v } => self.live(Live::Xy(i, v)),
            FromPage::Sustain { on } => self.live(Live::Sustain(on)),
            FromPage::Panic => {
                let _ = self.tx.try_send(Msg::Panic);
            }
        }
        None
    }

    /// Everything the page shows: on opening, and again when the host restores a project.
    fn init(&self) -> String {
        // Whatever was waiting is in the full picture.
        self.any_pending.store(false, Ordering::Release);
        if let Ok(mut p) = self.pending.lock() {
            p.fill(false);
        }
        self.extra_seen.store(self.params.extra_seq.load(Ordering::Acquire), Ordering::Release);
        let values: Vec<f64> = (0..PARAM_COUNT).map(|i| self.value(i)).collect();
        let extra = self.params.extra.lock().map(|e| e.clone()).unwrap_or_default();
        let sr = f32::from_bits(self.sample_rate.load(Ordering::Acquire));
        // The settings a browser keeps on the device, which the plugin keeps with the project.
        let mpe = if extra.mpe.is_empty() { "auto" } else { extra.mpe.as_str() };
        let settings = json!({
            "mpe": mpe,
            "auxCc": if valid_aux_cc(extra.aux_cc) { extra.aux_cc } else { 0 },
            "guard": !extra.guard_off,
            "tuning": extra.tuning_setting,
        });
        script(&json!({ "t": "init", "sampleRate": sr, "values": values, "ui": extra.ui, "settings": settings }))
    }

    fn poll(&self) -> Option<String> {
        if self.params.extra_seq.load(Ordering::Acquire) != self.extra_seen.load(Ordering::Acquire) {
            return Some(self.init());
        }
        let mut out = String::new();
        if self.any_pending.swap(false, Ordering::AcqRel) {
            let mut changes = Vec::new();
            if let Ok(mut p) = self.pending.lock() {
                for (i, flag) in p.iter_mut().enumerate() {
                    if std::mem::take(flag) {
                        changes.push(json!([i, self.value(i)]));
                    }
                }
            }
            if !changes.is_empty() {
                out.push_str(&script(&json!({ "t": "params", "changes": changes })));
            }
        }
        let s = &self.stats;
        let seq = s.seq.load(Ordering::Acquire);
        if seq != self.stats_seen.swap(seq, Ordering::AcqRel) {
            let f = |a: &AtomicU32| f32::from_bits(a.load(Ordering::Relaxed));
            let mods: Vec<f32> = s.mods.iter().map(f).collect();
            out.push_str(&script(&json!({
                "t": "stats",
                "voices": s.voices.load(Ordering::Relaxed),
                "load": f(&s.load),
                "cap": s.cap.load(Ordering::Relaxed),
                "mods": mods,
            })));
        }
        (!out.is_empty()).then_some(out)
    }
}

fn script(v: &serde_json::Value) -> String {
    format!("window.__donkeyReceive&&window.__donkeyReceive({v});")
}

#[cfg(test)]
mod tests {
    use super::*;
    use donkey_dsp::params::index_of;
    use std::cell::RefCell;
    use std::sync::mpsc::sync_channel;

    struct Record(RefCell<Vec<(usize, f32)>>);
    impl Setter for Record {
        fn set(&self, i: usize, n: f32) {
            self.0.borrow_mut().push((i, n));
        }
    }

    #[test]
    fn edits_go_to_the_host_and_echoes_stay_quiet() {
        let (tx, rx) = sync_channel(16);
        let b = Bridge::new(Arc::new(DonkeyParams::new()), tx, Arc::new(Default::default()));
        let rec = Record(RefCell::new(Vec::new()));
        let i = index_of("f1.cutoff").unwrap();
        assert!(b.handle(r#"{"t":"ready"}"#, &rec).unwrap().contains("\"t\":\"init\""));
        b.handle(&format!(r#"{{"t":"param","i":{i},"v":1000}}"#), &rec);
        let (si, n) = rec.0.borrow()[0];
        assert_eq!(si, i);
        assert!((plain(&PARAMS[i], n) - 1000.0).abs() < 0.01);
        // The host echoes the change: the page already knows.
        b.host_changed("f1.cutoff", n);
        assert!(b.handle(r#"{"t":"poll"}"#, &rec).is_none());
        // Automation from the host does reach the page.
        b.host_changed("f1.cutoff", 0.25);
        assert!(b.handle(r#"{"t":"poll"}"#, &rec).unwrap().contains("\"params\""));
        // Notes go straight to the audio thread.
        b.handle(r#"{"t":"on","note":60,"vel":0.8,"ch":0}"#, &rec);
        assert!(matches!(rx.try_recv(), Ok(Msg::Live(Live::On { note: 60, .. }))));
        // Malformed messages are ignored.
        assert!(b.handle("{nope", &rec).is_none());
    }

    #[test]
    fn settings_stay_with_the_project() {
        let (tx, _rx) = sync_channel(16);
        let b = Bridge::new(Arc::new(DonkeyParams::new()), tx, Arc::new(Default::default()));
        let rec = Record(RefCell::new(Vec::new()));
        b.handle(r#"{"t":"midi","mpe":"on","aux":16}"#, &rec);
        assert_eq!(unpack_midi(b.midi.load(Ordering::Acquire)), (MpeMode::On, 16));
        // A controller with a fixed meaning can't be Aux.
        b.handle(r#"{"t":"midi","mpe":"bogus","aux":64}"#, &rec);
        assert_eq!(unpack_midi(b.midi.load(Ordering::Acquire)), (MpeMode::Auto, 0));
        let pitches = vec![0.0; 128];
        let msg = json!({ "t": "tuning", "pitches": pitches, "setting": "{\"root\":2}" });
        b.handle(&msg.to_string(), &rec);
        {
            let e = b.params.extra.lock().unwrap();
            assert_eq!(e.tuning.as_ref().map(Vec::len), Some(128));
            assert_eq!(e.tuning_setting, r#"{"root":2}"#);
        }
        // The page hears about all of it when it opens again.
        let init = b.handle(r#"{"t":"ready"}"#, &rec).unwrap();
        assert!(init.contains(r#""auxCc":0"#) && init.contains(r#""mpe":"auto""#) && init.contains(r#"\"root\":2"#));
        b.handle(r#"{"t":"tuning","pitches":null,"setting":"x"}"#, &rec);
        assert!(b.params.extra.lock().unwrap().tuning_setting.is_empty());
    }
}
