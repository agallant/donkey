//! The conversation between the interface (the web app, src/audio/plugin.ts) and the plugin, on
//! the main thread. Messages are JSON. Edits become host parameter changes, so a DAW can automate
//! and undo them; notes and controls go straight to the audio thread; and each poll from the page
//! is answered with what changed on the plugin's side.

use crate::engine::{user_table, Inbox, Live, Msg, Stats};
use crate::midi::{valid_aux_cc, MpeMode};
use crate::params::{normalized, plain, DonkeyParams};
use donkey_dsp::generated::{OSC_COUNT, PARAMS, PARAM_COUNT};
use nih_plug::prelude::*;
use serde::Deserialize;
use serde_json::json;
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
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
    /// The sound the patch morphs into (every setting, by index), or null for none.
    Morph { values: Option<Vec<f64>> },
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
    /// A file the page wants saved (a preset export, a bounced loop, a MIDI file): the webview
    /// has no downloads of its own. `kind` "wav" or "mid" means `text` is the file in base64;
    /// without it, `text` is a preset file.
    Save {
        id: u64,
        name: String,
        text: String,
        #[serde(default)]
        kind: Option<String>,
    },
}

/// What kind of file a save writes, which fixes its name's ending.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum FileKind {
    Preset,
    Wav,
    Midi,
}

impl FileKind {
    fn from_page(kind: Option<&str>) -> Option<Self> {
        match kind {
            None => Some(Self::Preset),
            Some("wav") => Some(Self::Wav),
            Some("mid") => Some(Self::Midi),
            Some(_) => None,
        }
    }

    fn ending(self) -> &'static str {
        match self {
            Self::Preset => ".donkey.json",
            Self::Wav => ".wav",
            Self::Midi => ".mid",
        }
    }
}

/// Decodes standard base64 (padding optional); None for anything else.
pub fn base64_decode(text: &str) -> Option<Vec<u8>> {
    fn value(c: u8) -> Option<u32> {
        Some(match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        } as u32)
    }
    let bytes = text.trim_end_matches('=').as_bytes();
    if bytes.len() % 4 == 1 || text.len() - bytes.len() > 2 {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() * 3 / 4);
    for chunk in bytes.chunks(4) {
        let mut acc = 0u32;
        for (i, &c) in chunk.iter().enumerate() {
            acc |= value(c)? << (18 - 6 * i);
        }
        let n = chunk.len() - 1;
        for i in 0..n {
            out.push((acc >> (16 - 8 * i)) as u8);
        }
    }
    Some(out)
}

/// Where saved files go: the user's Downloads folder, or their home folder without one.
fn downloads_dir() -> Option<std::path::PathBuf> {
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })?;
    let home = std::path::PathBuf::from(home);
    let d = home.join("Downloads");
    Some(if d.is_dir() { d } else { home })
}

/// The largest file the page may have written (a bank of presets with recorded sounds in it).
pub const MAX_SAVE: usize = 64 << 20;

/// The largest message the page may send: a `save` of the largest file, whose text (JSON itself)
/// at most doubles when escaped into the message, with room for the rest of the message.
pub const MAX_MESSAGE: usize = 2 * MAX_SAVE + (1 << 20);

/// Writes `bytes` to a file just created at `path`; if that fails part way, the partial file is
/// removed (it was this attempt's own, so nothing else is lost) and the write's error returned.
fn write_or_remove(mut f: impl std::io::Write, path: &std::path::Path, bytes: &[u8]) -> Result<(), String> {
    let result = f.write_all(bytes).and_then(|_| f.flush());
    drop(f);
    result.map_err(|e| {
        let _ = std::fs::remove_file(path);
        format!("The file couldn't be written: {e}")
    })
}

/// Writes a file from the page into `dir`, under a safe version of `name` that doesn't replace an
/// existing file and ends as its kind says. Returns where it went.
pub fn save_file(dir: &std::path::Path, name: &str, bytes: &[u8], kind: FileKind) -> Result<std::path::PathBuf, String> {
    if bytes.len() > MAX_SAVE {
        return Err("That's too much to save in one file.".into());
    }
    // Only plain characters, always with its kind's ending: never a path, never another kind of file.
    let end = kind.ending();
    let stem: String = name.trim_end_matches(end).chars().filter(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | ' ')).take(60).collect();
    let stem = match stem.trim() {
        "" => "donkey",
        s => s,
    };
    for n in 1..1000 {
        let file = if n == 1 { format!("{stem}{end}") } else { format!("{stem} ({n}){end}") };
        let path = dir.join(file);
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(f) => return write_or_remove(f, &path, bytes).map(|_| path),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("The file couldn't be written: {e}")),
        }
    }
    Err("There are too many files with that name already.".into())
}

/// Sets parameters the way the host should hear about it (a gesture per change), and reads the
/// values the host has taken.
pub trait Setter {
    fn set(&self, index: usize, normalized: f32);
    fn host_value(&self, index: usize) -> f32;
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

    fn host_value(&self, index: usize) -> f32 {
        self.0.list.get(index).map_or(f32::NAN, |p| p.normalized_unmodulated())
    }
}

/// Parameter writes the host may not have taken yet, at most. Each is three events in the wrapper's
/// queue (begin, value, end), which holds 2,048 and drops what doesn't fit: this leaves room for
/// the host's own.
const IN_FLIGHT: usize = 600;

/// Parameter changes on their way to the host, in batches it has room for. A parameter has at most
/// one write on its way; a newer value waits until the host has taken it.
struct Outbox {
    /// The normalised value still to send for each parameter (NaN: nothing).
    waiting: Vec<f32>,
    /// The value sent that the host hasn't taken yet (NaN: nothing on its way).
    sent: Vec<f32>,
    in_flight: usize,
}

impl Outbox {
    fn new() -> Self {
        Self { waiting: vec![f32::NAN; PARAM_COUNT], sent: vec![f32::NAN; PARAM_COUNT], in_flight: 0 }
    }
}

/// Notes and panics held back while the queue is full, in order, at most.
const HELD_BACK: usize = 1024;

/// A message whose order matters.
#[derive(Clone, Copy)]
enum Ordered {
    Live(Live),
    Panic,
}

impl Ordered {
    fn msg(self) -> Msg {
        match self {
            Ordered::Live(l) => Msg::Live(l),
            Ordered::Panic => Msg::Panic,
        }
    }
}

pub struct Bridge {
    pub params: Arc<DonkeyParams>,
    tx: SyncSender<Msg>,
    /// Ordered messages waiting for room in the queue (or for the gate to open).
    held: Mutex<VecDeque<Ordered>>,
    /// What the interface sends outside the queue (engine.rs).
    pub inbox: Arc<Inbox>,
    outbox: Mutex<Outbox>,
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
    /// Sends edits still waiting for the host once the interface has closed (drain_later).
    drain: Mutex<Option<std::thread::JoinHandle<()>>>,
    drain_stop: Arc<AtomicBool>,
    /// Is the plugin active (between initialize and deactivate)? Only then can the host be
    /// counted on to be there for the drain.
    pub active: AtomicBool,
    /// Answers to `save` messages, written off the UI thread, waiting for the page's next poll,
    /// each with the page that asked (`page`): a page that has gone doesn't answer to a new one.
    saved: Arc<Mutex<Vec<(u64, String)>>>,
    /// The threads writing those files, waited for before the plugin goes (finish_saves).
    saving: Mutex<Vec<std::thread::JoinHandle<()>>>,
    /// Counts pages: each `ready` is a new one.
    page: AtomicU64,
}

impl Drop for Bridge {
    fn drop(&mut self) {
        // The library may be unloaded next: no save may still be running its code.
        self.finish_saves();
    }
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
            held: Mutex::new(VecDeque::with_capacity(HELD_BACK)),
            inbox: Arc::new(Inbox::default()),
            outbox: Mutex::new(Outbox::new()),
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
            drain: Mutex::new(None),
            drain_stop: Arc::new(AtomicBool::new(false)),
            active: AtomicBool::new(false),
            saved: Arc::new(Mutex::new(Vec::new())),
            saving: Mutex::new(Vec::new()),
            page: AtomicU64::new(0),
        }
    }

    /// The interface has closed with edits still waiting for the host to take earlier ones: they
    /// were sent on the page's next message, and there won't be one. Sends them as the host takes
    /// the rest, until stop_drain (the plugin deactivating, or the interface opening again).
    pub fn drain_later(self: &Arc<Self>, host: Arc<dyn GuiContext>) {
        self.stop_drain();
        // An inactive plugin can be destroyed at any moment, with no deactivate to stop this
        // first: what's waiting goes with the next page instead.
        if !self.has_waiting() || !self.active.load(Ordering::Acquire) {
            return;
        }
        let (bridge, stop) = (self.clone(), self.drain_stop.clone());
        let thread = std::thread::Builder::new().name("donkey-drain".into()).spawn(move || {
            for _ in 0..500 {
                if stop.load(Ordering::Acquire) {
                    break;
                }
                bridge.flush(&(&*bridge.params, &*host));
                if !bridge.has_waiting() {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
        });
        if let (Ok(t), Ok(mut d)) = (thread, self.drain.lock()) {
            *d = Some(t);
        }
    }

    /// Stops the drain, and waits for it (at most one flush).
    pub fn stop_drain(&self) {
        let t = self.drain.lock().ok().and_then(|mut d| d.take());
        if let Some(t) = t {
            self.drain_stop.store(true, Ordering::Release);
            let _ = t.join();
            self.drain_stop.store(false, Ordering::Release);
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
        // The echo of the page's own write: taken, and the page already knows. Any other value
        // (automation while that write is still on its way) leaves the write waiting for its echo.
        if self.from_page[i].compare_exchange(n.to_bits(), f32::NAN.to_bits(), Ordering::AcqRel, Ordering::Acquire).is_ok() {
            return;
        }
        if let Ok(mut p) = self.pending.lock() {
            p[i] = true;
        }
        self.any_pending.store(true, Ordering::Release);
    }

    /// Everything may have changed (a restored state). Writes still on their way are dropped: the
    /// page starts over from the restored state.
    pub fn all_changed(&self) {
        if let Ok(mut o) = self.outbox.lock() {
            *o = Outbox::new();
        }
        for f in &self.from_page {
            f.store(f32::NAN.to_bits(), Ordering::Release);
        }
        if let Ok(mut p) = self.pending.lock() {
            p.fill(true);
        }
        self.any_pending.store(true, Ordering::Release);
    }

    /// Notes and other messages whose order matters. A full queue means the audio thread isn't
    /// keeping up (or isn't running): they wait here, in order, for room. Only if too many pile up
    /// are they dropped, and then the audio thread lets go of what the interface holds (or panics,
    /// if a panic was among them) before taking any more.
    fn ordered(&self, m: Ordered) {
        let Ok(mut held) = self.held.lock() else { return };
        Self::send_held(&self.tx, &self.inbox, &mut held);
        if held.is_empty() && !self.inbox.gated() && self.tx.try_send(m.msg()).is_ok() {
            return;
        }
        if held.len() < HELD_BACK {
            held.push_back(m);
            return;
        }
        let panic = matches!(m, Ordered::Panic) || held.iter().any(|h| matches!(h, Ordered::Panic));
        held.clear();
        if panic {
            self.inbox.panic();
        } else {
            self.inbox.overflowed();
        }
    }

    fn live(&self, l: Live) {
        self.ordered(Ordered::Live(l));
    }

    /// Sends what was held back, in order, as far as there's room (and the gate is open).
    fn send_held(tx: &SyncSender<Msg>, inbox: &Inbox, held: &mut VecDeque<Ordered>) {
        while let Some(&m) = held.front() {
            if inbox.gated() || tx.try_send(m.msg()).is_err() {
                break;
            }
            held.pop_front();
        }
    }

    /// The value a parameter is headed for: what's waiting to be sent, or sent and not yet taken
    /// up by the host, or else what the host holds.
    fn latest(o: &Outbox, i: usize, setter: &dyn Setter) -> f32 {
        if !o.waiting[i].is_nan() {
            o.waiting[i]
        } else if !o.sent[i].is_nan() {
            o.sent[i]
        } else {
            setter.host_value(i)
        }
    }

    fn set_param(&self, i: usize, v: f64, setter: &dyn Setter) {
        if i >= PARAM_COUNT {
            return;
        }
        let n = normalized(&PARAMS[i], v);
        let Ok(mut o) = self.outbox.lock() else { return };
        if n != Self::latest(&o, i, setter) {
            o.waiting[i] = n;
        }
    }

    /// Sends waiting parameter changes, as many as the host has room for. A write has been taken
    /// once the host echoes it back (host_changed) or the parameter holds its value.
    pub fn flush(&self, setter: &dyn Setter) {
        let Ok(mut o) = self.outbox.lock() else { return };
        let o = &mut *o;
        for i in 0..PARAM_COUNT {
            let sent = o.sent[i];
            if sent.is_nan() {
                continue;
            }
            let echoed = f32::from_bits(self.from_page[i].load(Ordering::Acquire)).is_nan();
            if echoed || (sent - setter.host_value(i)).abs() < 1e-6 {
                o.sent[i] = f32::NAN;
                o.in_flight -= 1;
                // Taken without an echo (the host had that value already): expect none.
                self.from_page[i].store(f32::NAN.to_bits(), Ordering::Release);
            }
        }
        for i in 0..PARAM_COUNT {
            if o.in_flight >= IN_FLIGHT {
                break;
            }
            let n = o.waiting[i];
            if n.is_nan() || !o.sent[i].is_nan() {
                continue;
            }
            o.waiting[i] = f32::NAN;
            // Back where the host already is: nothing to send.
            if n == setter.host_value(i) {
                continue;
            }
            self.from_page[i].store(n.to_bits(), Ordering::Release);
            setter.set(i, n);
            o.sent[i] = n;
            o.in_flight += 1;
        }
    }

    /// The editor has closed: nothing it holds will be released, and no page message will send
    /// what's held back. The audio thread lets go of the interface's notes and pedal (and a
    /// held-back panic still happens).
    pub fn editor_closed(&self) {
        let panic = match self.held.lock() {
            Ok(mut held) => {
                let p = held.iter().any(|h| matches!(h, Ordered::Panic));
                held.clear();
                p
            }
            Err(_) => false,
        };
        if panic {
            self.inbox.panic();
        } else {
            self.inbox.release_interface();
        }
    }

    /// A new engine is starting: what was held back for the old one's queue is dropped with the
    /// rest of what was on its way.
    pub fn discard_held(&self) {
        if let Ok(mut held) = self.held.lock() {
            held.clear();
        }
    }

    /// Are parameter writes still waiting for the host to take earlier ones?
    pub fn has_waiting(&self) -> bool {
        self.outbox.lock().map(|o| o.waiting.iter().any(|n| !n.is_nan())).unwrap_or(false)
    }

    /// Handles one message from the page; returns the messages for it (JSON), if any.
    pub fn handle(&self, text: &str, setter: &dyn Setter) -> Vec<String> {
        let Ok(msg) = serde_json::from_str::<FromPage>(text) else { return Vec::new() };
        let out = self.take(msg, setter);
        if let Ok(mut held) = self.held.lock() {
            Self::send_held(&self.tx, &self.inbox, &mut held);
        }
        self.flush(setter);
        out
    }

    fn take(&self, msg: FromPage, setter: &dyn Setter) -> Vec<String> {
        match msg {
            FromPage::Ready => {
                self.page.fetch_add(1, Ordering::AcqRel);
                return vec![self.init()];
            }
            FromPage::Poll => return self.poll(),
            FromPage::Save { id, name, text, kind } => self.save_later(downloads_dir(), id, name, text, kind),
            FromPage::Param { i, v } => self.set_param(i, v, setter),
            FromPage::Patch { values } => {
                if values.len() == PARAM_COUNT {
                    // The engine takes the whole patch at once (as the web app's does: notes stop);
                    // the host hears about each value that changed, in batches it has room for.
                    let exact: Box<[f32]> = values.iter().map(|v| *v as f32).collect();
                    self.inbox.patch(exact);
                    for (i, v) in values.iter().enumerate() {
                        self.set_param(i, *v, setter);
                    }
                }
            }
            FromPage::User { o, data } => {
                if o >= OSC_COUNT {
                    return Vec::new();
                }
                {
                    let Ok(mut e) = self.params.extra.lock() else { return Vec::new() };
                    if e.user_tables.len() < OSC_COUNT {
                        e.user_tables.resize(OSC_COUNT, String::new());
                    }
                    if e.user_tables[o] == data {
                        return Vec::new();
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
            FromPage::Morph { values } => {
                let values: Option<Vec<f32>> = values.map(|v| v.iter().take(PARAMS.len()).map(|&x| x as f32).collect());
                if let Ok(mut e) = self.params.extra.lock() {
                    e.morph = values.clone();
                }
                self.inbox.morph(values.map(Vec::into_boxed_slice));
            }
            FromPage::Tuning { pitches, setting } => {
                let pitches = pitches.filter(|p| p.len() == 128);
                if let Ok(mut e) = self.params.extra.lock() {
                    e.tuning_setting = if pitches.is_some() { setting.unwrap_or_default() } else { String::new() };
                    e.tuning = pitches.clone();
                }
                self.inbox.tuning(pitches.map(Vec::into_boxed_slice));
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
                self.inbox.guard(on);
            }
            FromPage::On { note, vel, ch } => self.live(Live::On { note, vel, ch: ch.unwrap_or(0) }),
            FromPage::Off { note, ch } => self.live(Live::Off { note, ch: ch.unwrap_or(0) }),
            FromPage::Bend { v } => self.inbox.control(Live::Bend(v)),
            FromPage::Wheel { v } => self.inbox.control(Live::Wheel(v)),
            FromPage::Pressure { v } => self.inbox.control(Live::Pressure(v)),
            FromPage::Expr { k, ch, v, note } => self.live(Live::Expr { k, ch, v, note }),
            FromPage::ExprReset => self.live(Live::ExprReset),
            FromPage::Aux { v } => self.inbox.control(Live::Aux(v)),
            FromPage::Xy { i, v } => self.inbox.control(Live::Xy(i, v)),
            FromPage::Sustain { on } => self.live(Live::Sustain(on)),
            // In order with the notes around it.
            FromPage::Panic => self.ordered(Ordered::Panic),
        }
        Vec::new()
    }

    /// Everything the page shows: on opening, and again when the host restores a project.
    fn init(&self) -> String {
        // Whatever was waiting is in the full picture.
        self.any_pending.store(false, Ordering::Release);
        if let Ok(mut p) = self.pending.lock() {
            p.fill(false);
        }
        self.extra_seen.store(self.params.extra_seq.load(Ordering::Acquire), Ordering::Release);
        // Edits on their way to the host count as made: the host's echo of them is the page's own
        // (a page taking over from another one hears nothing more about them). One the host has
        // echoed already is taken, and the host may have moved on since: its value is the host's.
        let values: Vec<f64> = match self.outbox.lock() {
            Ok(o) => (0..PARAM_COUNT)
                .map(|i| {
                    let echoed = f32::from_bits(self.from_page[i].load(Ordering::Acquire)).is_nan();
                    let n = if !o.waiting[i].is_nan() {
                        o.waiting[i]
                    } else if echoed {
                        f32::NAN
                    } else {
                        o.sent[i]
                    };
                    if n.is_nan() { self.value(i) } else { plain(&PARAMS[i], n) }
                })
                .collect(),
            Err(_) => (0..PARAM_COUNT).map(|i| self.value(i)).collect(),
        };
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
        // The custom tables as the plugin holds them: they win over any copy in `ui`.
        let tables: Vec<&str> = (0..OSC_COUNT).map(|o| extra.user_tables.get(o).map_or("", String::as_str)).collect();
        // A new page hasn't had the latest stats (where the morph plays, say, with the host's mod
        // wheel), and the host may not be rendering to send more: the next poll sends them again.
        let seq = self.stats.seq.load(Ordering::Acquire);
        if seq != 0 {
            self.stats_seen.store(seq.wrapping_sub(1), Ordering::Release);
        }
        json!({ "t": "init", "sampleRate": sr, "values": values, "ui": extra.ui, "tables": tables, "settings": settings, "morph": extra.morph }).to_string()
    }

    /// Writes a file the page sent on a thread of its own (a slow disk mustn't hold up the host's
    /// window, whose thread this is); the answer goes to the page with its next poll.
    fn save_later(&self, dir: Option<std::path::PathBuf>, id: u64, name: String, text: String, kind: Option<String>) {
        let saved = self.saved.clone();
        let page = self.page.load(Ordering::Acquire);
        let write = move || {
            let result = dir.ok_or_else(|| "There's no home folder to save into.".to_string()).and_then(|d| {
                let kind = FileKind::from_page(kind.as_deref()).ok_or("That kind of file can't be saved.")?;
                match kind {
                    FileKind::Preset => save_file(&d, &name, text.as_bytes(), kind),
                    _ => save_file(&d, &name, &base64_decode(&text).ok_or("The file arrived damaged.")?, kind),
                }
            });
            let reply = match result {
                Ok(path) => json!({ "t": "saved", "id": id, "path": path.display().to_string() }),
                Err(error) => json!({ "t": "saved", "id": id, "error": error }),
            };
            if let Ok(mut s) = saved.lock() {
                s.push((page, reply.to_string()));
            }
        };
        match std::thread::Builder::new().name("donkey-save".into()).spawn(write) {
            Ok(t) => {
                if let Ok(mut w) = self.saving.lock() {
                    w.retain(|t| !t.is_finished());
                    w.push(t);
                }
            }
            Err(e) => {
                if let Ok(mut s) = self.saved.lock() {
                    s.push((page, json!({ "t": "saved", "id": id, "error": format!("The file couldn't be written: {e}") }).to_string()));
                }
            }
        }
    }

    /// Waits for any file still being written (the plugin deactivating or going away).
    pub fn finish_saves(&self) {
        // Taken out first: a writer needs `saved`, not this, to finish.
        let threads = self.saving.lock().map(|mut w| std::mem::take(&mut *w)).unwrap_or_default();
        for t in threads {
            let _ = t.join();
        }
    }

    fn poll(&self) -> Vec<String> {
        // This page's answers; any for a page that has gone are dropped.
        let page = self.page.load(Ordering::Acquire);
        let mut out: Vec<String> = match self.saved.lock() {
            Ok(mut s) => std::mem::take(&mut *s).into_iter().filter(|(p, _)| *p == page).map(|(_, m)| m).collect(),
            Err(_) => Vec::new(),
        };
        if self.params.extra_seq.load(Ordering::Acquire) != self.extra_seen.load(Ordering::Acquire) {
            out.push(self.init());
            return out;
        }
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
                out.push(json!({ "t": "params", "changes": changes }).to_string());
            }
        }
        let s = &self.stats;
        let seq = s.seq.load(Ordering::Acquire);
        if seq != self.stats_seen.swap(seq, Ordering::AcqRel) {
            let f = |a: &AtomicU32| f32::from_bits(a.load(Ordering::Relaxed));
            let mods: Vec<f32> = s.mods.iter().map(f).collect();
            let slots: Vec<f32> = s.slots.iter().map(f).collect();
            out.push(json!({
                "t": "stats",
                "voices": s.voices.load(Ordering::Relaxed),
                "load": f(&s.load),
                "cap": s.cap.load(Ordering::Relaxed),
                "mods": mods,
                "slots": slots,
                "morph": f(&s.morph),
            })
            .to_string());
        }
        out
    }
}

#[cfg(test)]
mod tests {

    #[test]
    fn base64_decodes_what_the_page_sends() {
        assert_eq!(base64_decode("TWFu").unwrap(), b"Man");
        assert_eq!(base64_decode("TWE=").unwrap(), b"Ma");
        assert_eq!(base64_decode("TQ==").unwrap(), b"M");
        assert_eq!(base64_decode("").unwrap(), b"");
        assert_eq!(base64_decode("//8A").unwrap(), [255, 255, 0]);
        assert!(base64_decode("TQ=a").is_none());
        assert!(base64_decode("T").is_none());
        assert!(base64_decode("TQ===").is_none());
        assert!(base64_decode("T Q=").is_none());
    }

    #[test]
    fn a_saved_preset_file_gets_a_safe_name_and_never_replaces_one() {
        let dir = std::env::temp_dir().join(format!("donkey-save-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let a = save_file(&dir, "My Pad.donkey.json", "{}".as_bytes(), FileKind::Preset).unwrap();
        assert_eq!(a.file_name().unwrap(), "My Pad.donkey.json");
        let b = save_file(&dir, "My Pad.donkey.json", "[]".as_bytes(), FileKind::Preset).unwrap();
        assert_eq!(b.file_name().unwrap(), "My Pad (2).donkey.json");
        assert_eq!(std::fs::read_to_string(&a).unwrap(), "{}");
        let c = save_file(&dir, "../../etc/passwd", "x".as_bytes(), FileKind::Preset).unwrap();
        assert_eq!(c.parent().unwrap(), dir.as_path());
        assert_eq!(c.file_name().unwrap(), "etcpasswd.donkey.json");
        assert_eq!(save_file(&dir, "///", "x".as_bytes(), FileKind::Preset).unwrap().file_name().unwrap(), "donkey.donkey.json");
        // A bounced loop or a MIDI file keeps its own ending, never another.
        assert_eq!(save_file(&dir, "Loop.wav", b"RIFF", FileKind::Wav).unwrap().file_name().unwrap(), "Loop.wav");
        assert_eq!(save_file(&dir, "x.mid.exe", b"MThd", FileKind::Midi).unwrap().file_name().unwrap(), "xmidexe.mid");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_save_is_written_off_the_callers_thread_and_answered_on_a_poll() {
        let (tx, _rx) = sync_channel(16);
        let b = Bridge::new(Arc::new(DonkeyParams::new()), tx, Arc::new(Default::default()));
        let rec = Record::new(&b);
        let dir = std::env::temp_dir().join(format!("donkey-save-later-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        b.save_later(Some(dir.clone()), 7, "Pad".into(), "{}".into(), None);
        let start = std::time::Instant::now();
        let reply = loop {
            let got = b.handle(r#"{"t":"poll"}"#, &rec).concat();
            if got.contains("\"saved\"") {
                break got;
            }
            assert!(start.elapsed() < std::time::Duration::from_secs(5), "no answer");
            std::thread::sleep(std::time::Duration::from_millis(5));
        };
        assert!(reply.contains("\"id\":7") && reply.contains("Pad.donkey.json"), "{reply}");
        assert_eq!(std::fs::read_to_string(dir.join("Pad.donkey.json")).unwrap(), "{}");
        // Answered once.
        assert!(!b.handle(r#"{"t":"poll"}"#, &rec).concat().contains("saved"));
        // A save from a page that has since gone isn't answered to the next page.
        b.save_later(Some(dir.clone()), 9, "Old".into(), "{}".into(), None);
        b.finish_saves();
        assert!(dir.join("Old.donkey.json").exists(), "finish_saves waits for the write");
        b.handle(r#"{"t":"ready"}"#, &rec);
        assert!(!b.handle(r#"{"t":"poll"}"#, &rec).concat().contains("saved"));
        b.save_later(None, 8, "Pad".into(), "{}".into(), None);
        let start = std::time::Instant::now();
        loop {
            let got = b.handle(r#"{"t":"poll"}"#, &rec).concat();
            if got.contains("\"saved\"") {
                assert!(got.contains("\"id\":8") && got.contains("error"), "{got}");
                break;
            }
            assert!(start.elapsed() < std::time::Duration::from_secs(5), "no answer");
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_file_that_fails_to_write_is_taken_away() {
        struct Full;
        impl std::io::Write for Full {
            fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
                // Takes a byte, then runs out of room.
                if b.len() > 1 { Ok(1) } else { Err(std::io::Error::other("disk full")) }
            }
            fn flush(&mut self) -> std::io::Result<()> {
                Ok(())
            }
        }
        let dir = std::env::temp_dir().join(format!("donkey-save-fail-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("half.donkey.json");
        std::fs::write(&path, "x").unwrap();
        let err = write_or_remove(Full, &path, b"{}").unwrap_err();
        assert!(err.contains("disk full"), "{err}");
        assert!(!path.exists(), "the half-written file is gone");
        let _ = std::fs::remove_dir_all(&dir);
    }

    use super::*;
    use donkey_dsp::params::index_of;
    use std::cell::RefCell;
    use std::sync::mpsc::sync_channel;

    /// Stands in for the host: records the writes sent, and holds the values it has taken.
    struct Record(RefCell<Vec<(usize, f32)>>, RefCell<Vec<f32>>);
    impl Record {
        fn new(b: &Bridge) -> Self {
            Self(RefCell::new(Vec::new()), RefCell::new(b.params.list.iter().map(|p| p.normalized_unmodulated()).collect()))
        }
    }
    impl Setter for Record {
        fn set(&self, i: usize, n: f32) {
            self.0.borrow_mut().push((i, n));
        }
        fn host_value(&self, i: usize) -> f32 {
            self.1.borrow()[i]
        }
    }

    #[test]
    fn edits_go_to_the_host_and_echoes_stay_quiet() {
        let (tx, rx) = sync_channel(16);
        let b = Bridge::new(Arc::new(DonkeyParams::new()), tx, Arc::new(Default::default()));
        let rec = Record::new(&b);
        let i = index_of("f1.cutoff").unwrap();
        assert!(b.handle(r#"{"t":"ready"}"#, &rec).concat().contains("\"t\":\"init\""));
        b.handle(&format!(r#"{{"t":"param","i":{i},"v":1000}}"#), &rec);
        let (si, n) = rec.0.borrow()[0];
        assert_eq!(si, i);
        assert!((plain(&PARAMS[i], n) - 1000.0).abs() < 0.01);
        // The host echoes the change: the page already knows.
        b.host_changed("f1.cutoff", n);
        assert!(b.handle(r#"{"t":"poll"}"#, &rec).is_empty());
        // Automation from the host does reach the page.
        b.host_changed("f1.cutoff", 0.25);
        assert!(b.handle(r#"{"t":"poll"}"#, &rec).concat().contains("\"params\""));
        // Notes go straight to the audio thread.
        b.handle(r#"{"t":"on","note":60,"vel":0.8,"ch":0}"#, &rec);
        assert!(matches!(rx.try_recv(), Ok(Msg::Live(Live::On { note: 60, .. }))));
        // Malformed messages are ignored.
        assert!(b.handle("{nope", &rec).is_empty());
    }

    #[test]
    fn a_reopened_editor_hears_the_latest_stats_with_the_host_stopped() {
        let (tx, _rx) = sync_channel(16);
        let b = Bridge::new(Arc::new(DonkeyParams::new()), tx, Arc::new(Default::default()));
        let rec = Record::new(&b);
        // The audio thread reported the morph where the host's mod wheel put it.
        b.stats.morph.store(1f32.to_bits(), Ordering::Relaxed);
        b.stats.seq.fetch_add(1, Ordering::Release);
        b.handle(r#"{"t":"ready"}"#, &rec);
        assert!(b.handle(r#"{"t":"poll"}"#, &rec).concat().contains("\"morph\":1.0"));
        assert!(b.handle(r#"{"t":"poll"}"#, &rec).is_empty(), "sent once");
        // The editor closes and opens again, the host rendering nothing meanwhile.
        b.editor_closed();
        b.handle(r#"{"t":"ready"}"#, &rec);
        assert!(b.handle(r#"{"t":"poll"}"#, &rec).concat().contains("\"morph\":1.0"));
    }

    #[test]
    fn a_page_taking_over_sees_edits_still_on_their_way() {
        let (tx, _rx) = sync_channel(16);
        let b = Bridge::new(Arc::new(DonkeyParams::new()), tx, Arc::new(Default::default()));
        let rec = Record::new(&b);
        let i = index_of("f1.cutoff").unwrap();
        b.handle(r#"{"t":"ready"}"#, &rec);
        b.handle(&format!(r#"{{"t":"param","i":{i},"v":1234}}"#), &rec);
        // Another page connects before the host has taken the write.
        let init: serde_json::Value = serde_json::from_str(&b.handle(r#"{"t":"ready"}"#, &rec).concat()).unwrap();
        assert!((init["values"][i].as_f64().unwrap() - 1234.0).abs() < 0.01);
        // The echo then needs no telling.
        let (_, n) = rec.0.borrow()[0];
        b.host_changed("f1.cutoff", n);
        assert!(b.handle(r#"{"t":"poll"}"#, &rec).is_empty());
    }

    #[test]
    fn a_page_taking_over_sees_automation_after_an_echo() {
        let (tx, _rx) = sync_channel(16);
        let b = Bridge::new(Arc::new(DonkeyParams::new()), tx, Arc::new(Default::default()));
        let rec = Record::new(&b);
        let i = index_of("f1.cutoff").unwrap();
        b.handle(r#"{"t":"ready"}"#, &rec);
        b.handle(&format!(r#"{{"t":"param","i":{i},"v":1234}}"#), &rec);
        // The host takes the write, then automation moves it on, all before the next message.
        host_takes(&b, &rec);
        b.host_changed("f1.cutoff", 0.9);
        let init: serde_json::Value = serde_json::from_str(&b.handle(r#"{"t":"ready"}"#, &rec).concat()).unwrap();
        let shown = init["values"][i].as_f64().unwrap();
        assert!((shown - 1234.0).abs() > 0.01, "the taken write isn't shown over the host's value");
        assert!((shown - b.value(i)).abs() < 1e-9);
    }

    /// Plays the host's part: takes every write sent so far and echoes it back.
    fn host_takes(b: &Bridge, rec: &Record) {
        for (i, n) in rec.0.borrow_mut().drain(..) {
            rec.1.borrow_mut()[i] = n;
            b.host_changed(PARAMS[i].id, n);
        }
    }

    #[test]
    fn automation_while_a_batch_is_on_its_way_frees_no_room() {
        let (tx, _rx) = sync_channel(16);
        let b = Bridge::new(Arc::new(DonkeyParams::new()), tx, Arc::new(Default::default()));
        let rec = Record::new(&b);
        let values: Vec<f64> = (0..PARAM_COUNT)
            .map(|i| {
                let d = &PARAMS[i];
                if plain(d, rec.host_value(i)) == d.max as f64 { d.min as f64 } else { d.max as f64 }
            })
            .collect();
        b.handle(&json!({ "t": "patch", "values": values }).to_string(), &rec);
        assert_eq!(rec.0.borrow().len(), IN_FLIGHT);
        // The host reports other values for parameters in the batch before taking it.
        let sent: Vec<usize> = rec.0.borrow().iter().map(|&(i, _)| i).collect();
        for &i in sent.iter().take(10) {
            let other = if rec.host_value(i) == 0.5 { 0.25 } else { 0.5 };
            b.host_changed(PARAMS[i].id, other);
        }
        b.handle(r#"{"t":"poll"}"#, &rec);
        assert_eq!(rec.0.borrow().len(), IN_FLIGHT, "no write is taken until its own echo");
    }

    #[test]
    fn a_whole_patch_reaches_the_host_in_batches_it_has_room_for() {
        let (tx, _rx) = sync_channel(16);
        let b = Bridge::new(Arc::new(DonkeyParams::new()), tx, Arc::new(Default::default()));
        let rec = Record::new(&b);
        // A patch with every parameter moved off where the host has it.
        let values: Vec<f64> = (0..PARAM_COUNT)
            .map(|i| {
                let d = &PARAMS[i];
                let now = plain(d, rec.host_value(i));
                if now == d.max as f64 { d.min as f64 } else { d.max as f64 }
            })
            .collect();
        let want: Vec<f32> = values.iter().enumerate().map(|(i, v)| normalized(&PARAMS[i], *v)).collect();
        let changed = (0..PARAM_COUNT).filter(|&i| want[i] != rec.host_value(i)).count();
        assert!(changed > IN_FLIGHT, "the test needs more changes than one batch");
        b.handle(&json!({ "t": "patch", "values": values }).to_string(), &rec);
        // The engine has the whole patch at once; the host gets no more than it has room for.
        assert!(b.inbox.has_patch());
        assert_eq!(rec.0.borrow().len(), IN_FLIGHT);
        // Nothing more until the host has taken those.
        b.handle(r#"{"t":"poll"}"#, &rec);
        assert_eq!(rec.0.borrow().len(), IN_FLIGHT);
        let mut total = 0;
        for _ in 0..4 {
            total += rec.0.borrow().len();
            host_takes(&b, &rec);
            b.handle(r#"{"t":"poll"}"#, &rec);
        }
        assert_eq!(total, changed);
        for i in 0..PARAM_COUNT {
            assert_eq!(rec.host_value(i), want[i], "{}", PARAMS[i].id);
        }
    }

    #[test]
    fn a_value_set_back_before_the_host_takes_the_first_still_arrives() {
        let (tx, _rx) = sync_channel(16);
        let b = Bridge::new(Arc::new(DonkeyParams::new()), tx, Arc::new(Default::default()));
        let rec = Record::new(&b);
        let i = index_of("f1.cutoff").unwrap();
        let start = plain(&PARAMS[i], rec.host_value(i));
        b.handle(&format!(r#"{{"t":"param","i":{i},"v":2000}}"#), &rec);
        b.handle(&format!(r#"{{"t":"param","i":{i},"v":{start}}}"#), &rec);
        // The second waits for the first, then follows it.
        assert_eq!(rec.0.borrow().len(), 1);
        host_takes(&b, &rec);
        b.handle(r#"{"t":"poll"}"#, &rec);
        let sent = rec.0.borrow().clone();
        assert_eq!(sent.len(), 1);
        assert!((plain(&PARAMS[i], sent[0].1) - start).abs() < 0.01);
        host_takes(&b, &rec);
        assert!((plain(&PARAMS[i], rec.host_value(i)) - start).abs() < 0.01);
    }

    #[test]
    fn controls_and_settings_are_never_lost_to_a_full_queue() {
        let (tx, _rx) = sync_channel(2);
        let b = Bridge::new(Arc::new(DonkeyParams::new()), tx, Arc::new(Default::default()));
        let rec = Record::new(&b);
        b.handle(r#"{"t":"on","note":60,"vel":0.8,"ch":0}"#, &rec);
        for k in 0..300 {
            b.handle(&format!(r#"{{"t":"xy","i":0,"v":{}}}"#, f64::from(k) / 300.0), &rec);
        }
        // The pads don't take room in the queue: the release still fits.
        b.handle(r#"{"t":"off","note":60,"ch":0}"#, &rec);
        assert!(!b.inbox.overflowed_yet());
        // Notes that don't fit wait their turn; only past what can be held back is anything lost.
        for _ in 0..HELD_BACK {
            b.handle(r#"{"t":"on","note":62,"vel":0.8,"ch":0}"#, &rec);
        }
        assert!(!b.inbox.overflowed_yet());
        b.handle(r#"{"t":"on","note":62,"vel":0.8,"ch":0}"#, &rec);
        assert!(b.inbox.overflowed_yet());
    }

    /// An engine reading this bridge's queue and inbox.
    fn engine_for(b: &Bridge, rx: std::sync::mpsc::Receiver<Msg>) -> crate::engine::Engine {
        let mut e = crate::engine::Engine::new(48000.0, 512, &donkey_dsp::params::default_values(), rx, Arc::new(Default::default()));
        e.inbox = b.inbox.clone();
        e.prepare();
        e
    }

    fn gated_notes(e: &crate::engine::Engine) -> Vec<i32> {
        e.synth.voices().iter().filter(|v| v.gate).map(|v| v.note).collect()
    }

    #[test]
    fn a_panic_that_waits_for_room_keeps_its_place_among_the_notes() {
        let (tx, rx) = sync_channel(2);
        let b = Bridge::new(Arc::new(DonkeyParams::new()), tx, Arc::new(Default::default()));
        let rec = Record::new(&b);
        let mut e = engine_for(&b, rx);
        b.handle(r#"{"t":"on","note":60,"vel":0.8,"ch":0}"#, &rec);
        b.handle(r#"{"t":"on","note":62,"vel":0.8,"ch":0}"#, &rec);
        // The queue is full: the panic and the note after it wait.
        b.handle(r#"{"t":"panic"}"#, &rec);
        b.handle(r#"{"t":"on","note":64,"vel":0.8,"ch":0}"#, &rec);
        e.receive();
        assert_eq!(gated_notes(&e), vec![60, 62], "the panic hasn't been sent yet");
        // The next message from the page sends what waited, in order.
        b.handle(r#"{"t":"poll"}"#, &rec);
        e.receive();
        assert_eq!(gated_notes(&e), vec![64], "the panic stopped what came before it, not after");
    }

    #[test]
    fn closing_the_editor_lets_go_of_what_it_held() {
        use crate::midi::Sink;
        let (tx, rx) = sync_channel(16);
        let b = Bridge::new(Arc::new(DonkeyParams::new()), tx, Arc::new(Default::default()));
        let rec = Record::new(&b);
        let mut e = engine_for(&b, rx);
        e.note_on(48, 0.8, 0); // the host's
        b.handle(r#"{"t":"sustain","on":true}"#, &rec);
        b.handle(r#"{"t":"on","note":60,"vel":0.8,"ch":0}"#, &rec);
        b.handle(r#"{"t":"off","note":60,"ch":0}"#, &rec); // held by the on-screen pedal
        b.handle(r#"{"t":"on","note":64,"vel":0.8,"ch":0}"#, &rec);
        e.receive();
        b.editor_closed();
        e.receive();
        let sounding: Vec<i32> = e.synth.voices().iter().filter(|v| v.gate).map(|v| v.note).collect();
        assert_eq!(sounding, vec![48], "only the host's note plays on");
        // And the on-screen pedal is up: a host note now ends when released.
        e.note_on(50, 0.8, 0);
        Sink::note_off(&mut e, 50, 0);
        assert!(e.synth.voices().iter().all(|v| v.note != 50 || !v.gate));
    }

    #[test]
    fn a_new_engine_gets_nothing_held_back_for_the_old_one() {
        let (tx, rx) = sync_channel(1);
        let b = Bridge::new(Arc::new(DonkeyParams::new()), tx, Arc::new(Default::default()));
        let rec = Record::new(&b);
        b.handle(r#"{"t":"on","note":60,"vel":0.8,"ch":0}"#, &rec);
        b.handle(r#"{"t":"on","note":64,"vel":0.8,"ch":0}"#, &rec); // held back
        // The host restarts processing: the queue and what was held back are dropped.
        while rx.try_recv().is_ok() {}
        b.discard_held();
        let mut e = engine_for(&b, rx);
        b.handle(r#"{"t":"poll"}"#, &rec);
        e.receive();
        assert!(gated_notes(&e).is_empty(), "nothing from before the restart plays");
    }

    #[test]
    fn notes_after_an_overflow_wait_until_it_is_dealt_with() {
        let (tx, rx) = sync_channel(1);
        let b = Bridge::new(Arc::new(DonkeyParams::new()), tx, Arc::new(Default::default()));
        let rec = Record::new(&b);
        let mut e = engine_for(&b, rx);
        b.handle(r#"{"t":"on","note":60,"vel":0.8,"ch":0}"#, &rec);
        // More than can be held back: dropped, and the gate closes.
        for _ in 0..=HELD_BACK {
            b.handle(r#"{"t":"off","note":60,"ch":0}"#, &rec);
        }
        assert!(b.inbox.gated());
        // A note played now waits behind the gate, though the queue has room once drained.
        e.receive();
        b.handle(r#"{"t":"on","note":67,"vel":0.8,"ch":0}"#, &rec);
        assert!(gated_notes(&e).is_empty(), "the interface's note let go after the overflow");
        assert!(!b.inbox.gated());
        b.handle(r#"{"t":"poll"}"#, &rec);
        e.receive();
        assert_eq!(gated_notes(&e), vec![67], "the note after the overflow plays");
    }

    #[test]
    fn settings_stay_with_the_project() {
        let (tx, _rx) = sync_channel(16);
        let b = Bridge::new(Arc::new(DonkeyParams::new()), tx, Arc::new(Default::default()));
        let rec = Record::new(&b);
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
        b.handle(r#"{"t":"user","o":1,"data":"abc"}"#, &rec);
        // The page hears about all of it when it opens again.
        let init = b.handle(r#"{"t":"ready"}"#, &rec).concat();
        assert!(init.contains(r#""tables":["","abc","",""]"#));
        assert!(init.contains(r#""auxCc":0"#) && init.contains(r#""mpe":"auto""#) && init.contains(r#"\"root\":2"#));
        b.handle(r#"{"t":"tuning","pitches":null,"setting":"x"}"#, &rec);
        assert!(b.params.extra.lock().unwrap().tuning_setting.is_empty());
    }
}
