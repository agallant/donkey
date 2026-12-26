//! The sound engine as the plugin runs it: the synth and the effects rack, driven the way the web
//! app's worklet and engine.ts drive them, with the slow work (wavetables, reverb impulse
//! responses) handed to a background thread.
//!
//! The effects run in 128-frame quanta, like Web Audio, so the output is one quantum behind the
//! input (the plugin reports that latency to the host). The synth itself renders up to each event's
//! exact frame, so notes and controller changes stay sample-accurate.

use donkey_dsp::fx::{reverb_ir, Convolver, FxChain, ReverbRequest, QUANTUM};
use donkey_dsp::generated::{src, CLASSIC_INDEX, CUSTOM_TABLE, HARMONICS, MOD_SLOTS, OSC_COUNT, P, PARAMS, PARAM_COUNT, TABLE_SLOTS};
use donkey_dsp::guard::LoadGuard;
use donkey_dsp::params::{index_of, morph_keeps, morph_value, sanitize, to_norm};
use donkey_dsp::rng::Rng;
use donkey_dsp::synth::Synth;
use donkey_dsp::voice::{slot_values, BLOCK};
use donkey_dsp::wavetables::{build_additive, build_table, build_user, sine_table, AdditiveSpec};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::Receiver;
use std::sync::{Arc, Mutex};

const OSC_TYPE_TABLE: f32 = 1.0;
const OSC_TYPE_ADDITIVE: f32 = 3.0;
/// The web app waits this long after the last edit to an additive oscillator before rebuilding its
/// table (the bars are dragged continuously); automation can move them just as fast.
const ADDITIVE_DEBOUNCE: f64 = 0.06;
/// Quanta between load readings and stats updates (as in the worklet: ~32 ms at 48 kHz).
const STATS_EVERY: usize = 12;
/// Host tempos outside this range are clamped (the tempo knob itself covers 40–240).
const HOST_TEMPO: (f64, f64) = (20.0, 999.0);

/// Additive oscillator slot (`osc` 0-based), as params.ts numbers them.
pub const fn additive_index(osc: usize) -> usize {
    CLASSIC_INDEX + 1 + osc
}

/// Custom (user) table slot (`osc` 0-based).
pub const fn user_index(osc: usize) -> usize {
    CLASSIC_INDEX + 1 + OSC_COUNT + osc
}

/// Counts the engines made in this process. The background thread outlives an engine (the host
/// can reinitialize the plugin while a build is on its way), and a new engine starts its build
/// counters again, so each build says which engine asked for it.
static ENGINES: AtomicU32 = AtomicU32::new(0);

/// Work for the background thread.
pub enum Job {
    Table(usize),
    /// `engine` is the engine that asked (see ENGINES), `seq` the edit it was asked for after,
    /// `step` counts the builds asked for (see `apply`).
    Additive { engine: u32, osc: usize, seq: u32, step: u32, spec: Box<AdditiveSpec> },
    /// An impulse response at this sample rate.
    Reverb(ReverbRequest, f64),
    /// Something the audio thread let go of, to be freed here instead.
    Drop(Garbage),
}

pub enum Garbage {
    Table(Arc<[f32]>),
    Reverb(Box<Convolver>),
    Tuning(Box<[f64]>),
    Patch(Box<[f32]>),
}

/// A morph target on its way to the audio thread: Some(values), or None for none.
type MorphTarget = Option<Box<[f32]>>;

/// Messages to the audio thread: finished background work, and changes from the main thread.
pub enum Msg {
    Table(usize, Arc<[f32]>),
    Additive { engine: u32, osc: usize, seq: u32, step: u32, data: Arc<[f32]> },
    /// A convolver, and the sample rate its impulse response was built for.
    Reverb(ReverbRequest, f64, Box<Convolver>),
    /// Oscillator `osc`'s own sound (None for the plain sine an empty slot holds), built for the
    /// main thread's generation `gen` of that slot.
    User { osc: usize, gen: u32, data: Option<UserSound> },
    /// 128 key pitches in semitones, or None for equal temperament.
    Tuning(Option<Box<[f64]>>),
    /// The sound to morph into (every setting), or None for none.
    Morph(MorphTarget),
    /// Every parameter at once (a patch load): resets the voices, like the web app.
    Patch(Box<[f32]>),
    Guard(bool),
    Panic,
    /// Playing from the interface (its keyboard, wheels and pads).
    Live(Live),
}

/// The continuous controls the interface moves, in [`Inbox`] order.
const BEND: usize = 0;
const WHEEL: usize = 1;
const PRESSURE: usize = 2;
const AUX: usize = 3;
const XY: usize = 4;
const CONTROLS: usize = XY + 4;
// Flags in `Inbox::dirty`, after one per control.
const GUARD: u32 = 1 << CONTROLS;
const PATCH: u32 = GUARD << 1;
const TUNING: u32 = GUARD << 2;
const PANIC: u32 = GUARD << 3;
const OVERFLOW: u32 = GUARD << 4;
/// Closed with a panic or overflow flag, in the same word so the two change together: the interface
/// holds back its notes until the audio thread has dealt with it, so none sent after it is caught
/// up in it.
const GATE: u32 = GUARD << 5;
const MORPH: u32 = GUARD << 6;

/// What the interface sends that must not be lost to a full queue (the audio thread may not be
/// running to empty it): the latest value of each continuous control, the latest patch, tuning
/// and overload setting, and a panic. Notes go through the queue, in order; if it ever overflows,
/// the audio thread lets go of whatever the interface is holding once it catches up (its notes and
/// its pedal, not the host's), so no note is left without its release.
#[derive(Default)]
pub struct Inbox {
    dirty: AtomicU32,
    controls: [AtomicU64; CONTROLS],
    guard: AtomicBool,
    patch: Mutex<Option<Box<[f32]>>>,
    /// Some(tuning) when a change is waiting (the tuning itself None for equal temperament).
    tuning: Mutex<Option<Option<Box<[f64]>>>>,
    /// Some(target) when a change is waiting (the target itself None for no morph).
    morph: Mutex<Option<MorphTarget>>,
}

impl Inbox {
    fn flag(&self, f: u32) {
        self.dirty.fetch_or(f, Ordering::AcqRel);
    }

    /// A continuous control (bend, wheel, pressure, aux, the XY pads): only the latest value counts.
    pub fn control(&self, l: Live) {
        let (c, v) = match l {
            Live::Bend(v) => (BEND, v),
            Live::Wheel(v) => (WHEEL, v),
            Live::Pressure(v) => (PRESSURE, v),
            Live::Aux(v) => (AUX, v),
            Live::Xy(i, v) if i < 4 => (XY + i, v),
            _ => return,
        };
        self.controls[c].store(v.to_bits(), Ordering::Release);
        self.flag(1 << c);
    }

    pub fn guard(&self, on: bool) {
        self.guard.store(on, Ordering::Release);
        self.flag(GUARD);
    }

    /// A whole patch; a newer one takes the place of one not yet taken up.
    pub fn patch(&self, values: Box<[f32]>) {
        if let Ok(mut p) = self.patch.lock() {
            *p = Some(values);
        }
        self.flag(PATCH);
    }

    pub fn tuning(&self, pitches: Option<Box<[f64]>>) {
        if let Ok(mut t) = self.tuning.lock() {
            *t = Some(pitches);
        }
        self.flag(TUNING);
    }

    /// The sound to morph into; a newer one takes the place of one not yet taken up.
    pub fn morph(&self, values: MorphTarget) {
        if let Ok(mut m) = self.morph.lock() {
            *m = Some(values);
        }
        self.flag(MORPH);
    }

    /// A panic that couldn't wait for room in the queue. Closes the gate.
    pub fn panic(&self) {
        self.flag(GATE | PANIC);
    }

    /// Notes or other ordered messages had to be dropped. Closes the gate.
    pub fn overflowed(&self) {
        self.flag(GATE | OVERFLOW);
    }

    /// The interface has gone (its editor closed): the audio thread lets go of the notes and
    /// pedal it held, as after an overflow. The host's carry on.
    pub fn release_interface(&self) {
        self.overflowed();
    }

    /// Is the interface to hold back its notes (a panic or overflow not yet dealt with)?
    pub fn gated(&self) -> bool {
        self.dirty.load(Ordering::Acquire) & GATE != 0
    }

    /// Takes what is waiting, leaving the gate as it is.
    fn take(&self) -> u32 {
        self.dirty.fetch_and(GATE, Ordering::AcqRel)
    }

    /// A panic or overflow has been dealt with: opens the gate, unless another has come up since
    /// it was taken (then the gate stays closed until that one is dealt with too).
    fn reopen(&self) {
        let mut cur = self.dirty.load(Ordering::Acquire);
        while cur & (PANIC | OVERFLOW) == 0 {
            match self.dirty.compare_exchange_weak(cur, cur & !GATE, Ordering::AcqRel, Ordering::Acquire) {
                Ok(_) => break,
                Err(now) => cur = now,
            }
        }
    }

    /// Drops a patch, tuning or overload setting not yet taken up: they were for a project the
    /// host has since replaced with another.
    pub fn forget_settings(&self) {
        self.dirty.fetch_and(!(PATCH | TUNING | GUARD | MORPH), Ordering::AcqRel);
        if let Ok(mut p) = self.patch.lock() {
            p.take();
        }
        if let Ok(mut t) = self.tuning.lock() {
            t.take();
        }
        if let Ok(mut m) = self.morph.lock() {
            m.take();
        }
    }

    #[cfg(test)]
    pub fn overflowed_yet(&self) -> bool {
        self.dirty.load(Ordering::Acquire) & OVERFLOW != 0
    }

    #[cfg(test)]
    pub fn has_patch(&self) -> bool {
        self.patch.lock().map(|p| p.is_some()).unwrap_or(false)
    }
}

/// What the interface plays: the web app's worklet messages.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Live {
    On { note: i32, vel: f64, ch: i32 },
    Off { note: i32, ch: i32 },
    Bend(f64),
    Wheel(f64),
    Pressure(f64),
    /// k: 0 pitch offset (semitones), 1 pressure, 2 slide; `note` -1 for a whole channel.
    Expr { k: usize, ch: i32, v: f64, note: i32 },
    ExprReset,
    Aux(f64),
    Xy(usize, f64),
    Sustain(bool),
}

impl Job {
    /// Does the work; returns what the audio thread should receive, if anything.
    pub fn run(self) -> Option<Msg> {
        match self {
            Job::Table(index) => Some(Msg::Table(index, build_table(index).into())),
            Job::Additive { engine, osc, seq, step, spec } => Some(Msg::Additive { engine, osc, seq, step, data: build_additive(&spec).into() }),
            Job::Reverb(req, sr) => {
                let mut rng = Rng::from_time();
                let (l, r) = reverb_ir::impulse_response(req.size, req.damp, sr, || rng.next());
                Some(Msg::Reverb(req, sr, Box::new(Convolver::new(&l, &r))))
            }
            Job::Drop(g) => {
                drop(g);
                None
            }
        }
    }
}

/// An oscillator's own sound: a custom wavetable, or a recorded sound for the Sample type.
pub enum UserSound {
    Table(Arc<[f32]>),
    Sample(Arc<[f32]>),
}

/// Unpacks oscillator `osc`'s own sound from its patch string (resynth.rs or grains.rs), building
/// the table for a custom wavetable, off the audio thread.
pub fn user_table(data: &str) -> Option<UserSound> {
    if donkey_dsp::grains::is_sample(data) {
        return donkey_dsp::grains::decode_sample(data).map(|d| UserSound::Sample(d.into()));
    }
    let spectra = donkey_dsp::resynth::decode_user_table(data)?;
    Some(UserSound::Table(build_user(&spectra, donkey_dsp::resynth::USER_HARMONICS).into()))
}

/// What the interface shows about the engine, updated from the audio thread.
#[derive(Default)]
pub struct Stats {
    pub voices: AtomicU32,
    /// f32 bits: the smoothed share of real time spent rendering.
    pub load: AtomicU32,
    pub cap: AtomicU32,
    /// f32 bits: Env 1-4 then LFO 1-4 of the most recently started voice.
    pub mods: [AtomicU32; 8],
    /// f32 bits: what each mod-matrix slot adds right now, for the most recently started voice.
    pub slots: [AtomicU32; MOD_SLOTS],
    /// f32 bits: how far into the morph target the synth plays (0 without one), with what Morph
    /// By follows from the host (its mod wheel and Aux), which the interface doesn't see.
    pub morph: AtomicU32,
    /// Bumped on every update.
    pub seq: AtomicU32,
}

/// Per-parameter roles, worked out once.
#[derive(Clone, Copy, Default)]
struct Role {
    /// Read by the effects rack (fx.* and master.volume), not the synth.
    fx: bool,
    /// An oscillator's type or table: which wavetables must be loaded.
    tables: bool,
    /// Shapes this oscillator's additive table (osc + 1; 0 = none).
    additive: u8,
}

struct AdditiveIds {
    a: [usize; HARMONICS],
    b: [usize; HARMONICS],
    tilt: usize,
    odd: usize,
}

pub struct Engine {
    sr: f64,
    pub synth: Synth,
    fx: FxChain,
    /// Every parameter as last set (the tempo param keeps its own value under host tempo).
    values: Vec<f32>,
    /// What the effects rack sees: `values` with the tempo in effect, blended into the morph target.
    fx_values: Vec<f32>,
    /// The morph target (allocated once), whether there is one, and how far into it the effects
    /// were last blended.
    morph_to: Vec<f32>,
    morph_on: bool,
    fx_morph_at: f64,
    roles: Vec<Role>,
    additive_ids: Vec<AdditiveIds>,
    host_tempo: Option<f64>,
    fx_dirty: bool,
    tables_dirty: bool,
    requested: [bool; TABLE_SLOTS],
    /// Bumped by an edit, patch or morph target: builds asked for before it are out of date.
    additive_seq: [u32; OSC_COUNT],
    /// Counts the builds asked for, and the newest one installed, so an older one never replaces it.
    additive_asked: [u32; OSC_COUNT],
    additive_installed: [u32; OSC_COUNT],
    /// This engine's number (see ENGINES).
    generation: u32,
    /// Frames left before an edited additive table is rebuilt (None = nothing pending).
    additive_wait: [Option<usize>; OSC_COUNT],
    reverb_pending: Option<(i64, i64)>,
    user_gen: Arc<[AtomicU32; OSC_COUNT]>,
    rx: Receiver<Msg>,
    garbage: Vec<Garbage>,
    sine: Arc<[f32]>,
    // One quantum of synth output on its way to the effects.
    in_l: Vec<f32>,
    in_r: Vec<f32>,
    dry_l: Vec<f32>,
    dry_r: Vec<f32>,
    out_l: Vec<f32>,
    out_r: Vec<f32>,
    fill: usize,
    /// Frames of time passed that the synth hasn't rendered yet (less than one block).
    waiting: usize,
    // Rendered audio waiting for the host: always one quantum ahead.
    ring_l: Vec<f32>,
    ring_r: Vec<f32>,
    ring_read: usize,
    ring_len: usize,
    guard: LoadGuard,
    busy: f64,
    frames: usize,
    quanta: usize,
    pub stats: Arc<Stats>,
    /// The notes the interface holds, one bit per channel (0..32) for each key, and whether it holds
    /// the pedal: what to let go of if its queue overflows.
    ui_held: [u32; 128],
    ui_sustain: bool,
    /// Whether the host's MIDI holds the pedal. The synth has one pedal: it's down while either is.
    pub(crate) host_sustain: bool,
    /// What the interface sends outside the queue (shared with bridge.rs).
    pub inbox: Arc<Inbox>,
}

impl Engine {
    /// `max_block` is the largest buffer the host will ask for. `rx` receives finished background
    /// work and main-thread changes; `user_gen` tells which custom-table builds are current.
    pub fn new(sr: f64, max_block: usize, values: &[f32], rx: Receiver<Msg>, user_gen: Arc<[AtomicU32; OSC_COUNT]>) -> Self {
        Self::with_rng(sr, max_block, values, rx, user_gen, Rng::from_time())
    }

    /// As [`Engine::new`], with the synth's random source given (for repeatable renders).
    pub fn with_rng(sr: f64, max_block: usize, values: &[f32], rx: Receiver<Msg>, user_gen: Arc<[AtomicU32; OSC_COUNT]>, rng: Rng) -> Self {
        let mut roles = vec![Role::default(); PARAM_COUNT];
        for (i, d) in PARAMS.iter().enumerate() {
            roles[i].fx = d.id.starts_with("fx.") || d.id == "master.volume";
        }
        let id = |s: String| index_of(&s).unwrap_or_else(|| panic!("no parameter {s}"));
        let mut additive_ids = Vec::with_capacity(OSC_COUNT);
        for o in 0..OSC_COUNT {
            roles[P.osc[o].kind].tables = true;
            roles[P.osc[o].table].tables = true;
            let k = format!("osc{}", o + 1);
            let ids = AdditiveIds {
                a: std::array::from_fn(|h| id(format!("{k}.addA{}", h + 1))),
                b: std::array::from_fn(|h| id(format!("{k}.addB{}", h + 1))),
                tilt: id(format!("{k}.addTilt")),
                odd: id(format!("{k}.addOdd")),
            };
            for &i in ids.a.iter().chain(ids.b.iter()).chain([ids.tilt, ids.odd, P.osc[o].kind].iter()) {
                roles[i].additive = o as u8 + 1;
            }
            additive_ids.push(ids);
        }
        let mut v = donkey_dsp::params::default_values();
        for (i, x) in values.iter().take(PARAM_COUNT).enumerate() {
            v[i] = sanitize(&PARAMS[i], *x as f64) as f32;
        }
        let mut synth = Synth::new(sr, rng);
        synth.set_all(&v);
        let ring = QUANTUM * 2 + max_block.max(1);
        let mut e = Self {
            sr,
            synth,
            fx: FxChain::new(sr),
            fx_values: v.clone(),
            morph_to: vec![0.0; PARAM_COUNT],
            morph_on: false,
            fx_morph_at: 0.0,
            values: v,
            roles,
            additive_ids,
            host_tempo: None,
            fx_dirty: true,
            tables_dirty: true,
            requested: [false; TABLE_SLOTS],
            additive_seq: [0; OSC_COUNT],
            additive_asked: [0; OSC_COUNT],
            additive_installed: [0; OSC_COUNT],
            generation: ENGINES.fetch_add(1, Ordering::Relaxed).wrapping_add(1),
            additive_wait: [Some(0); OSC_COUNT],
            reverb_pending: None,
            user_gen,
            rx,
            garbage: Vec::with_capacity(64),
            sine: sine_table().into(),
            in_l: vec![0.0; QUANTUM],
            in_r: vec![0.0; QUANTUM],
            dry_l: vec![0.0; QUANTUM],
            dry_r: vec![0.0; QUANTUM],
            out_l: vec![0.0; QUANTUM],
            out_r: vec![0.0; QUANTUM],
            fill: 0,
            waiting: 0,
            ring_l: vec![0.0; ring],
            ring_r: vec![0.0; ring],
            ring_read: 0,
            ring_len: QUANTUM,
            guard: LoadGuard::default(),
            busy: 0.0,
            frames: 0,
            quanta: 0,
            stats: Arc::new(Stats::default()),
            inbox: Arc::new(Inbox::default()),
            ui_held: [0; 128],
            ui_sustain: false,
            host_sustain: false,
        };
        e.fx.update(&e.fx_values);
        e.fx.snap();
        e.fx_dirty = false;
        e
    }

    /// Gives back the message queue, for the next engine.
    pub fn into_receiver(self) -> Receiver<Msg> {
        self.rx
    }

    pub fn sample_rate(&self) -> f64 {
        self.sr
    }

    /// Frames of delay the engine adds, which the host compensates for: the quantum the effects
    /// run a step behind in, plus the output limiter's look-ahead.
    pub fn latency(&self) -> usize {
        QUANTUM + self.fx.latency()
    }

    pub fn value(&self, index: usize) -> f32 {
        self.values[index]
    }

    pub fn values(&self) -> &[f32] {
        &self.values
    }

    /// One parameter changed (host automation, the interface, or a restored state).
    pub fn set_param(&mut self, index: usize, value: f64) {
        let Some(def) = PARAMS.get(index) else { return };
        let v = sanitize(def, value) as f32;
        if self.values[index] == v {
            return;
        }
        self.values[index] = v;
        let role = self.roles[index];
        if role.fx {
            self.fx_values[index] = self.fx_value(index);
            self.fx_dirty = true;
            return;
        }
        if index == P.tempo {
            if self.host_tempo.is_some() {
                return;
            }
            self.fx_values[index] = v;
            self.fx_dirty = true;
        }
        self.synth.set_param(index, v as f64);
        if role.tables {
            self.tables_dirty = true;
        }
        if role.additive > 0 {
            self.edit_additive(role.additive as usize - 1);
        }
    }

    /// Every parameter at once (a patch load).
    pub fn set_all(&mut self, values: &[f32]) {
        for i in 0..PARAM_COUNT.min(values.len()) {
            self.values[i] = sanitize(&PARAMS[i], values[i] as f64) as f32;
        }
        self.fx_values.copy_from_slice(&self.values);
        self.synth.set_all(&self.values);
        self.blend_fx();
        if let Some(t) = self.host_tempo {
            self.apply_tempo(t);
        }
        self.fx_dirty = true;
        self.tables_dirty = true;
        for o in 0..OSC_COUNT {
            self.additive_seq[o] = self.additive_seq[o].wrapping_add(1);
            self.additive_wait[o] = Some(0);
        }
    }

    /// The host's tempo, when it has one: it overrides the tempo knob (arpeggiator, synced LFOs
    /// and delay) while it is there.
    pub fn set_host_tempo(&mut self, bpm: Option<f64>) {
        let bpm = bpm.filter(|b| b.is_finite() && *b > 0.0).map(|b| b.clamp(HOST_TEMPO.0, HOST_TEMPO.1));
        if bpm == self.host_tempo {
            return;
        }
        self.host_tempo = bpm;
        match bpm {
            Some(t) => self.apply_tempo(t),
            None => {
                let v = self.values[P.tempo];
                self.fx_values[P.tempo] = v;
                self.synth.set_param(P.tempo, v as f64);
            }
        }
        self.fx_dirty = true;
    }

    /// The host's transport: where it is, in beats, at the start of the block being processed,
    /// while it plays (None when stopped or it doesn't say). The arpeggiators follow its grid.
    /// The synth is `waiting` frames behind the host (it renders whole blocks), so it's placed
    /// that far back. Just after the transport starts (or loops) at beat zero, that would be a
    /// little before zero: it's placed at zero instead, under a block early, and the next call
    /// puts it right. The grid stays on: a key pressed then still waits for the next step. Before
    /// beat zero (a count-in or pre-roll), the arpeggiators run free, as with no transport.
    pub fn set_host_transport(&mut self, pos_beats: Option<f64>) {
        let bps = self.synth.params()[P.tempo] as f64 / 60.0 / self.synth.ctx.sr;
        self.synth.set_transport(pos_beats.filter(|b| b.is_finite() && *b >= 0.0).map(|b| (b - self.waiting as f64 * bps).max(0.0)));
    }

    fn apply_tempo(&mut self, bpm: f64) {
        // Written straight in: the knob's own range (whole bpm, 40–240) doesn't bind the host.
        self.synth.ctx.params[P.tempo] = bpm as f32;
        self.synth.ctx.norm[P.tempo] = to_norm(&PARAMS[P.tempo], bpm) as f32;
        self.fx_values[P.tempo] = bpm as f32;
    }

    fn edit_additive(&mut self, osc: usize) {
        // Any edit makes builds already under way out of date.
        self.additive_seq[osc] = self.additive_seq[osc].wrapping_add(1);
        if self.synth.params()[P.osc[osc].kind] == OSC_TYPE_ADDITIVE {
            self.additive_wait[osc] = Some((ADDITIVE_DEBOUNCE * self.sr) as usize);
        } else {
            self.additive_wait[osc] = None;
        }
    }

    /// The morph moved: an oscillator that's additive on either side rebuilds its table from the
    /// blend, at most once per debounce while it keeps moving (a build already waiting stays put).
    fn morph_moved(&mut self) {
        if !self.morph_on {
            return;
        }
        for o in 0..OSC_COUNT {
            let k = P.osc[o].kind;
            if self.values[k] == OSC_TYPE_ADDITIVE || self.morph_to[k] == OSC_TYPE_ADDITIVE {
                if self.additive_wait[o].is_none() {
                    self.additive_wait[o] = Some((ADDITIVE_DEBOUNCE * self.sr) as usize);
                }
            }
        }
    }

    /// The spectrum oscillator `osc` plays: its own, blended into the morph target as far as the
    /// synth is (the synth's settings are that blend).
    fn additive_spec(&self, osc: usize) -> AdditiveSpec {
        let ids = &self.additive_ids[osc];
        let v = self.synth.params();
        AdditiveSpec {
            a: std::array::from_fn(|h| v[ids.a[h]] as f64),
            b: std::array::from_fn(|h| v[ids.b[h]] as f64),
            tilt: v[ids.tilt] as f64,
            odd_even: v[ids.odd] as f64,
        }
    }

    /// Takes in what the background and main threads have sent.
    pub fn receive(&mut self) {
        let inbox = self.inbox.clone();
        let dirty = inbox.take();
        // Settings and the patch first: notes waiting in the queue play with them.
        if dirty & GUARD != 0 {
            self.apply(Msg::Guard(inbox.guard.load(Ordering::Acquire)));
        }
        if dirty & PATCH != 0 {
            match inbox.patch.try_lock() {
                Ok(mut p) => {
                    if let Some(values) = p.take() {
                        drop(p);
                        self.set_all(&values);
                        self.discard(Garbage::Patch(values));
                    }
                }
                // The main thread is putting a newer one there: take it next time.
                Err(_) => inbox.flag(PATCH),
            }
        }
        if dirty & MORPH != 0 {
            match inbox.morph.try_lock() {
                Ok(mut m) => {
                    if let Some(target) = m.take() {
                        drop(m);
                        self.apply(Msg::Morph(target));
                    }
                }
                Err(_) => inbox.flag(MORPH),
            }
        }
        if dirty & TUNING != 0 {
            match inbox.tuning.try_lock() {
                Ok(mut t) => {
                    if let Some(pitches) = t.take() {
                        drop(t);
                        self.apply(Msg::Tuning(pitches));
                    }
                }
                Err(_) => inbox.flag(TUNING),
            }
        }
        for c in 0..CONTROLS {
            if dirty & (1 << c) != 0 {
                let v = f64::from_bits(inbox.controls[c].load(Ordering::Acquire));
                self.play(match c {
                    BEND => Live::Bend(v),
                    WHEEL => Live::Wheel(v),
                    PRESSURE => Live::Pressure(v),
                    AUX => Live::Aux(v),
                    _ => Live::Xy(c - XY, v),
                });
            }
        }
        while let Ok(m) = self.rx.try_recv() {
            self.apply(m);
        }
        // After the queue: a panic stops what was sent before it, and after an overflow what the
        // interface holds may be missing its release (in what didn't fit).
        if dirty & PANIC != 0 {
            self.panic();
        } else if dirty & OVERFLOW != 0 {
            self.release_ui();
        }
        if dirty & (PANIC | OVERFLOW) != 0 {
            // Dealt with: the interface may send what it held back (unless another came up meanwhile).
            inbox.reopen();
        }
    }

    pub fn apply(&mut self, m: Msg) {
        match m {
            Msg::Table(i, data) => self.install(i, data),
            Msg::Additive { engine, osc, seq, step, data } => {
                // An edit since this build was asked for makes it out of date. The morph moving
                // doesn't: each build during a sweep is a step of it, installed unless a later
                // step already has been (so the table keeps following a sweep that never stops).
                // A build a previous engine asked for is never this one's.
                if engine == self.generation && seq == self.additive_seq[osc] && step.wrapping_sub(self.additive_installed[osc]) as i32 > 0 {
                    self.additive_installed[osc] = step;
                    self.install(additive_index(osc), data);
                } else {
                    self.discard(Garbage::Table(data));
                }
            }
            Msg::User { osc, gen, data } => {
                if osc < OSC_COUNT && gen == self.user_gen[osc].load(Ordering::Acquire) {
                    // A slot holds one sound: a table, or a recording for the Sample type.
                    let (table, sample) = match data {
                        Some(UserSound::Table(t)) => (t, None),
                        Some(UserSound::Sample(s)) => (self.sine.clone(), Some(s)),
                        None => (self.sine.clone(), None),
                    };
                    self.install(user_index(osc), table);
                    if let Some(old) = self.synth.set_sample(osc, sample) {
                        self.discard(Garbage::Table(old));
                    }
                } else if let Some(UserSound::Table(d) | UserSound::Sample(d)) = data {
                    self.discard(Garbage::Table(d));
                }
            }
            Msg::Reverb(req, sr, conv) => {
                // Built before the host changed the sample rate: it would ring at the wrong speed
                // (and it mustn't take the place of the one asked for at this rate).
                if sr != self.sr {
                    self.discard(Garbage::Reverb(conv));
                    return;
                }
                if self.reverb_pending == Some(req.key) {
                    self.reverb_pending = None;
                }
                if let Some(old) = self.fx.set_reverb(req, conv) {
                    self.discard(Garbage::Reverb(old));
                }
            }
            Msg::Tuning(pitches) => {
                self.synth.set_tuning(pitches.as_deref());
                if let Some(p) = pitches {
                    self.discard(Garbage::Tuning(p));
                }
            }
            Msg::Patch(values) => {
                self.set_all(&values);
                self.discard(Garbage::Patch(values));
            }
            Msg::Morph(target) => {
                self.morph_on = target.is_some();
                if let Some(t) = &target {
                    for i in 0..PARAM_COUNT {
                        self.morph_to[i] = if i < t.len() { sanitize(&PARAMS[i], t[i] as f64) as f32 } else { self.values[i] };
                    }
                }
                self.synth.set_morph(target.as_deref());
                if let Some(t) = target {
                    self.discard(Garbage::Patch(t));
                }
                // Its wavetables, its additive tables (built from the blend, or with no target
                // any more the sound's own), and the effects as far into it as the synth is.
                self.tables_dirty = true;
                for o in 0..OSC_COUNT {
                    self.additive_seq[o] = self.additive_seq[o].wrapping_add(1);
                    self.additive_wait[o] = Some(0);
                }
                self.blend_fx();
            }
            Msg::Guard(on) => {
                self.guard.set_enabled(on);
                if !on {
                    self.synth.set_voice_cap(0);
                }
            }
            Msg::Panic => self.panic(),
            Msg::Live(l) => {
                self.track_ui(l);
                self.play(l);
            }
        }
    }

    /// Keeps count of what the interface holds (its messages come only through the queue).
    fn track_ui(&mut self, l: Live) {
        match l {
            Live::On { note, ch, .. } | Live::Off { note, ch } if (0..128).contains(&note) && (0..32).contains(&ch) => {
                let bit = 1u32 << ch;
                if matches!(l, Live::On { .. }) {
                    self.ui_held[note as usize] |= bit;
                } else {
                    self.ui_held[note as usize] &= !bit;
                }
            }
            _ => {}
        }
    }

    pub(crate) fn ui_sustain(&self) -> bool {
        self.ui_sustain
    }

    /// Lets go of the interface's notes and pedal; what the host plays carries on.
    fn release_ui(&mut self) {
        if self.ui_sustain {
            self.ui_sustain = false;
            self.synth.set_sustain(self.host_sustain);
        }
        for note in 0..128 {
            let mut chans = std::mem::take(&mut self.ui_held[note]);
            while chans != 0 {
                let ch = chans.trailing_zeros();
                chans &= chans - 1;
                self.synth.note_off(note as i32, ch as i32);
            }
        }
    }

    fn install(&mut self, index: usize, data: Arc<[f32]>) {
        if index >= TABLE_SLOTS {
            return;
        }
        let old = self.synth.ctx.tables[index].clone();
        self.synth.set_table(index, data);
        self.discard(Garbage::Table(old));
    }

    fn discard(&mut self, g: Garbage) {
        // The list has room for a burst; past that, freeing here is the lesser evil.
        if self.garbage.len() < self.garbage.capacity() {
            self.garbage.push(g);
        }
    }

    /// Asks for whatever the current settings need that isn't there yet, and hands back garbage.
    /// `elapsed` frames have passed since the last call (for the additive debounce). `jobs` takes
    /// each job, or hands it back if it can't (a full queue): a job handed back is asked for again
    /// on the next call.
    pub fn request(&mut self, elapsed: usize, jobs: &mut dyn FnMut(Job) -> Option<Job>) {
        while let Some(g) = self.garbage.pop() {
            if let Some(Job::Drop(g)) = jobs(Job::Drop(g)) {
                self.garbage.push(g);
                break;
            }
        }
        if self.fx_dirty {
            self.fx_dirty = false;
            self.fx.update(&self.fx_values);
        }
        if let Some(req) = self.fx.wanted_reverb() {
            if self.reverb_pending != Some(req.key) && jobs(Job::Reverb(req, self.sr)).is_none() {
                self.reverb_pending = Some(req.key);
            }
        }
        if self.tables_dirty {
            self.tables_dirty = false;
            for (o, from) in (0..OSC_COUNT * 2).map(|i| (i % OSC_COUNT, i / OSC_COUNT)) {
                // The morph target's oscillators need theirs too (they take over halfway).
                if from == 1 && !self.morph_on {
                    break;
                }
                let v = if from == 0 { &self.values } else { &self.morph_to };
                // Basic and FM oscillators share one small table; only Table oscillators need
                // their wavetable. Additive and custom tables have slots of their own.
                let kind = v[P.osc[o].kind];
                let table = v[P.osc[o].table];
                if kind == OSC_TYPE_ADDITIVE || (kind == OSC_TYPE_TABLE && table as usize == CUSTOM_TABLE) {
                    continue;
                }
                let index = if kind == OSC_TYPE_TABLE { table as usize } else { CLASSIC_INDEX };
                if index < TABLE_SLOTS && !self.requested[index] {
                    if jobs(Job::Table(index)).is_none() {
                        self.requested[index] = true;
                    } else {
                        self.tables_dirty = true;
                    }
                }
            }
        }
        for o in 0..OSC_COUNT {
            if let Some(w) = self.additive_wait[o] {
                if w > elapsed {
                    self.additive_wait[o] = Some(w - elapsed);
                    continue;
                }
                self.additive_wait[o] = None;
                if self.synth.params()[P.osc[o].kind] == OSC_TYPE_ADDITIVE {
                    self.additive_asked[o] = self.additive_asked[o].wrapping_add(1);
                    let job = Job::Additive { engine: self.generation, osc: o, seq: self.additive_seq[o], step: self.additive_asked[o], spec: Box::new(self.additive_spec(o)) };
                    if jobs(job).is_some() {
                        self.additive_wait[o] = Some(0);
                    }
                }
            }
        }
    }

    /// What the effects rack sees for setting `index`: its value, blended as far into the morph
    /// target as the synth is (the tempo and the other settings a morph keeps stay as they are).
    fn fx_value(&self, index: usize) -> f32 {
        let a = self.values[index];
        if !self.morph_on || index == P.tempo || morph_keeps(PARAMS[index].id) {
            return a;
        }
        morph_value(&PARAMS[index], a as f64, self.morph_to[index] as f64, self.synth.morph()) as f32
    }

    /// Blends every effect setting again (the morph moved, or a new target or patch came).
    fn blend_fx(&mut self) {
        self.fx_morph_at = self.synth.morph();
        for i in 0..PARAM_COUNT {
            if self.roles[i].fx {
                self.fx_values[i] = self.fx_value(i);
            }
        }
        self.fx_dirty = true;
    }

    /// Builds everything the current settings need right here (before playback starts, so the
    /// first notes already have their tables and reverb).
    pub fn prepare(&mut self) {
        self.receive();
        let mut pending = Vec::new();
        for o in 0..OSC_COUNT {
            self.additive_wait[o] = self.additive_wait[o].map(|_| 0);
        }
        self.request(0, &mut |j| {
            pending.push(j);
            None
        });
        for j in pending {
            if let Some(m) = j.run() {
                self.apply(m);
            }
        }
        self.garbage.clear();
        self.fx.snap();
        // A new engine (the host reinitialized the plugin) reports itself at once: a reopened
        // editor mustn't be told what the previous engine played, the host maybe rendering nothing.
        self.synth.refresh_morph();
        self.publish_stats();
    }

    // ---- Playing ------------------------------------------------------------------------------

    pub fn note_on(&mut self, note: i32, velocity: f64, channel: i32) {
        self.synth.note_on(note, velocity, channel);
    }

    pub fn note_off(&mut self, note: i32, channel: i32) {
        self.synth.note_off(note, channel);
    }

    /// Stops a note at once (a host's choke), even one held by the pedal or ringing out.
    pub fn choke(&mut self, note: i32, channel: i32) {
        self.synth.choke(note, channel);
    }

    pub fn play(&mut self, l: Live) {
        let s = &mut self.synth;
        match l {
            Live::On { note, vel, ch } => s.note_on(note, vel, ch),
            Live::Off { note, ch } => s.note_off(note, ch),
            Live::Bend(v) => s.set_bend(v),
            Live::Wheel(v) => s.set_mod_wheel(v),
            Live::Pressure(v) => s.set_pressure(v),
            Live::Expr { k, ch, v, note } => s.expression(k, ch, v, note),
            Live::ExprReset => s.reset_expression(),
            Live::Aux(v) => s.set_aux(v),
            Live::Xy(i, v) => {
                if i < 4 {
                    s.set_xy(i, v);
                }
            }
            Live::Sustain(on) => {
                self.ui_sustain = on;
                s.set_sustain(on || self.host_sustain);
            }
        }
    }

    pub fn panic(&mut self) {
        self.ui_held = [0; 128];
        self.ui_sustain = false;
        self.synth.all_notes_off(true);
        self.synth.reset_expression();
        // The host's pedal stays as the host left it (a host reset lifts it through the MIDI path).
        self.synth.set_sustain(self.host_sustain);
    }

    // ---- Rendering ----------------------------------------------------------------------------

    /// Moves time on by `n` frames. The synth renders in whole control blocks (32 frames), as it
    /// does in the browser, so its sound doesn't depend on the host's buffer size: frames short of
    /// a whole block wait for the next call, and an event that arrives meanwhile takes effect at
    /// the start of that block (at most 31 frames early). Every full quantum then goes through the
    /// effects.
    pub fn render(&mut self, n: usize) {
        self.waiting += n;
        while self.waiting >= BLOCK {
            self.waiting -= BLOCK;
            let f = self.fill;
            self.synth.process(
                &mut self.in_l[f..f + BLOCK],
                &mut self.in_r[f..f + BLOCK],
                BLOCK,
                Some((&mut self.dry_l[f..f + BLOCK], &mut self.dry_r[f..f + BLOCK])),
            );
            // The effects (and additive tables) follow the morph wherever it is moved from (the
            // knob, the wheel, ...).
            if self.synth.morph() != self.fx_morph_at {
                self.blend_fx();
                self.morph_moved();
            }
            self.fill += BLOCK;
            if self.fill == QUANTUM {
                self.fill = 0;
                // Settings changed since the last quantum apply to this one, not the next callback's.
                if self.fx_dirty {
                    self.fx_dirty = false;
                    self.fx.update(&self.fx_values);
                }
                self.fx.process(&self.in_l, &self.in_r, &self.dry_l, &self.dry_r, &mut self.out_l, &mut self.out_r);
                let cap = self.ring_l.len();
                let mut w = (self.ring_read + self.ring_len) % cap;
                for i in 0..QUANTUM {
                    self.ring_l[w] = self.out_l[i];
                    self.ring_r[w] = self.out_r[i];
                    w += 1;
                    if w == cap {
                        w = 0;
                    }
                }
                self.ring_len += QUANTUM;
                self.quantum_done();
            }
        }
    }

    /// Hands the host `out_l.len()` frames, after rendering exactly that many with [`render`].
    pub fn read(&mut self, out_l: &mut [f32], out_r: &mut [f32]) {
        let n = out_l.len().min(out_r.len()).min(self.ring_len);
        let cap = self.ring_l.len();
        let mut r = self.ring_read;
        for i in 0..n {
            out_l[i] = self.ring_l[r];
            out_r[i] = self.ring_r[r];
            r += 1;
            if r == cap {
                r = 0;
            }
        }
        self.ring_read = r;
        self.ring_len -= n;
        out_l[n..].fill(0.0);
        out_r[n..].fill(0.0);
    }

    /// Time spent rendering `frames` frames, for the load guard.
    pub fn account(&mut self, busy_seconds: f64, frames: usize) {
        self.busy += busy_seconds;
        self.frames += frames;
    }

    fn quantum_done(&mut self) {
        self.quanta += 1;
        if self.quanta < STATS_EVERY {
            return;
        }
        self.quanta = 0;
        if self.frames > 0 {
            let cap = self.guard.update(self.busy, self.frames as f64 / self.sr, self.synth.active_voices());
            if cap != self.synth.voice_cap() {
                self.synth.set_voice_cap(cap);
            }
        }
        self.busy = 0.0;
        self.frames = 0;
        self.publish_stats();
    }

    /// Tells the interface about the engine: voices, load, modulation and where the morph plays.
    fn publish_stats(&mut self) {
        let s = &self.stats;
        s.voices.store(self.synth.active_voices() as u32, Ordering::Relaxed);
        s.load.store((self.guard.load as f32).to_bits(), Ordering::Relaxed);
        s.cap.store(self.synth.voice_cap() as u32, Ordering::Relaxed);
        let newest = self.synth.newest();
        for i in 0..4 {
            let env = newest.map_or(0.0, |v| v.src[src::ENV1 + i]);
            let lfo = newest.map_or(0.0, |v| v.src[src::LFO1 + i]);
            s.mods[i].store(env.to_bits(), Ordering::Relaxed);
            s.mods[4 + i].store(lfo.to_bits(), Ordering::Relaxed);
        }
        let mut slots = [0.0; MOD_SLOTS];
        slot_values(self.synth.params(), newest.map(|v| &v.src), &mut slots);
        for (a, v) in s.slots.iter().zip(slots) {
            a.store(v.to_bits(), Ordering::Relaxed);
        }
        s.morph.store((self.synth.morph() as f32).to_bits(), Ordering::Relaxed);
        s.seq.fetch_add(1, Ordering::Release);
    }

    /// Silences everything and empties the pipeline (the host restarted playback): the effects
    /// keep no echo or tail of what played before.
    pub fn reset(&mut self) {
        self.panic();
        self.fx.reset();
        self.fill = 0;
        self.waiting = 0;
        self.ring_read = 0;
        self.ring_len = QUANTUM;
        self.ring_l.fill(0.0);
        self.ring_r.fill(0.0);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::sync_channel;

    fn engine(max_block: usize) -> Engine {
        let (_tx, rx) = sync_channel(64);
        let mut e = Engine::with_rng(48000.0, max_block, &donkey_dsp::params::default_values(), rx, Arc::new(Default::default()), Rng::new(7));
        e.prepare();
        e
    }

    /// Renders `frames` in host blocks of `block`, with a note on at frame `at`.
    fn play(block: usize, frames: usize, at: usize) -> Vec<f32> {
        let mut e = engine(block);
        let mut out = Vec::new();
        let (mut l, mut r) = (vec![0.0; block], vec![0.0; block]);
        let mut t = 0;
        while t < frames {
            let n = block.min(frames - t);
            if at >= t && at < t + n {
                e.render(at - t);
                e.note_on(60, 0.8, 0);
                e.render(t + n - at);
            } else {
                e.render(n);
            }
            e.read(&mut l[..n], &mut r[..n]);
            out.extend_from_slice(&l[..n]);
            t += n;
        }
        out
    }

    #[test]
    fn a_recorded_sound_plays_on_a_sample_oscillator_until_a_table_takes_its_slot() {
        let mut e = engine(128);
        e.set_param(P.osc[0].kind, 4.0);
        let sound: Arc<[f32]> = (0..4000).map(|i| ((i as f64) * 0.07).sin() as f32).collect::<Vec<_>>().into();
        e.apply(Msg::User { osc: 0, gen: 0, data: Some(UserSound::Sample(sound)) });
        let mut peak = |e: &mut Engine| {
            let (mut l, mut r) = (vec![0.0; 128], vec![0.0; 128]);
            let mut m: f32 = 0.0;
            for _ in 0..40 {
                e.render(128);
                e.read(&mut l, &mut r);
                m = l.iter().fold(m, |m, x| m.max(x.abs()));
            }
            m
        };
        e.note_on(60, 0.8, 0);
        assert!(peak(&mut e) > 0.01, "the sound plays");
        e.apply(Msg::User { osc: 0, gen: 0, data: Some(UserSound::Table(e.sine.clone())) });
        e.note_off(60, 0);
        peak(&mut e);
        e.note_on(62, 0.8, 0);
        assert!(peak(&mut e) < 1e-6, "the slot holds a table now: no sound for the Sample type");
    }

    #[test]
    fn output_is_one_quantum_late_and_independent_of_block_size() {
        let a = play(128, 4800, 300);
        // The note lands on its control block (frame 288) and comes out one quantum later.
        assert!(a[..288 + QUANTUM].iter().all(|x| *x == 0.0), "nothing before the note (plus latency)");
        // A note one control block later comes out exactly one block later.
        let onset = |x: &[f32]| x.iter().position(|v| *v != 0.0).expect("the note sounds");
        assert_eq!(onset(&play(128, 4800, 330)), onset(&a) + BLOCK);
        // Same notes, any host block size: exactly the same sound.
        for block in [1, 31, 64, 441, 512, 1024] {
            assert!(play(block, 4800, 300) == a, "block {block} sounds different");
        }
    }

    #[test]
    fn an_overflowed_queue_leaves_no_note_hanging() {
        let (tx, rx) = sync_channel(2);
        let mut e = Engine::with_rng(48000.0, 512, &donkey_dsp::params::default_values(), rx, Arc::new(Default::default()), Rng::new(7));
        e.prepare();
        // The audio thread isn't running: two notes fit, the release of the first doesn't.
        tx.try_send(Msg::Live(Live::On { note: 60, vel: 0.8, ch: 0 })).unwrap();
        tx.try_send(Msg::Live(Live::Sustain(true))).unwrap();
        assert!(tx.try_send(Msg::Live(Live::Off { note: 60, ch: 0 })).is_err());
        e.inbox.overflowed();
        e.receive();
        assert!(e.synth.voices().iter().all(|v| !v.gate), "nothing left playing without its release");
        // The pedal let go with everything else: a new note ends when released.
        e.play(Live::On { note: 64, vel: 0.8, ch: 0 });
        e.play(Live::Off { note: 64, ch: 0 });
        assert!(e.synth.voices().iter().all(|v| !v.gate));
    }

    #[test]
    fn an_overflow_lets_go_of_the_interfaces_notes_not_the_hosts() {
        let (tx, rx) = sync_channel(1);
        let mut e = Engine::with_rng(48000.0, 512, &donkey_dsp::params::default_values(), rx, Arc::new(Default::default()), Rng::new(7));
        e.prepare();
        e.note_on(48, 0.8, 0); // the host's
        tx.try_send(Msg::Live(Live::On { note: 60, vel: 0.8, ch: 0 })).unwrap();
        assert!(tx.try_send(Msg::Live(Live::Off { note: 60, ch: 0 })).is_err());
        e.inbox.overflowed();
        e.receive();
        let gated: Vec<i32> = e.synth.voices().iter().filter(|v| v.gate).map(|v| v.note).collect();
        assert_eq!(gated, vec![48], "the host's note plays on, the interface's is let go");
    }

    #[test]
    fn an_overflow_leaves_the_hosts_pedal_down() {
        use crate::midi::Sink;
        let (tx, rx) = sync_channel(2);
        let mut e = Engine::with_rng(48000.0, 512, &donkey_dsp::params::default_values(), rx, Arc::new(Default::default()), Rng::new(7));
        e.prepare();
        // The host holds a note with its pedal.
        Sink::sustain(&mut e, true);
        e.note_on(48, 0.8, 0);
        e.note_off(48, 0);
        // The interface presses its pedal too, and its next messages don't fit.
        tx.try_send(Msg::Live(Live::Sustain(true))).unwrap();
        tx.try_send(Msg::Live(Live::On { note: 60, vel: 0.8, ch: 0 })).unwrap();
        assert!(tx.try_send(Msg::Live(Live::Off { note: 60, ch: 0 })).is_err());
        e.inbox.overflowed();
        e.receive();
        let held: Vec<i32> = e.synth.voices().iter().filter(|v| v.active && v.gate).map(|v| v.note).collect();
        assert!(held.contains(&48), "the host's pedal still holds its note: {held:?}");
        // Once the host lets go of its pedal, both notes end.
        Sink::sustain(&mut e, false);
        assert!(e.synth.voices().iter().all(|v| !v.gate));
    }

    #[test]
    fn a_panic_leaves_the_hosts_pedal_down() {
        use crate::midi::Sink;
        let mut e = engine(512);
        Sink::sustain(&mut e, true);
        e.note_on(48, 0.8, 0);
        e.apply(Msg::Panic);
        assert!(e.synth.voices().iter().all(|v| !v.gate), "the panic stops the host's note too");
        // The host's pedal is still down: with the on-screen pedal pressed too, its next note rings
        // on after release, and the editor closing (which lets go of the on-screen pedal) doesn't
        // end it.
        e.play(Live::Sustain(true));
        e.note_on(50, 0.8, 0);
        Sink::note_off(&mut e, 50, 0);
        e.release_ui();
        assert!(e.synth.voices().iter().any(|v| v.note == 50 && v.gate));
        Sink::sustain(&mut e, false);
        assert!(e.synth.voices().iter().all(|v| !v.gate));
    }

    #[test]
    fn a_patch_from_the_inbox_takes_effect() {
        let mut e = engine(512);
        let mut values = donkey_dsp::params::default_values();
        let cutoff = index_of("f1.cutoff").unwrap();
        values[cutoff] = 1234.0;
        e.inbox.patch(values.into_boxed_slice());
        e.receive();
        assert_eq!(e.values[cutoff], 1234.0);
        assert!(!e.inbox.has_patch(), "taken up");
    }

    #[test]
    fn a_morph_target_blends_the_synth_and_the_effects() {
        let mut e = engine(512);
        let (cutoff, mix, amount) = (index_of("f1.cutoff").unwrap(), index_of("fx.reverb.mix").unwrap(), index_of("morph.amount").unwrap());
        e.set_param(cutoff, 200.0);
        e.set_param(mix, 0.2);
        e.set_param(amount, 0.5);
        let mut to = donkey_dsp::params::default_values();
        to[cutoff] = 2000.0;
        to[mix] = 0.6;
        e.inbox.morph(Some(to.into_boxed_slice()));
        e.receive();
        e.render(BLOCK);
        assert_eq!(e.synth.morph(), 0.5);
        assert!((e.synth.params()[cutoff] as f64 - (200.0f64 * 2000.0).sqrt()).abs() < 0.5);
        assert!((e.fx_values[mix] - 0.4).abs() < 1e-6, "the effects follow: {}", e.fx_values[mix]);
        // The knob moves both; no target gives both their own settings back. The rack takes the
        // new blend before the quantum it moved in goes through it, not a callback later.
        e.set_param(amount, 1.0);
        e.render(QUANTUM);
        assert!((e.fx_values[mix] - 0.6).abs() < 1e-6);
        assert!(!e.fx_dirty, "applied to the rack in render");
        e.inbox.morph(None);
        e.receive();
        e.render(BLOCK);
        assert_eq!(e.synth.params()[cutoff], 200.0);
        assert!((e.fx_values[mix] - 0.2).abs() < 1e-6);
    }

    #[test]
    fn settings_for_a_replaced_project_are_forgotten() {
        let mut e = engine(512);
        let cutoff = index_of("f1.cutoff").unwrap();
        let before = e.values[cutoff];
        let mut values = donkey_dsp::params::default_values();
        values[cutoff] = 1234.0;
        e.inbox.patch(values.into_boxed_slice());
        e.inbox.guard(false);
        e.inbox.forget_settings();
        assert!(!e.inbox.has_patch());
        e.receive();
        assert_eq!(e.values[cutoff], before, "the old project's patch isn't taken up");
    }

    #[test]
    fn a_note_played_after_a_panic_plays_on() {
        let (tx, rx) = sync_channel(8);
        let mut e = Engine::with_rng(48000.0, 512, &donkey_dsp::params::default_values(), rx, Arc::new(Default::default()), Rng::new(7));
        e.prepare();
        tx.try_send(Msg::Live(Live::On { note: 60, vel: 0.8, ch: 0 })).unwrap();
        tx.try_send(Msg::Panic).unwrap();
        tx.try_send(Msg::Live(Live::On { note: 64, vel: 0.8, ch: 0 })).unwrap();
        e.receive();
        let gated: Vec<i32> = e.synth.voices().iter().filter(|v| v.gate).map(|v| v.note).collect();
        assert_eq!(gated, vec![64]);
    }

    #[test]
    fn a_fallback_that_comes_up_while_another_is_dealt_with_keeps_the_gate_closed() {
        let inbox = Inbox::default();
        inbox.panic();
        // The audio thread takes the first panic...
        let taken = inbox.take();
        assert!(taken & PANIC != 0 && inbox.gated());
        // ...a second fallback comes up before it has finished with it...
        inbox.overflowed();
        // ...and finishing with the first leaves the gate closed for the second.
        inbox.reopen();
        assert!(inbox.gated(), "notes wait until the second is dealt with");
        let taken = inbox.take();
        assert!(taken & OVERFLOW != 0 && taken & PANIC == 0);
        inbox.reopen();
        assert!(!inbox.gated());
    }

    #[test]
    fn the_gate_opens_once_a_panic_is_dealt_with() {
        let (tx, rx) = sync_channel(8);
        let mut e = Engine::with_rng(48000.0, 512, &donkey_dsp::params::default_values(), rx, Arc::new(Default::default()), Rng::new(7));
        e.prepare();
        let inbox = e.inbox.clone();
        tx.try_send(Msg::Live(Live::On { note: 60, vel: 0.8, ch: 0 })).unwrap();
        inbox.panic();
        assert!(inbox.gated());
        e.receive();
        assert!(!inbox.gated());
        assert!(e.synth.voices().iter().all(|v| !v.gate), "the note sent before the panic is stopped");
    }

    #[test]
    fn tables_and_reverb_are_ready_after_prepare() {
        let mut values = donkey_dsp::params::default_values();
        values[P.osc[0].kind] = OSC_TYPE_TABLE;
        values[P.osc[0].table] = 3.0;
        values[P.osc[1].kind] = OSC_TYPE_ADDITIVE;
        values[index_of("fx.reverb.on").unwrap()] = 1.0;
        let (_tx, rx) = sync_channel(64);
        let mut e = Engine::new(48000.0, 512, &values, rx, Arc::new(Default::default()));
        e.prepare();
        assert!(e.synth.has_table(3));
        assert!(e.synth.has_table(additive_index(1)));
        assert!(e.fx.wanted_reverb().is_none(), "the reverb has its impulse response");
    }

    #[test]
    fn the_host_transport_places_the_synth_on_its_grid() {
        let mut e = engine(512);
        e.set_param(P.tempo, 120.0);
        e.set_host_transport(Some(4.0));
        assert_eq!(e.synth.transport(), Some(4.0));
        e.render(BLOCK + 8); // 8 frames wait for the next block
        let bps = 120.0 / 60.0 / e.synth.ctx.sr;
        e.set_host_transport(Some(4.0 + (BLOCK + 8) as f64 * bps));
        let t = e.synth.transport().unwrap();
        assert!((t - (4.0 + BLOCK as f64 * bps)).abs() < 1e-9, "placed where the synth is: {t}");
        e.set_host_transport(None);
        assert_eq!(e.synth.transport(), None);
        // Starting (or looping) at beat zero with frames waiting: still on the grid, at zero.
        e.set_host_transport(Some(0.0));
        assert_eq!(e.synth.transport(), Some(0.0));
        // Before beat zero (a pre-roll): no grid, the arps run free.
        e.set_host_transport(Some(-0.5));
        assert_eq!(e.synth.transport(), None);
    }

    #[test]
    fn host_tempo_overrides_the_knob_and_gives_it_back() {
        let mut e = engine(256);
        e.set_param(P.tempo, 100.0);
        e.set_host_tempo(Some(87.5));
        assert_eq!(e.synth.params()[P.tempo], 87.5);
        e.set_param(P.tempo, 140.0);
        assert_eq!(e.synth.params()[P.tempo], 87.5, "the host still wins");
        e.set_host_tempo(None);
        assert_eq!(e.synth.params()[P.tempo], 140.0, "the knob's latest value comes back");
    }

    #[test]
    fn additive_edits_are_debounced_and_stale_builds_ignored() {
        let mut e = engine(256);
        e.set_param(P.osc[0].kind, OSC_TYPE_ADDITIVE as f64);
        let mut jobs = Vec::new();
        e.request(0, &mut |j| {
            jobs.push(j);
            None
        });
        assert!(!jobs.iter().any(|j| matches!(j, Job::Additive { .. })), "waits for the edits to settle");
        e.request(48000, &mut |j| {
            jobs.push(j);
            None
        });
        let job = jobs.into_iter().find(|j| matches!(j, Job::Additive { .. })).expect("then builds");
        // Another edit before the build lands: the build is out of date.
        e.set_param(e.additive_ids[0].a[3], 0.5);
        e.apply(job.run().unwrap());
        assert!(!e.synth.has_table(additive_index(0)));
    }

    #[test]
    fn the_interface_hears_where_the_hosts_mod_wheel_put_the_morph() {
        // Morph By the mod wheel, the knob at 0, the wheel moved by the DAW's MIDI (which the
        // interface never sees): the stats tell it how far in the synth plays, for Keep.
        let mut e = with(&[("morph.src", 1.0)]);
        e.inbox.morph(Some(donkey_dsp::params::default_values().into_boxed_slice()));
        e.receive();
        crate::midi::MidiParser::default().handle(0xB0, 1, 127, &mut e);
        for _ in 0..STATS_EVERY {
            e.render(QUANTUM);
        }
        assert_eq!(f32::from_bits(e.stats.morph.load(Ordering::Relaxed)), 1.0);
    }

    #[test]
    fn a_previous_engines_additive_build_is_never_installed() {
        // The host reinitializes the plugin while a build is on its way: the new engine starts
        // its counters again, so the old build's numbers could look current.
        let mut old = with(&[("osc1.type", OSC_TYPE_ADDITIVE)]);
        let mut jobs = Vec::new();
        old.request(48000, &mut |j| {
            jobs.push(j);
            None
        });
        let late = jobs.into_iter().find(|j| matches!(j, Job::Additive { osc: 0, .. })).expect("a build");
        let mut new = with(&[("osc1.type", OSC_TYPE_ADDITIVE)]);
        new.request(48000, &mut |_| None);
        let installed = new.additive_installed[0];
        new.apply(late.run().unwrap());
        assert_eq!(new.additive_installed[0], installed);
        assert!(!new.synth.has_table(additive_index(0)));
    }

    #[test]
    fn a_new_engine_reports_its_own_morph_before_it_renders() {
        // The previous engine played the target on the host's mod wheel; the new one, made when
        // the host reinitialized the plugin, sharing the interface's stats, starts with the wheel
        // at rest and the knob at a quarter.
        let stats: Arc<Stats> = Arc::new(Stats::default());
        stats.morph.store(1f32.to_bits(), Ordering::Relaxed);
        let mut e = with(&[("morph.src", 1.0), ("morph.amount", 0.25)]);
        e.stats = stats.clone();
        e.inbox.morph(Some(donkey_dsp::params::default_values().into_boxed_slice()));
        let seq = stats.seq.load(Ordering::Acquire);
        e.prepare();
        assert_eq!(f32::from_bits(stats.morph.load(Ordering::Relaxed)), 0.25);
        assert_ne!(stats.seq.load(Ordering::Acquire), seq, "sent on to the page");
    }

    #[test]
    fn additive_builds_land_while_the_morph_keeps_moving() {
        // Additive into a brighter additive target, the morph automated without pause: each
        // build is a step of the sweep and is installed, though the morph has moved on since.
        let mut e = with(&[("osc1.type", OSC_TYPE_ADDITIVE)]);
        let amount = index_of("morph.amount").unwrap();
        let mut to = donkey_dsp::params::default_values();
        to[P.osc[0].kind] = OSC_TYPE_ADDITIVE;
        to[e.additive_ids[0].a[3]] = 1.0;
        e.inbox.morph(Some(to.into_boxed_slice()));
        e.receive();
        let mut build = |e: &mut Engine, x: f64| {
            let mut jobs = Vec::new();
            e.request(48000, &mut |j| {
                jobs.push(j);
                None
            });
            let job = jobs.into_iter().find(|j| matches!(j, Job::Additive { osc: 0, .. })).expect("a build for the sweep");
            e.set_param(amount, x);
            e.render(QUANTUM);
            job.run().unwrap()
        };
        let first = build(&mut e, 0.3);
        let second = build(&mut e, 0.6);
        e.apply(second);
        assert!(e.synth.has_table(additive_index(0)), "installed though the morph moved on");
        // The older step, landing late, doesn't replace the newer one.
        let installed = e.additive_installed[0];
        e.apply(first);
        assert_eq!(e.additive_installed[0], installed);
        // An edit still makes a build under way out of date.
        let third = build(&mut e, 0.9);
        e.set_param(e.additive_ids[0].a[3], 0.5);
        e.apply(third);
        assert_eq!(e.additive_installed[0], installed);
    }

    fn with(ids: &[(&str, f32)]) -> Engine {
        let mut values = donkey_dsp::params::default_values();
        for (id, v) in ids {
            values[index_of(id).unwrap()] = *v;
        }
        let (_tx, rx) = sync_channel(64);
        Engine::with_rng(48000.0, 512, &values, rx, Arc::new(Default::default()), Rng::new(7))
    }

    #[test]
    fn jobs_the_queue_turns_away_are_asked_for_again() {
        let mut e = with(&[("osc1.type", OSC_TYPE_TABLE), ("osc1.table", 3.0), ("osc2.type", OSC_TYPE_ADDITIVE), ("fx.reverb.on", 1.0)]);
        let kinds = |jobs: &[Job]| -> (bool, bool, bool) {
            (
                jobs.iter().any(|j| matches!(j, Job::Table(3))),
                jobs.iter().any(|j| matches!(j, Job::Additive { osc: 1, .. })),
                jobs.iter().any(|j| matches!(j, Job::Reverb(..))),
            )
        };
        // A full queue hands every job back.
        let mut refused = Vec::new();
        e.request(0, &mut |j| {
            refused.push(());
            Some(j)
        });
        assert!(!refused.is_empty());
        let mut jobs = Vec::new();
        e.request(0, &mut |j| {
            jobs.push(j);
            None
        });
        assert_eq!(kinds(&jobs), (true, true, true), "everything is asked for again");
        // Once taken, nothing is asked for twice.
        let mut again = Vec::new();
        e.request(48000, &mut |j| {
            again.push(j);
            None
        });
        assert_eq!(kinds(&again), (false, false, false));
    }

    #[test]
    fn a_reverb_built_at_another_sample_rate_is_turned_away() {
        let mut e = with(&[("fx.reverb.on", 1.0)]);
        let mut jobs = Vec::new();
        e.request(0, &mut |j| {
            jobs.push(j);
            None
        });
        let Some(Job::Reverb(req, _)) = jobs.into_iter().find(|j| matches!(j, Job::Reverb(..))) else { panic!("no reverb job") };
        // The same request, built for the rate before the host switched to this one.
        e.apply(Job::Reverb(req, 44100.0).run().unwrap());
        assert!(e.fx.wanted_reverb().is_some(), "still waiting for one at 48 kHz");
        e.apply(Job::Reverb(req, 48000.0).run().unwrap());
        assert!(e.fx.wanted_reverb().is_none());
    }

    #[test]
    fn latency_covers_the_quantum_and_the_limiter() {
        assert_eq!(engine(256).latency(), QUANTUM + 288);
    }

    fn sounding(e: &Engine, note: i32) -> bool {
        e.synth.voices().iter().any(|v| v.active && v.note == note)
    }

    #[test]
    fn a_choke_stops_its_note_at_once_and_nothing_else() {
        let mut e = engine(256);
        // Held by the pedal.
        e.note_on(60, 0.8, 1);
        e.note_on(64, 0.8, 1);
        e.synth.set_sustain(true);
        e.note_off(60, 1);
        e.render(256);
        e.choke(60, 1);
        assert!(!sounding(&e, 60));
        assert!(sounding(&e, 64), "other notes play on");
        e.synth.set_sustain(false);
        // Ringing out after its release.
        e.note_on(67, 0.8, 1);
        e.render(256);
        e.note_off(67, 1);
        e.render(64);
        assert!(sounding(&e, 67), "still in its release");
        e.choke(67, 1);
        assert!(!sounding(&e, 67));
        assert!(sounding(&e, 64));
    }

    #[test]
    fn a_reset_leaves_no_echo_of_what_played_before() {
        let mut e = with(&[("fx.delay.on", 1.0), ("fx.reverb.on", 1.0)]);
        e.prepare();
        let (mut l, mut r) = (vec![0.0; 256], vec![0.0; 256]);
        e.note_on(60, 1.0, 1);
        for _ in 0..40 {
            e.render(256);
            e.read(&mut l, &mut r);
        }
        assert!(l.iter().any(|x| *x != 0.0));
        e.reset();
        for _ in 0..40 {
            e.render(256);
            e.read(&mut l, &mut r);
            assert!(l.iter().chain(&r).all(|x| *x == 0.0), "a tail from before the reset");
        }
    }
}
