//! One synth voice (src/dsp/voice.ts): four oscillators with unison and warp, noise, two filters,
//! four envelopes, four LFOs and the per-voice half of the modulation matrix.

use crate::envelope::{EnvParams, Envelope};
use crate::filter::Filter;
use crate::grains::{grain_gain, grain_seed, GrainBlock, Grains};
use crate::generated::{
    src, CLASSIC_INDEX, CUSTOM_TABLE, D, ENV_COUNT, FILTER_COUNT, FIRST_ADDITIVE, FIRST_USER, FM_MAX_INDEX, FM_RATIOS, LFO_COUNT,
    MACRO_COUNT, MAX_UNISON, MOD_SLOTS, NDEST, NSRC, OSC_COUNT, P, PARAMS, PART_COUNT, PITCH_MOD_RANGE, STEP_LANES,
};
use crate::js::round;
use crate::lfo::Lfo;
use crate::params::{from_norm, sync_beats};
use crate::rng::Rng;
use crate::wavetables::{level_for, FRAMES, FRAME_STRIDE, TABLE_SIZE};
use std::f64::consts::PI;
use std::sync::Arc;

const INV_TWO_PI: f64 = 1.0 / (2.0 * PI);
pub const BLOCK: usize = 32;
const AMP_STEPS: usize = 4;
const HALF_PI: f64 = PI / 2.0;

fn lfo_rate_octaves() -> f64 {
    (50.0f64 / 0.01).log2()
}
fn cutoff_octaves() -> f64 {
    (20000.0f64 / 20.0).log2()
}

const OSC_TYPE_BASIC: f64 = 0.0;
const OSC_TYPE_FM: f64 = 2.0;
const OSC_TYPE_ADDITIVE: f64 = 3.0;
const OSC_TYPE_SAMPLE: f64 = 4.0;
const SHAPE_SAW: f64 = 2.0;
const SHAPE_SQUARE: f64 = 3.0;
mod warp {
    pub const OFF: i32 = 0;
    pub const BEND: i32 = 1;
    pub const SQUEEZE: i32 = 2;
    pub const SYNC: i32 = 3;
    pub const QUANTIZE: i32 = 4;
    pub const FM: i32 = 5;
    pub const RING: i32 = 6;
}

/// Where a note came from: played directly, the shared arp, or one part's own arp.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    Direct,
    Arp,
    Part(usize),
}

/// Scratch buffers shared by every voice.
pub struct Scratch {
    pub f1l: [f32; BLOCK],
    pub f1r: [f32; BLOCK],
    pub f2l: [f32; BLOCK],
    pub f2r: [f32; BLOCK],
    pub dl: [f32; BLOCK],
    pub dr: [f32; BLOCK],
    pub osc: [[f32; BLOCK]; OSC_COUNT],
    pub osc_l: [f32; BLOCK],
    pub osc_r: [f32; BLOCK],
    pub un_l: [f32; MAX_UNISON],
    pub un_r: [f32; MAX_UNISON],
    pub un_inc: [f64; MAX_UNISON],
    pub grain: [f32; BLOCK],
}

impl Default for Scratch {
    fn default() -> Self {
        Self {
            f1l: [0.0; BLOCK],
            f1r: [0.0; BLOCK],
            f2l: [0.0; BLOCK],
            f2r: [0.0; BLOCK],
            dl: [0.0; BLOCK],
            dr: [0.0; BLOCK],
            osc: [[0.0; BLOCK]; OSC_COUNT],
            osc_l: [0.0; BLOCK],
            osc_r: [0.0; BLOCK],
            un_l: [0.0; MAX_UNISON],
            un_r: [0.0; MAX_UNISON],
            un_inc: [0.0; MAX_UNISON],
            grain: [0.0; BLOCK],
        }
    }
}

/// What voices read from the synth that owns them (the TypeScript VoiceHost and AllocHost).
/// What each mod-matrix slot adds to its destination for a voice whose sources are `src` (all 0
/// for no voice): the same sum the voice makes, so the interface can show where modulation has
/// moved a knob. Mirrors `slotValues` in src/dsp/voice.ts.
pub fn slot_values(p: &[f32], src: Option<&[f32; NSRC]>, out: &mut [f32; MOD_SLOTS]) {
    for (s, o) in out.iter_mut().enumerate() {
        let sl = &P.mods[s];
        *o = match src {
            Some(src) if p[sl.src] != 0.0 && p[sl.amt] != 0.0 => {
                let via = p[sl.via] as usize;
                src[p[sl.src] as usize] * p[sl.amt] * if via > 0 { src[via] } else { 1.0 }
            }
            _ => 0.0,
        };
    }
}

pub struct Ctx {
    pub sr: f64,
    pub params: Vec<f32>,
    /// Knob positions (0..1) of every parameter.
    pub norm: Vec<f32>,
    pub tables: Vec<Arc<[f32]>>,
    /// Each oscillator's recorded sound for the Sample type.
    pub samples: [Option<Arc<[f32]>>; OSC_COUNT],
    pub mod_wheel: f64,
    pub bend: f64,
    pub pressure: f64,
    pub aux: f64,
    pub xy: [f32; 4],
    pub free_lfo: [f32; LFO_COUNT],
    pub slots: [usize; MOD_SLOTS],
    pub slot_count: usize,
    pub scratch: Scratch,
    pub tuning: [f32; 128],
    /// A voice limit from overload protection (0 for none).
    pub voice_cap: usize,
    /// Per-channel expression (bend, pressure, slide) for channels 0..=16.
    pub chan_expr: [[f64; 3]; 17],
    /// Per-note expression (bend, pressure, slide) on held keys (channel * 128 + note), NaN where
    /// the key has none of its own: a voice that starts on the key later (an arp step) takes it.
    pub key_expr: Vec<[f64; 3]>,
    pub noise_modulated: bool,
    pub rng: Rng,
    /// The shared arp's step playing now (-1 before the first), whose lane values its notes carry.
    pub lane_step: i32,
    /// Lane values (Step A, Step B) for the voice about to start: the shared arp's step's, else 0.
    pub next_lane: [f32; STEP_LANES],
}

impl Ctx {
    #[inline]
    pub fn p(&self, i: usize) -> f64 {
        self.params[i] as f64
    }
}

/// The pitch a key plays under the tuning.
pub fn key_pitch(tuning: &[f32; 128], note: i32) -> f64 {
    tuning[note.clamp(0, 127) as usize] as f64
}

pub struct Voice {
    pub note: i32,
    pub pitch: f64,
    pub target: f64,
    pub velocity: f64,
    pub gate: bool,
    pub active: bool,
    pub started: u64,
    random: f64,
    alternate: f64,
    drift: f64,
    amp_prev: f64,
    send_prev: f64,
    noise_lp: f64,
    noise_tone: f64,
    last_osc4: [f32; BLOCK],
    amp_env: [f32; AMP_STEPS],
    pub envs: [Envelope; ENV_COUNT],
    pub lfos: [Lfo; LFO_COUNT],
    pub filters: [Filter; FILTER_COUNT],
    pub phases: [[f64; MAX_UNISON]; OSC_COUNT],
    mod_phases: [[f64; MAX_UNISON]; OSC_COUNT],
    mod_last: [[f64; MAX_UNISON]; OSC_COUNT],
    grains: [Grains; OSC_COUNT],
    pub src: [f32; NSRC],
    pub modv: [f32; NDEST],
    pub part_mask: u32,
    pub channel: i32,
    pub expr_bend: f64,
    pub expr_pressure: f64,
    pub expr_slide: f64,
    /// The step sequencer's lane values this note carries (Step A, Step B): set when it starts.
    pub lane: [f32; STEP_LANES],
    /// -1 the poly pool, 0..3 a part's own mono lane, 4 the patch's mono voice.
    pub group: i32,
    tone_l: [f32; OSC_COUNT],
    tone_r: [f32; OSC_COUNT],
    pub source: Source,
    /// The key it plays for: the note itself, or the key an arp note comes from (a step can
    /// transpose it). What a host's choke names.
    pub key: i32,
}

#[inline]
fn clamp01(x: f64) -> f64 {
    if x < 0.0 {
        0.0
    } else if x > 1.0 {
        1.0
    } else {
        x
    }
}
#[inline]
fn clamp11(x: f64) -> f64 {
    if x < -1.0 {
        -1.0
    } else if x > 1.0 {
        1.0
    } else {
        x
    }
}
/// `buf[i] += x`, rounded as a Float32Array stores it.
#[inline]
fn acc(buf: &mut f32, x: f64) {
    *buf = (*buf as f64 + x) as f32;
}

impl Voice {
    pub fn new(rng: &mut Rng) -> Self {
        let lfos = std::array::from_fn(|_| Lfo::new(rng));
        let mut filters: [Filter; FILTER_COUNT] = Default::default();
        for f in filters.iter_mut() {
            f.prepare();
        }
        Self {
            note: -1,
            pitch: 60.0,
            target: 60.0,
            velocity: 0.0,
            gate: false,
            active: false,
            started: 0,
            random: 0.0,
            alternate: 1.0,
            drift: 0.0,
            amp_prev: 0.0,
            send_prev: -1.0,
            noise_lp: 0.0,
            noise_tone: 0.0,
            last_osc4: [0.0; BLOCK],
            amp_env: [0.0; AMP_STEPS],
            envs: Default::default(),
            lfos,
            filters,
            phases: [[0.0; MAX_UNISON]; OSC_COUNT],
            mod_phases: [[0.0; MAX_UNISON]; OSC_COUNT],
            mod_last: [[0.0; MAX_UNISON]; OSC_COUNT],
            grains: Default::default(),
            src: [0.0; NSRC],
            modv: [0.0; NDEST],
            part_mask: 1,
            channel: 0,
            expr_bend: 0.0,
            expr_pressure: 0.0,
            expr_slide: 0.0,
            lane: [0.0; STEP_LANES],
            group: -1,
            tone_l: [0.0; OSC_COUNT],
            tone_r: [0.0; OSC_COUNT],
            source: Source::Direct,
            key: 0,
        }
    }

    /// Starts a note. With retrigger false (legato) the envelopes carry on and only the pitch moves.
    #[allow(clippy::too_many_arguments)]
    pub fn start(&mut self, ctx: &mut Ctx, note: i32, velocity: f64, from: f64, retrigger: bool, order: u64, alternate: f64, part_mask: u32) {
        self.part_mask = part_mask;
        let was_active = self.active;
        if !was_active {
            self.tone_l = [0.0; OSC_COUNT];
            self.tone_r = [0.0; OSC_COUNT];
            self.noise_tone = 0.0;
        }
        self.note = note;
        self.target = key_pitch(&ctx.tuning, note);
        self.pitch = if ctx.p(P.glide) > 0.0 { from } else { self.target };
        self.velocity = velocity;
        self.gate = true;
        self.active = true;
        self.started = order;
        if !retrigger && was_active {
            return;
        }
        let rng = &mut ctx.rng;
        self.random = rng.next() * 2.0 - 1.0;
        self.alternate = alternate;
        self.drift = (rng.next() * 2.0 - 1.0) * (ctx.params[P.drift] as f64) * 0.12;
        for e in self.envs.iter_mut() {
            e.trigger();
        }
        for l in 0..LFO_COUNT {
            self.lfos[l].reset(ctx.params[P.lfo[l].phase] as f64, rng);
        }
        if !was_active {
            self.amp_prev = 0.0;
            self.send_prev = -1.0;
            for f in self.filters.iter_mut() {
                f.reset();
            }
        }
        for o in 0..OSC_COUNT {
            let mode = ctx.params[P.osc[o].retrig] as f64;
            for u in 0..MAX_UNISON {
                if mode == 1.0 {
                    self.phases[o][u] = if u == 0 { 0.0 } else { (u as f64 * 0.618034) % 1.0 };
                } else if mode == 2.0 {
                    self.phases[o][u] = rng.next();
                }
                if mode != 0.0 {
                    self.mod_phases[o][u] = 0.0;
                    self.mod_last[o][u] = 0.0;
                }
            }
            self.grains[o].reset(grain_seed(order, note, o));
        }
    }

    /// Glides to a new note without retriggering (mono legato).
    pub fn retarget(&mut self, tuning: &[f32; 128], note: i32, velocity: f64, part_mask: u32, channel: i32) {
        self.part_mask = part_mask;
        self.channel = channel;
        self.note = note;
        self.target = key_pitch(tuning, note);
        self.velocity = velocity;
    }

    pub fn release(&mut self) {
        self.gate = false;
        for e in self.envs.iter_mut() {
            e.release();
        }
    }

    pub fn kill(&mut self) {
        self.gate = false;
        self.active = false;
        self.note = -1;
        for e in self.envs.iter_mut() {
            e.reset();
        }
        self.amp_prev = 0.0;
        self.modv = [0.0; NDEST];
    }

    /// The share of this voice that goes through the effects: its parts' FX Send.
    pub fn fx_send(&self, p: &[f32]) -> f64 {
        let mut sum = 0.0;
        let mut weight = 0.0;
        for q in 0..PART_COUNT {
            if self.part_mask & (1 << q) == 0 {
                continue;
            }
            let w = p[P.part[q].level] as f64 + 1e-3;
            sum += p[P.part[q].fx] as f64 * w;
            weight += w;
        }
        if weight > 0.0 {
            sum / weight
        } else {
            1.0
        }
    }

    /// Renders n (≤ BLOCK) samples and adds them to out at offset; with dry buffers, the share
    /// outside the voice's FX Send goes there instead.
    #[allow(clippy::too_many_arguments)]
    pub fn render(
        &mut self,
        ctx: &mut Ctx,
        out_l: &mut [f32],
        out_r: &mut [f32],
        offset: usize,
        n: usize,
        mut dry: Option<(&mut [f32], &mut [f32])>,
    ) {
        let Ctx { sr, params, norm, tables, samples, mod_wheel, bend, pressure, aux, xy, free_lfo, slots, slot_count, scratch: sc, rng, .. } = ctx;
        let sr = *sr;
        let p = |i: usize| params[i] as f64;
        let nm = |i: usize| norm[i] as f64;
        let dt = n as f64 / sr;
        let tempo = p(P.tempo);

        let mut ep = EnvParams::default();
        for e in 0..ENV_COUNT {
            let pe = &P.env[e];
            ep.delay = p(pe.delay);
            ep.attack = p(pe.attack);
            ep.hold = p(pe.hold);
            ep.decay = p(pe.decay);
            ep.sustain = p(pe.sustain);
            ep.release = p(pe.release);
            ep.curve = p(pe.curve);
            let m = self.modv[D.env_speed[e]] as f64;
            let speed = if m == 0.0 { 1.0 } else { 2f64.powf(m * 4.0) };
            let vs = p(pe.vel);
            let scale = 1.0 - vs + vs * self.velocity;
            let v;
            if e == 0 {
                for k in 0..AMP_STEPS {
                    self.amp_env[k] = (self.envs[0].advance(dt / AMP_STEPS as f64, &ep, speed) * scale) as f32;
                }
                v = self.envs[0].value;
            } else {
                v = self.envs[e].advance(dt, &ep, speed);
            }
            self.src[src::ENV1 + e] = (v * scale) as f32;
        }
        for l in 0..LFO_COUNT {
            let lp = &P.lfo[l];
            let mut v;
            if p(lp.mode) == 1.0 {
                v = free_lfo[l] as f64;
                self.lfos[l].advance(dt, 0.0, false, rng);
            } else {
                let beats = sync_beats(p(lp.sync));
                let mut rate = if beats > 0.0 { tempo / 60.0 / beats } else { p(lp.rate) };
                let m = self.modv[D.lfo_rate[l]] as f64;
                if m != 0.0 {
                    rate *= 2f64.powf(m * lfo_rate_octaves());
                }
                let once = p(lp.mode) == 2.0;
                v = self.lfos[l].value(p(lp.shape), params, lp, once);
                self.lfos[l].advance(dt, rate, once, rng);
            }
            if p(lp.polarity) == 1.0 {
                v = (v + 1.0) * 0.5;
            }
            self.src[src::LFO1 + l] = (v * self.lfos[l].fade_gain(p(lp.delay), p(lp.fade))) as f32;
        }
        let s = &mut self.src;
        s[src::VELOCITY] = self.velocity as f32;
        s[src::KEY] = ((self.pitch - 60.0) / 60.0).clamp(-1.0, 1.0) as f32;
        s[src::MOD_WHEEL] = *mod_wheel as f32;
        s[src::BEND] = *bend as f32;
        s[src::PRESSURE] = pressure.max(self.expr_pressure) as f32;
        s[src::SLIDE] = self.expr_slide as f32;
        s[src::AUX] = *aux as f32;
        s[src::STEP_A] = self.lane[0];
        s[src::STEP_B] = self.lane[1];
        s[src::X1] = xy[0];
        s[src::Y1] = xy[1];
        s[src::X2] = xy[2];
        s[src::Y2] = xy[3];
        s[src::RANDOM] = self.random as f32;
        s[src::ALTERNATE] = self.alternate as f32;
        s[src::GATE] = if self.gate { 1.0 } else { 0.0 };
        s[src::CONSTANT] = 1.0;
        for m in 0..MACRO_COUNT {
            s[src::MACRO1 + m] = params[P.macros[m]];
        }

        self.modv = [0.0; NDEST];
        for &slot in slots.iter().take(*slot_count) {
            let sl = &P.mods[slot];
            let via = params[sl.via] as usize;
            let x = self.src[params[sl.src] as usize] as f64 * p(sl.amt) * (if via > 0 { self.src[via] as f64 } else { 1.0 });
            acc(&mut self.modv[params[sl.dst] as usize], x);
        }
        let md = |i: usize, v: &[f32; NDEST]| v[i] as f64;
        let modv = self.modv;

        // Glide
        let glide = p(P.glide);
        if glide > 0.0 && self.pitch != self.target {
            let k = 1.0 - (-dt / (glide * 0.35)).exp();
            self.pitch += (self.target - self.pitch) * k;
            if (self.target - self.pitch).abs() < 0.001 {
                self.pitch = self.target;
            }
        } else {
            self.pitch = self.target;
        }

        for b in [&mut sc.f1l, &mut sc.f1r, &mut sc.f2l, &mut sc.f2r, &mut sc.dl, &mut sc.dr] {
            b[..n].fill(0.0);
        }

        let base_pitch = self.pitch + p(P.transpose) + p(P.tune) / 100.0 + self.drift + *bend * p(P.bend) + self.expr_bend + md(D.pitch, &modv) * PITCH_MOD_RANGE;

        for o in 0..OSC_COUNT {
            let op = &P.osc[o];
            let part = params[op.part] as usize;
            if p(op.on) < 0.5 || self.part_mask & (1 << part) == 0 || p(P.part[part].mute) > 0.5 {
                sc.osc[o] = [0.0; BLOCK];
                continue;
            }
            let pp = &P.part[part];
            let part_env = params[pp.env] as usize;
            let part_gain = p(pp.level) * (if part_env > 0 { self.src[src::ENV1 + part_env] as f64 } else { 1.0 });
            let dm = &D.osc[o];
            let semis = base_pitch + p(op.octave) * 12.0 + p(op.semi) + p(op.fine) / 100.0 + md(dm.pitch, &modv) * PITCH_MOD_RANGE;
            let freq = 440.0 * 2f64.powf((semis - 69.0) / 12.0);
            let inc = freq / sr;
            let typ = p(op.kind);
            let basic = typ == OSC_TYPE_BASIC;
            let fm = typ == OSC_TYPE_FM;
            let additive = typ == OSC_TYPE_ADDITIVE;
            let sample = typ == OSC_TYPE_SAMPLE;
            let shape = p(op.shape);
            let pulse = basic && shape == SHAPE_SQUARE;
            let slot = if basic || fm {
                CLASSIC_INDEX
            } else if additive {
                FIRST_ADDITIVE + o
            } else {
                let t = params[op.table] as usize;
                if t == CUSTOM_TABLE {
                    FIRST_USER + o
                } else {
                    t
                }
            };
            let table: &[f32] = &tables[slot];
            let pos = clamp01(nm(op.pos) + md(dm.pos, &modv));
            let fpos = if basic || fm { 0.0 } else { pos * (FRAMES - 1) as f64 };
            let fi = if fm {
                0
            } else if basic {
                shape.min(SHAPE_SAW) as usize
            } else {
                (fpos.floor() as usize).min(FRAMES - 2)
            };
            let ffrac = if basic || fm { 0.0 } else { fpos - fi as f64 };
            let pwn = clamp01(nm(op.pw) + md(dm.pw, &modv));
            let duty = 0.05 + 0.9 * pwn;
            let pulse_gain = 1.0 / (2.0 * duty.max(1.0 - duty));
            let warp = clamp01(p(op.warp) + md(dm.warp, &modv));
            let warp_mode = params[op.warp_mode] as i32;
            let gain = clamp01(nm(op.level) + md(dm.level, &modv)) * part_gain;
            let pan = clamp11(p(op.pan) + md(dm.pan, &modv) * 2.0 + p(pp.pan));
            // A Sample oscillator has no unison: its grains already make a cloud.
            let uni = if sample { 1 } else { params[op.unison] as usize };
            let detune = clamp01(nm(op.detune) + md(dm.detune, &modv));
            let spread = p(op.spread);
            let ug = gain / (uni as f64).sqrt();
            let mut max_inc: f64 = 0.0;
            for u in 0..uni {
                let x = if uni > 1 { (u as f64 / (uni - 1) as f64) * 2.0 - 1.0 } else { 0.0 };
                let ui = (inc * 2f64.powf((x * detune * 50.0) / 1200.0)).min(0.49);
                sc.un_inc[u] = ui;
                if ui > max_inc {
                    max_inc = ui;
                }
                let up = clamp11(pan + x * spread);
                sc.un_l[u] = (((up + 1.0) * HALF_PI * 0.5).cos() * ug) as f32;
                sc.un_r[u] = (((up + 1.0) * HALF_PI * 0.5).sin() * ug) as f32;
            }

            let level = level_for(max_inc);
            let b0 = (level * FRAMES + fi) * FRAME_STRIDE;
            let b1 = if basic || fm { b0 } else { b0 + FRAME_STRIDE };
            let route = params[op.route] as i32;
            let sync_ratio = 1.0 + warp * 7.0;
            let bend_k = 1.0 + warp * 15.0;
            let squeeze = 1.0 / (1.0 - warp * 0.95);
            let q_steps = 2f64.powf(round(10.0 - warp * 9.0));
            let fm_depth = warp * 2.0;
            let ring = if warp_mode == warp::RING && !fm { warp } else { 0.0 };
            let plain = warp_mode == warp::OFF || warp_mode == warp::RING;
            let inv = 1.0 / uni as f64;
            let fm_ratio = FM_RATIOS.get(params[op.fm_ratio] as usize).copied().unwrap_or(1.0);
            let fmn = clamp01(nm(op.fm_index) + md(dm.fm_index, &modv));
            let fm_wanted = fmn * fmn * FM_MAX_INDEX;
            let fm_feedback_wanted = p(op.fm_feedback) * PI;

            // Osc 1 takes FM / ring from osc 4's previous block.
            let (before, rest) = sc.osc.split_at_mut(o);
            let mono = &mut rest[0];
            let prev: &[f32; BLOCK] = if o > 0 { &before[o - 1] } else { &self.last_osc4 };
            let o_l = &mut sc.osc_l;
            let o_r = &mut sc.osc_r;
            o_l[..n].fill(0.0);
            o_r[..n].fill(0.0);
            mono[..n].fill(0.0);
            let tab = |i: usize| table[i] as f64;
            if let Some(sdata) = samples[o].as_deref().filter(|_| sample) {
                let gb = GrainBlock { position: pos, size: p(op.grain), density: p(op.density), spray: p(op.spray), scan: p(op.scan), freq };
                let buf = &mut sc.grain;
                buf[..n].fill(0.0);
                self.grains[o].render(buf, n, sdata, sr, &gb);
                let gg = grain_gain(gb.density);
                let gl = sc.un_l[0] as f64;
                let gr = sc.un_r[0] as f64;
                for i in 0..n {
                    // Warp (Ring included) is hidden for a Sample oscillator, so it never applies here.
                    let v = buf[i] as f64 * gg;
                    acc(&mut mono[i], v);
                    acc(&mut o_l[i], v * gl);
                    acc(&mut o_r[i], v * gr);
                }
            }
            for u in 0..(if sample { 0 } else { uni }) {
                let mut phase = self.phases[o][u];
                let uinc = sc.un_inc[u];
                let gl = sc.un_l[u] as f64;
                let gr = sc.un_r[u] as f64;
                let fm_idx = if fm { fm_wanted.min(((0.45 / uinc - 1.0) / fm_ratio - 1.0).max(0.0)) * INV_TWO_PI } else { 0.0 };
                let fm_inc = uinc * fm_ratio;
                let fm_feedback = fm_feedback_wanted * ((0.45 / uinc - 2.0) / 16.0).clamp(0.0, 1.0);
                let mut mphase = self.mod_phases[o][u];
                let mut mprev = self.mod_last[o][u];
                for i in 0..n {
                    let mut q = phase;
                    if !plain {
                        match warp_mode {
                            warp::BEND => q = phase / (phase + bend_k * (1.0 - phase)),
                            warp::SQUEEZE => {
                                q = phase * squeeze;
                                if q > 0.99999 {
                                    q = 0.99999;
                                }
                            }
                            warp::SYNC => {
                                q = phase * sync_ratio;
                                q -= q.floor();
                                if q >= 1.0 {
                                    q = 0.0;
                                }
                            }
                            warp::QUANTIZE => q = (phase * q_steps).floor() / q_steps,
                            warp::FM => {
                                q = phase + fm_depth * prev[i] as f64;
                                q -= q.floor();
                                if q >= 1.0 {
                                    q = 0.0;
                                }
                            }
                            _ => {}
                        }
                    }
                    if fm {
                        let mut mp = mphase + fm_feedback * mprev * INV_TWO_PI;
                        mp -= mp.floor();
                        let mx = mp * TABLE_SIZE as f64;
                        let mj = (mx as usize).min(TABLE_SIZE - 1);
                        let m0 = tab(b0 + mj);
                        mprev = m0 + (tab(b0 + mj + 1) - m0) * (mx - mj as f64);
                        q = phase + fm_idx * mprev;
                        q -= q.floor();
                        if q >= 1.0 {
                            q = 0.0;
                        }
                        mphase += fm_inc;
                        if mphase >= 1.0 {
                            mphase -= mphase.floor();
                        }
                    }
                    let xi = q * TABLE_SIZE as f64;
                    let j = (xi as usize).min(TABLE_SIZE - 1);
                    let t = xi - j as f64;
                    let a0 = tab(b0 + j);
                    let a1 = tab(b1 + j);
                    let s0 = a0 + (tab(b0 + j + 1) - a0) * t;
                    let mut v = s0 + (a1 + (tab(b1 + j + 1) - a1) * t - s0) * ffrac;
                    if pulse {
                        let mut q2 = q + duty;
                        if q2 >= 1.0 {
                            q2 -= 1.0;
                        }
                        let x2 = q2 * TABLE_SIZE as f64;
                        let j2 = (x2 as usize).min(TABLE_SIZE - 1);
                        let c0 = tab(b0 + j2);
                        v = (s0 - (c0 + (tab(b0 + j2 + 1) - c0) * (x2 - j2 as f64))) * pulse_gain;
                    }
                    if ring != 0.0 {
                        v += (v * prev[i] as f64 - v) * ring;
                    }
                    acc(&mut mono[i], v * inv);
                    acc(&mut o_l[i], v * gl);
                    acc(&mut o_r[i], v * gr);
                    phase += uinc;
                    if phase >= 1.0 {
                        phase -= 1.0;
                    }
                }
                self.phases[o][u] = phase;
                self.mod_phases[o][u] = mphase;
                self.mod_last[o][u] = mprev;
            }
            // Part Tone: below centre darkens the part (low-pass), above thins it (high-pass).
            let tone = p(pp.tone);
            if tone != 0.0 {
                let hp = tone > 0.0;
                let fc = if hp { 20.0 * 10f64.powf(tone * 2.3) } else { 20000.0 * 10f64.powf(tone * 2.2) };
                let k = 1.0 - ((-2.0 * PI * fc) / sr).exp();
                let mut zl = self.tone_l[o] as f64;
                let mut zr = self.tone_r[o] as f64;
                for i in 0..n {
                    zl += (o_l[i] as f64 - zl) * k;
                    zr += (o_r[i] as f64 - zr) * k;
                    o_l[i] = (if hp { o_l[i] as f64 - zl } else { zl }) as f32;
                    o_r[i] = (if hp { o_r[i] as f64 - zr } else { zr }) as f32;
                }
                self.tone_l[o] = zl as f32;
                self.tone_r[o] = zr as f32;
            } else {
                self.tone_l[o] = 0.0;
                self.tone_r[o] = 0.0;
            }
            let (al, ar) = match route {
                1 => (&mut sc.f2l, &mut sc.f2r),
                3 => (&mut sc.dl, &mut sc.dr),
                _ => (&mut sc.f1l, &mut sc.f1r),
            };
            for i in 0..n {
                acc(&mut al[i], o_l[i] as f64);
                acc(&mut ar[i], o_r[i] as f64);
            }
            if route == 2 {
                for i in 0..n {
                    acc(&mut sc.f2l[i], o_l[i] as f64);
                    acc(&mut sc.f2r[i], o_r[i] as f64);
                }
            }
        }

        let o4 = &sc.osc[OSC_COUNT - 1];
        for i in 0..BLOCK {
            self.last_osc4[i] = if i < n { o4[i] } else { 0.0 };
        }

        // Noise (mono, placed by its part's pan)
        let mut noise = clamp01(nm(P.noise_level) + md(D.noise, &modv));
        let noise_part = params[P.noise_part] as usize;
        if self.part_mask & (1 << noise_part) != 0 && p(P.part[noise_part].mute) < 0.5 {
            let np = &P.part[noise_part];
            let env = params[np.env] as usize;
            noise *= p(np.level) * (if env > 0 { self.src[src::ENV1 + env] as f64 } else { 1.0 });
        } else {
            noise = 0.0;
        }
        if noise > 0.0 {
            let route = params[P.noise_route] as i32;
            let n_pan = clamp11(p(P.part[noise_part].pan));
            let gl = (1.0 - n_pan).min(1.0);
            let gr = (1.0 + n_pan).min(1.0);
            let color = p(P.noise_color);
            let a = 1.0 - color * 0.97;
            let g = noise * 0.5 * (1.0 + color * 2.0);
            let mut lp = self.noise_lp;
            let n_tone = p(P.part[noise_part].tone);
            let n_hp = n_tone > 0.0;
            let n_fc = if n_hp { 20.0 * 10f64.powf(n_tone * 2.3) } else { 20000.0 * 10f64.powf(n_tone * 2.2) };
            let nk = if n_tone != 0.0 { 1.0 - ((-2.0 * PI * n_fc) / sr).exp() } else { 0.0 };
            let mut tz = if n_tone != 0.0 { self.noise_tone } else { 0.0 };
            for i in 0..n {
                lp += (rng.next() * 2.0 - 1.0 - lp) * a;
                let mut v = lp * g;
                if n_tone != 0.0 {
                    tz += (v - tz) * nk;
                    v = if n_hp { v - tz } else { tz };
                }
                let (nl, nr) = match route {
                    1 => (&mut sc.f2l, &mut sc.f2r),
                    3 => (&mut sc.dl, &mut sc.dr),
                    _ => (&mut sc.f1l, &mut sc.f1r),
                };
                acc(&mut nl[i], v * gl);
                acc(&mut nr[i], v * gr);
                if route == 2 {
                    acc(&mut sc.f2l[i], v * gl);
                    acc(&mut sc.f2r[i], v * gr);
                }
            }
            self.noise_lp = lp;
            self.noise_tone = tz;
        }

        // Filters
        let env2 = self.src[src::ENV1 + 1] as f64;
        let key_oct = (self.pitch - 60.0) / 12.0;
        for f in 0..FILTER_COUNT {
            let fp = &P.filter[f];
            let typ = params[fp.kind] as i32;
            if typ == 0 {
                self.filters[f].kind = 0;
                continue;
            }
            let dm = &D.filter[f];
            let cn = nm(fp.cutoff) + md(dm.cutoff, &modv) + env2 * p(fp.env) + (key_oct * p(fp.key)) / cutoff_octaves();
            let cutoff = from_norm(&PARAMS[fp.cutoff], cn);
            let res = clamp01(p(fp.res) + md(dm.res, &modv));
            let drive = clamp01(p(fp.drive) + md(dm.drive, &modv));
            self.filters[f].set(typ, cutoff, cn, res, drive, sr);
        }
        self.filters[0].process(&mut sc.f1l, &mut sc.f1r, n);
        let parallel = p(P.routing) == 1.0;
        if !parallel {
            for i in 0..n {
                acc(&mut sc.f2l[i], sc.f1l[i] as f64);
                acc(&mut sc.f2r[i], sc.f1r[i] as f64);
            }
        }
        self.filters[1].process(&mut sc.f2l, &mut sc.f2r, n);

        // Amp
        let ve = p(P.amp_vel);
        let level = clamp01(nm(P.amp_level) + md(D.amp_level, &modv));
        let amp_gain = level * level * (1.0 - ve + ve * self.velocity);
        let amp_end = self.amp_env[AMP_STEPS - 1] as f64 * amp_gain;
        let pan = clamp11(p(P.amp_pan) + md(D.amp_pan, &modv) * 2.0);
        let pl = (1.0 - pan).min(1.0);
        let pr = (1.0 + pan).min(1.0);
        let s1 = self.fx_send(params);
        let s0 = if self.send_prev < 0.0 { s1 } else { self.send_prev };
        self.send_prev = s1;
        let split = dry.is_some() && (s0 < 1.0 || s1 < 1.0);
        let seg = n as f64 / AMP_STEPS as f64;
        let mut a0 = self.amp_prev;
        let mut k = 0;
        let mut a1 = self.amp_env[0] as f64 * amp_gain;
        let mut seg_end = seg;
        for i in 0..n {
            // Every segment the sample is past (one at most in a 32-frame block; all of them in a one-frame tail).
            while (i + 1) as f64 > seg_end && k < AMP_STEPS - 1 {
                a0 = a1;
                k += 1;
                a1 = self.amp_env[k] as f64 * amp_gain;
                seg_end += seg;
            }
            let a = a1 + (a0 - a1) * ((seg_end - (i + 1) as f64) / seg);
            let l = if parallel { sc.f1l[i] as f64 + sc.f2l[i] as f64 } else { sc.f2l[i] as f64 };
            let r = if parallel { sc.f1r[i] as f64 + sc.f2r[i] as f64 } else { sc.f2r[i] as f64 };
            let yl = (l + sc.dl[i] as f64) * a * pl;
            let yr = (r + sc.dr[i] as f64) * a * pr;
            if split {
                let s = s0 + (s1 - s0) * ((i + 1) as f64 / n as f64);
                acc(&mut out_l[offset + i], yl * s);
                acc(&mut out_r[offset + i], yr * s);
                if let Some((dl, dr)) = dry.as_mut() {
                    acc(&mut dl[offset + i], yl * (1.0 - s));
                    acc(&mut dr[offset + i], yr * (1.0 - s));
                }
            } else {
                acc(&mut out_l[offset + i], yl);
                acc(&mut out_r[offset + i], yr);
            }
        }
        self.amp_prev = amp_end;

        if !self.envs[0].active() {
            self.active = false;
            self.note = -1;
            self.gate = false;
        } else if !self.amp_prev.is_finite() || !self.filters[0].healthy() || !self.filters[1].healthy() {
            for f in self.filters.iter_mut() {
                f.reset();
            }
            self.amp_prev = 0.0;
        }
    }
}
