//! The effects rack (src/audio/fx.ts): distortion → chorus → phaser → delay → reverb → EQ →
//! compressor → volume → limiter, with a second input, `direct`, joining at the EQ.
//!
//! The web app builds the rack from Web Audio nodes, so this follows the Web Audio specification
//! for each node it uses (see the submodules) and wires them the same way. It runs one 128-frame
//! render quantum at a time, like a browser, and parameters glide with the same time constants.
//!
//! Everything is allocated up front except the reverb's convolver: building one transforms the
//! whole impulse response, so the host builds it away from the audio thread when
//! [`FxChain::wanted_reverb`] asks for one, and hands it over with [`FxChain::set_reverb`].

pub mod biquad;
pub mod compressor;
pub mod convolver;
pub mod delay;
pub mod param;
pub mod reverb_ir;
pub mod shaper;

use crate::generated::DIST_TYPES;
use crate::js;
use crate::params::{index_of, sync_beats};
use biquad::{coefs, Coefs, Kind, State};
use compressor::Compressor;
pub use convolver::{Convolver, QUANTUM};
use delay::{DelayLine, Sine};
use param::Smooth;
use shaper::Shaper;
use std::f64::consts::PI;

const MAX_DELAY: f64 = 24.0;
/// How long a bypassed effect keeps running (while its crossfade finishes) before it stops.
const DISCONNECT_SECONDS: f64 = 0.2;

fn eq_power(mix: f64) -> (f64, f64) {
    ((mix * PI / 2.0).cos(), (mix * PI / 2.0).sin())
}

/// A block's dry and wet paths and its bypass state.
struct Bypass {
    dry: Smooth,
    wet: Smooth,
    on: bool,
    /// The wet path is running (and gets the input).
    connected: bool,
    /// Frames until a bypassed wet path stops; 0 when no stop is pending.
    countdown: usize,
}

impl Bypass {
    fn new() -> Self {
        Bypass { dry: Smooth::new(1.0), wet: Smooth::new(0.0), on: false, connected: false, countdown: 0 }
    }
    fn set(&mut self, on: bool, dry: f64, wet: f64, sr: f64) {
        self.on = on;
        if on {
            self.countdown = 0;
            self.connected = true;
        } else if self.connected && self.countdown == 0 {
            self.countdown = (DISCONNECT_SECONDS * sr) as usize;
        }
        self.dry.set_target(if on { dry } else { 1.0 }, 0.02, sr);
        self.wet.set_target(if on { wet } else { 0.0 }, 0.02, sr);
    }
    /// Advances the stop timer by a quantum; true when the wet path has just stopped.
    fn tick(&mut self, n: usize) -> bool {
        if self.countdown == 0 {
            return false;
        }
        self.countdown = self.countdown.saturating_sub(n);
        if self.countdown == 0 && !self.on && self.connected {
            self.connected = false;
            return true;
        }
        false
    }
    fn snap(&mut self) {
        self.dry.snap();
        self.wet.snap();
    }
    /// Mixes `dry_in` with `wet_out` into `out`, sample by sample.
    fn mix(&mut self, dry_in: &[f32], wet_out: &[f32], out: &mut [f32], out2: &mut [f32], dry_in2: &[f32], wet_out2: &[f32]) {
        for i in 0..out.len() {
            let d = self.dry.next();
            let w = self.wet.next();
            out[i] = (d * dry_in[i] as f64 + w * wet_out[i] as f64) as f32;
            out2[i] = (d * dry_in2[i] as f64 + w * wet_out2[i] as f64) as f32;
        }
    }
}

/// A biquad whose frequency, Q and gain glide; coefficients are recomputed per sample while any of
/// them moves (or when `extra` modulates the frequency), else once.
struct Filter {
    kind: Kind,
    freq: Smooth,
    q: Smooth,
    gain: Smooth,
    c: Coefs,
    dirty: bool,
    st: [State; 2],
    /// A copy of the frequency glide, so the second channel can replay the first's values.
    freq_shadow: Smooth,
}

impl Filter {
    fn new(kind: Kind) -> Self {
        // The node's defaults: 350 Hz, Q 1, 0 dB.
        Filter { kind, freq: Smooth::new(350.0), q: Smooth::new(1.0), gain: Smooth::new(0.0), c: Coefs::default(), dirty: true, st: [State::default(); 2], freq_shadow: Smooth::new(350.0) }
    }
    fn moving(&self) -> bool {
        self.dirty || self.freq.moving() || self.q.moving() || self.gain.moving()
    }
    /// Coefficients for this sample (frequency offset by `extra` Hz).
    #[inline]
    fn step(&mut self, extra: f64, sr: f64) -> Coefs {
        if self.moving() || extra != 0.0 {
            let (f, q, g) = (self.freq.next(), self.q.next(), self.gain.next());
            let c = coefs(self.kind, f + extra, q, g, sr);
            if extra == 0.0 {
                self.c = c;
                self.dirty = false;
            }
            c
        } else {
            self.c
        }
    }
    fn snap(&mut self) {
        self.freq.snap();
        self.freq_shadow.snap();
        self.q.snap();
        self.gain.snap();
        self.dirty = true;
    }
    fn reset(&mut self) {
        self.st = [State::default(); 2];
    }
}

fn shaper_curve(kind: usize, drive: f64, out: &mut [f32]) {
    let n = out.len();
    let g = 1.0 + drive * 30.0;
    let name = DIST_TYPES.get(kind).copied().unwrap_or("Soft");
    for (i, c) in out.iter_mut().enumerate() {
        let x = (i as f64 / (n - 1) as f64) * 2.0 - 1.0;
        let y = x * g;
        *c = match name {
            "Hard" => y.clamp(-1.0, 1.0),
            "Fold" => (y * 0.5 * PI * 0.5).sin(),
            "Tube" => {
                if y >= 0.0 {
                    y.tanh()
                } else {
                    (y * 0.6).tanh() / 0.85
                }
            }
            "Crush" => {
                let steps = (js::round(64.0 * (1.0 - drive).powi(2)) + 2.0).max(2.0);
                js::round((x * 1.5).tanh() * steps) / steps
            }
            _ => y.tanh(),
        } as f32;
    }
}

/// Parameter indices, looked up once.
struct Ids {
    tempo: usize,
    volume: usize,
    dist: [usize; 5],
    chorus: [usize; 4],
    phaser: [usize; 5],
    delay: [usize; 7],
    reverb: [usize; 5],
    eq: [usize; 5],
    comp: [usize; 2],
}

fn ids<const N: usize>(prefix: &str, names: [&str; N]) -> [usize; N] {
    names.map(|n| index_of(&format!("{prefix}.{n}")).unwrap_or_else(|| panic!("no parameter {prefix}.{n}")))
}

/// The impulse response the reverb wants: decay seconds and damping, plus the key that identifies
/// it (the values rounded to hundredths, as the web app keys them).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ReverbRequest {
    pub size: f64,
    pub damp: f64,
    pub key: (i64, i64),
}

pub struct FxChain {
    sr: f64,
    ids: Ids,
    last: Vec<f32>,
    first: bool,
    // Scratch, one quantum per channel.
    a: [Vec<f32>; 2],
    b: [Vec<f32>; 2],
    w64: Vec<f64>,
    w64b: Vec<f64>,

    dist: Bypass,
    dist_curve: Vec<f32>,
    dist_key: (usize, i64),
    dist_pre: [Shaper; 2],
    dist_tone: Filter,
    dist_post: f64,

    chorus: Bypass,
    chorus_lfo: Sine,
    chorus_rate: Smooth,
    chorus_depth: [Smooth; 2],
    chorus_d: [DelayLine; 2],

    phaser: Bypass,
    phaser_stages: Vec<Filter>,
    phaser_lfo: Sine,
    phaser_rate: Smooth,
    phaser_depth: Smooth,
    phaser_fb: Smooth,
    /// The feedback path: its 0.5 ms delay node plus the quantum a browser adds to every cycle.
    phaser_loop: [DelayLine; 2],

    delay: Bypass,
    delay_d: [DelayLine; 2],
    delay_time: [Smooth; 2],
    delay_fb: [Smooth; 2],
    delay_tone: [Filter; 2],
    /// Filtered echoes waiting a quantum before they re-enter a line: browsers add a quantum
    /// where a cycle closes (each line's own loop; in ping-pong only the left-to-right crossing).
    delay_stale: [Vec<f32>; 2],
    pingpong: bool,

    reverb: Bypass,
    reverb_pre: [DelayLine; 2],
    reverb_pre_time: Smooth,
    reverb_conv: Option<Box<Convolver>>,
    reverb_key: Option<(i64, i64)>,
    reverb_want: Option<ReverbRequest>,

    eq: Bypass,
    eq_bands: [Filter; 3],

    comp: Bypass,
    comp_node: Compressor,
    comp_makeup: f64,

    volume: Smooth,
    limiter: Compressor,
}

impl FxChain {
    pub fn new(sr: f64) -> Self {
        let ids = Ids {
            tempo: index_of("global.tempo").expect("tempo"),
            volume: index_of("master.volume").expect("volume"),
            dist: ids("fx.dist", ["on", "type", "drive", "tone", "mix"]),
            chorus: ids("fx.chorus", ["on", "rate", "depth", "mix"]),
            phaser: ids("fx.phaser", ["on", "rate", "depth", "feedback", "mix"]),
            delay: ids("fx.delay", ["on", "sync", "time", "feedback", "pingpong", "tone", "mix"]),
            reverb: ids("fx.reverb", ["on", "size", "damp", "predelay", "mix"]),
            eq: ids("fx.eq", ["on", "low", "mid", "midFreq", "high"]),
            comp: ids("fx.comp", ["on", "amount"]),
        };
        let q = || vec![0f32; QUANTUM];
        let mut eq_bands = [Filter::new(Kind::Lowshelf), Filter::new(Kind::Peaking), Filter::new(Kind::Highshelf)];
        eq_bands[0].freq.set(180.0);
        eq_bands[1].q.set(0.9);
        eq_bands[2].freq.set(5000.0);
        let mut phaser_stages: Vec<Filter> = (0..6).map(|_| Filter::new(Kind::Allpass)).collect();
        for s in &mut phaser_stages {
            s.freq.set(800.0);
            s.freq_shadow.set(800.0);
            s.q.set(0.6);
        }
        let mut comp_node = Compressor::new(sr);
        comp_node.knee = 8.0;
        comp_node.attack = 0.004;
        comp_node.release = 0.18;
        let mut limiter = Compressor::new(sr);
        limiter.threshold = -1.5;
        limiter.knee = 0.0;
        limiter.ratio_param = 20.0;
        limiter.attack = 0.001;
        limiter.release = 0.1;
        FxChain {
            sr,
            ids,
            last: Vec::new(),
            first: true,
            a: [q(), q()],
            b: [q(), q()],
            w64: vec![0.0; QUANTUM],
            w64b: vec![0.0; QUANTUM],
            dist: Bypass::new(),
            dist_curve: vec![0.0; 2048],
            dist_key: (usize::MAX, 0),
            dist_pre: [Shaper::new(QUANTUM), Shaper::new(QUANTUM)],
            dist_tone: Filter::new(Kind::Lowpass),
            dist_post: 1.0,
            chorus: Bypass::new(),
            chorus_lfo: Sine::new(sr),
            chorus_rate: Smooth::new(440.0),
            chorus_depth: [Smooth::new(1.0), Smooth::new(1.0)],
            chorus_d: [DelayLine::new(0.1, sr), DelayLine::new(0.1, sr)],
            phaser: Bypass::new(),
            phaser_stages,
            phaser_lfo: Sine::new(sr),
            phaser_rate: Smooth::new(440.0),
            phaser_depth: Smooth::new(1.0),
            phaser_fb: Smooth::new(1.0),
            phaser_loop: [DelayLine::new(0.01, sr), DelayLine::new(0.01, sr)],
            delay: Bypass::new(),
            delay_d: [DelayLine::new(MAX_DELAY, sr), DelayLine::new(MAX_DELAY, sr)],
            delay_time: [Smooth::new(0.0), Smooth::new(0.0)],
            delay_fb: [Smooth::new(1.0), Smooth::new(1.0)],
            delay_tone: [Filter::new(Kind::Lowpass), Filter::new(Kind::Lowpass)],
            delay_stale: [q(), q()],
            pingpong: false,
            reverb: Bypass::new(),
            reverb_pre: [DelayLine::new(0.5, sr), DelayLine::new(0.5, sr)],
            reverb_pre_time: Smooth::new(0.0),
            reverb_conv: None,
            reverb_key: None,
            reverb_want: None,
            eq: Bypass::new(),
            eq_bands,
            comp: Bypass::new(),
            comp_node,
            comp_makeup: 1.0,
            volume: Smooth::new(1.0),
            limiter,
        }
    }

    /// Applies parameter values (only what changed does any work). Call before each quantum.
    pub fn update(&mut self, v: &[f32]) {
        if !self.first && self.last.as_slice() == v {
            return;
        }
        let sr = self.sr;
        let g = |i: usize| v[i] as f64;
        let ids = &self.ids;

        // Distortion.
        let [on, kind, drive, tone, mix] = ids.dist;
        let (kind, drive) = (g(kind) as usize, g(drive));
        let key = (kind, js::round(drive * 1000.0) as i64);
        if key != self.dist_key {
            self.dist_key = key;
            shaper_curve(kind, drive, &mut self.dist_curve);
        }
        self.dist_post = 1.0 / (1.0 + drive * 1.5);
        self.dist_tone.freq.set_target(g(tone), 0.02, sr);
        let (d, w) = eq_power(g(mix));
        self.dist.set(g(on) > 0.5, d, w, sr);

        // Chorus.
        let [on, rate, depth, mix] = ids.chorus;
        self.chorus_rate.set_target(g(rate), 0.05, sr);
        let depth = g(depth) * 0.006;
        self.chorus_depth[0].set_target(depth, 0.05, sr);
        self.chorus_depth[1].set_target(-depth, 0.05, sr);
        let (d, w) = eq_power(g(mix));
        self.chorus.set(g(on) > 0.5, d, w * 1.2, sr);

        // Phaser.
        let [on, rate, depth, fb, mix] = ids.phaser;
        self.phaser_rate.set_target(g(rate), 0.05, sr);
        let depth = g(depth);
        for s in &mut self.phaser_stages {
            s.freq.set_target(300.0 + depth * 900.0, 0.05, sr);
            s.freq_shadow.set_target(300.0 + depth * 900.0, 0.05, sr);
        }
        self.phaser_depth.set_target(depth * 700.0, 0.05, sr);
        self.phaser_fb.set_target(g(fb), 0.05, sr);
        let (d, w) = eq_power(g(mix));
        self.phaser.set(g(on) > 0.5, d, w, sr);

        // Delay.
        let [on, sync, time, fb, pingpong, tone, mix] = ids.delay;
        let beats = sync_beats(g(sync));
        let tempo = g(ids.tempo);
        let t = MAX_DELAY.min(if beats > 0.0 { 60.0 / tempo * beats } else { g(time) / 1000.0 });
        let pp = g(pingpong) > 0.5;
        if pp != self.pingpong {
            self.pingpong = pp;
        }
        for i in 0..2 {
            self.delay_time[i].set_target(t, 0.05, sr);
            self.delay_fb[i].set_target(g(fb), 0.02, sr);
            self.delay_tone[i].freq.set_target(g(tone), 0.02, sr);
        }
        self.delay.set(g(on) > 0.5, 1.0, g(mix), sr);

        // Reverb.
        let [on, size, damp, predelay, mix] = ids.reverb;
        let on = g(on) > 0.5;
        let (size, damp) = (g(size), g(damp));
        let key = (js::round(size * 100.0) as i64, js::round(damp * 100.0) as i64);
        if on {
            // Back on the installed response, a build still pending for another one is stale.
            self.reverb_want = (self.reverb_key != Some(key)).then_some(ReverbRequest { size, damp, key });
        }
        self.reverb_pre_time.set_target(g(predelay) / 1000.0, 0.02, sr);
        self.reverb.set(on, 1.0, g(mix) * 1.5, sr);

        // EQ.
        let [on, low, mid, mid_freq, high] = ids.eq;
        self.eq_bands[0].gain.set_target(g(low), 0.02, sr);
        self.eq_bands[1].gain.set_target(g(mid), 0.02, sr);
        self.eq_bands[1].freq.set_target(g(mid_freq), 0.02, sr);
        self.eq_bands[2].gain.set_target(g(high), 0.02, sr);
        self.eq.set(g(on) > 0.5, 0.0, 1.0, sr);

        // Compressor.
        let [on, amount] = ids.comp;
        let a = g(amount);
        self.comp_node.threshold = (-4.0 - a * 32.0) as f32;
        self.comp_node.ratio_param = (1.5 + a * 10.0) as f32;
        self.comp_makeup = 1.0 + a * 1.8;
        self.comp.set(g(on) > 0.5, 0.0, 1.0, sr);

        let vol = g(ids.volume);
        self.volume.set_target(vol * vol * 1.4, 0.02, sr);

        self.last.clear();
        self.last.extend_from_slice(v);
        self.first = false;
    }

    /// Lands every gliding parameter on its target: for a fresh start, so the first notes don't
    /// sweep in from the nodes' defaults.
    pub fn snap(&mut self) {
        for b in [&mut self.dist, &mut self.chorus, &mut self.phaser, &mut self.delay, &mut self.reverb, &mut self.eq, &mut self.comp] {
            b.snap();
        }
        self.dist_tone.snap();
        self.chorus_rate.snap();
        self.chorus_depth.iter_mut().for_each(Smooth::snap);
        self.phaser_stages.iter_mut().for_each(Filter::snap);
        self.phaser_rate.snap();
        self.phaser_depth.snap();
        self.phaser_fb.snap();
        self.delay_time.iter_mut().for_each(Smooth::snap);
        self.delay_fb.iter_mut().for_each(Smooth::snap);
        self.delay_tone.iter_mut().for_each(Filter::snap);
        self.reverb_pre_time.snap();
        self.eq_bands.iter_mut().for_each(Filter::snap);
        self.volume.snap();
    }

    /// Frames the rack always delays its output by: the output limiter's look-ahead. (The
    /// compressor adds its own look-ahead to its wet path, but only while it's on.)
    pub fn latency(&self) -> usize {
        self.limiter.latency()
    }

    /// Clears every effect's signal history (echoes, reverb tail, filter and detector state) so
    /// the rack starts from silence, keeping its settings, curves and impulse response. Doesn't
    /// allocate, and costs about the same whatever the delay and reverb lengths.
    pub fn reset(&mut self) {
        self.dist_pre.iter_mut().for_each(Shaper::reset);
        self.dist_tone.reset();
        self.chorus_d.iter_mut().for_each(DelayLine::reset);
        self.phaser_stages.iter_mut().for_each(Filter::reset);
        self.phaser_loop.iter_mut().for_each(DelayLine::reset);
        self.delay_d.iter_mut().for_each(DelayLine::reset);
        self.delay_tone.iter_mut().for_each(Filter::reset);
        self.delay_stale.iter_mut().for_each(|s| s.fill(0.0));
        self.reverb_pre.iter_mut().for_each(DelayLine::reset);
        if let Some(c) = &mut self.reverb_conv {
            c.reset();
        }
        self.eq_bands.iter_mut().for_each(Filter::reset);
        self.comp_node.reset();
        self.limiter.reset();
    }

    /// The impulse response the reverb is waiting for, if any. Build a [`Convolver`] from
    /// [`reverb_ir::impulse_response`] and pass it to [`FxChain::set_reverb`].
    pub fn wanted_reverb(&self) -> Option<ReverbRequest> {
        self.reverb_want
    }

    /// Installs a convolver built for `request`; returns the one it replaces (or `convolver` itself
    /// if a newer request has superseded it) so the caller can free it off the audio thread.
    pub fn set_reverb(&mut self, request: ReverbRequest, convolver: Box<Convolver>) -> Option<Box<Convolver>> {
        if self.reverb_want.map(|w| w.key) != Some(request.key) {
            return Some(convolver);
        }
        self.reverb_want = None;
        self.reverb_key = Some(request.key);
        self.reverb_conv.replace(convolver)
    }

    /// Renders one quantum: `input` through the whole rack and `direct` from the EQ on, into `out`.
    #[allow(clippy::too_many_arguments)]
    pub fn process(&mut self, in_l: &[f32], in_r: &[f32], direct_l: &[f32], direct_r: &[f32], out_l: &mut [f32], out_r: &mut [f32]) {
        let n = QUANTUM;
        assert!(in_l.len() == n && in_r.len() == n && direct_l.len() == n && direct_r.len() == n && out_l.len() == n && out_r.len() == n);
        out_l.copy_from_slice(in_l);
        out_r.copy_from_slice(in_r);
        self.run_dist(out_l, out_r);
        self.run_chorus(out_l, out_r);
        self.run_phaser(out_l, out_r);
        self.run_delay(out_l, out_r);
        self.run_reverb(out_l, out_r);
        for i in 0..n {
            out_l[i] += direct_l[i];
            out_r[i] += direct_r[i];
        }
        self.run_eq(out_l, out_r);
        self.run_comp(out_l, out_r);
        for i in 0..n {
            let g = self.volume.next();
            out_l[i] = (out_l[i] as f64 * g) as f32;
            out_r[i] = (out_r[i] as f64 * g) as f32;
        }
        self.limiter.process(out_l, out_r);
    }

    /// Runs a block: the wet path (if running) renders into `self.b` from a copy of the input in
    /// `self.a`, then dry and wet mix back into `l`/`r`.
    fn finish_block(bypass: &mut Bypass, a: &[Vec<f32>; 2], b: &[Vec<f32>; 2], l: &mut [f32], r: &mut [f32]) {
        bypass.mix(&a[0], &b[0], l, r, &a[1], &b[1]);
    }

    fn begin(&mut self, l: &[f32], r: &[f32]) -> bool {
        self.a[0].copy_from_slice(l);
        self.a[1].copy_from_slice(r);
        self.b[0].fill(0.0);
        self.b[1].fill(0.0);
        true
    }

    fn run_dist(&mut self, l: &mut [f32], r: &mut [f32]) {
        self.begin(l, r);
        if self.dist.tick(QUANTUM) {
            self.dist_pre.iter_mut().for_each(Shaper::reset);
            self.dist_tone.reset();
        }
        if self.dist.connected {
            for c in 0..2 {
                for (w, x) in self.w64.iter_mut().zip(&self.a[c]) {
                    *w = *x as f64;
                }
                self.dist_pre[c].process(&self.dist_curve, &mut self.w64);
                for (o, w) in self.b[c].iter_mut().zip(&self.w64) {
                    *o = *w as f32;
                }
            }
            for i in 0..QUANTUM {
                let co = self.dist_tone.step(0.0, self.sr);
                for c in 0..2 {
                    let y = self.dist_tone.st[c].tick(&co, self.b[c][i] as f64) as f32;
                    self.b[c][i] = (y as f64 * self.dist_post) as f32;
                }
            }
        }
        Self::finish_block(&mut self.dist, &self.a, &self.b, l, r);
    }

    fn run_chorus(&mut self, l: &mut [f32], r: &mut [f32]) {
        self.begin(l, r);
        if self.chorus.tick(QUANTUM) {
            self.chorus_d.iter_mut().for_each(DelayLine::reset);
        }
        if self.chorus.connected {
            let base = [0.014, 0.017];
            for i in 0..QUANTUM {
                let lfo = self.chorus_lfo.tick(self.chorus_rate.next());
                for c in 0..2 {
                    // The modulation reaches the delay time as a 32-bit float sum.
                    let t = base[c] as f32 + (lfo as f32 * self.chorus_depth[c].next() as f32);
                    self.b[c][i] = self.chorus_d[c].tick(self.a[c][i] as f64, t as f64, true) as f32;
                }
            }
        } else {
            // The oscillator runs regardless.
            for _ in 0..QUANTUM {
                self.chorus_lfo.tick(self.chorus_rate.next());
                self.chorus_depth[0].next();
                self.chorus_depth[1].next();
            }
        }
        Self::finish_block(&mut self.chorus, &self.a, &self.b, l, r);
    }

    fn run_phaser(&mut self, l: &mut [f32], r: &mut [f32]) {
        self.begin(l, r);
        if self.phaser.tick(QUANTUM) {
            self.phaser_stages.iter_mut().for_each(Filter::reset);
            self.phaser_loop.iter_mut().for_each(DelayLine::reset);
        }
        let sr = self.sr;
        if self.phaser.connected {
            // The loop's 0.5 ms delay node plus the quantum the cycle adds.
            let loop_seconds = 0.0005 + QUANTUM as f64 / sr;
            // The LFO (through its depth gain) and the feedback gain are mono, shared by both
            // channels.
            let (lfo, fbg) = (&mut self.w64, &mut self.w64b);
            for i in 0..QUANTUM {
                lfo[i] = (self.phaser_lfo.tick(self.phaser_rate.next()) as f32 * self.phaser_depth.next() as f32) as f64;
                fbg[i] = self.phaser_fb.next();
            }
            for c in 0..2 {
                for i in 0..QUANTUM {
                    let mut x = (self.a[c][i] + self.phaser_loop[c].read(loop_seconds, false) as f32) as f64;
                    for s in &mut self.phaser_stages {
                        // Both channels see the same frequency glide.
                        let f = if c == 0 { s.freq.next() } else { s.freq_shadow.next() };
                        let co = coefs(s.kind, (f as f32 + lfo[i] as f32) as f64, s.q.value(), 0.0, sr);
                        x = s.st[c].tick(&co, x) as f32 as f64;
                    }
                    self.b[c][i] = x as f32;
                    self.phaser_loop[c].write((x as f32 * fbg[i] as f32) as f64);
                    self.phaser_loop[c].advance();
                }
            }
        } else {
            for _ in 0..QUANTUM {
                self.phaser_lfo.tick(self.phaser_rate.next());
                self.phaser_depth.next();
                self.phaser_fb.next();
            }
        }
        Self::finish_block(&mut self.phaser, &self.a, &self.b, l, r);
    }

    fn run_delay(&mut self, l: &mut [f32], r: &mut [f32]) {
        self.begin(l, r);
        if self.delay.tick(QUANTUM) {
            self.delay_d.iter_mut().for_each(DelayLine::reset);
            self.delay_tone.iter_mut().for_each(Filter::reset);
            self.delay_stale.iter_mut().for_each(|b| b.fill(0.0));
        }
        let sr = self.sr;
        if self.delay.connected {
            for i in 0..QUANTUM {
                // Read both lines (they are at least 10 ms long, so this sample's input can't reach
                // this sample's output), then write their inputs.
                let arate = self.delay_time[0].moving();
                let t = [self.delay_time[0].next(), self.delay_time[1].next()];
                let fbg = [self.delay_fb[0].next(), self.delay_fb[1].next()];
                let mut out = [0.0; 2];
                let mut fresh = [0.0; 2];
                let mut stale = [0.0; 2];
                for c in 0..2 {
                    out[c] = self.delay_d[c].read(t[c], arate);
                    let co = self.delay_tone[c].step(0.0, sr);
                    fresh[c] = self.delay_tone[c].st[0].tick(&co, out[c]) as f32 as f64;
                    stale[c] = self.delay_stale[c][i] as f64;
                    self.delay_stale[c][i] = fresh[c] as f32;
                }
                let (il, ir) = (self.a[0][i] as f64, self.a[1][i] as f64);
                let input = if self.pingpong {
                    // Mono sum into the left line; the echoes then bounce L → R → L.
                    [il + ir + fbg[1] * fresh[1], fbg[0] * stale[0]]
                } else {
                    [il + fbg[0] * stale[0], ir + fbg[1] * stale[1]]
                };
                for c in 0..2 {
                    self.delay_d[c].write(input[c]);
                    self.delay_d[c].advance();
                }
                self.b[0][i] = out[0] as f32;
                self.b[1][i] = out[1] as f32;
            }
        }
        Self::finish_block(&mut self.delay, &self.a, &self.b, l, r);
    }

    fn run_reverb(&mut self, l: &mut [f32], r: &mut [f32]) {
        self.begin(l, r);
        if self.reverb.tick(QUANTUM) {
            self.reverb_pre.iter_mut().for_each(DelayLine::reset);
            if let Some(c) = &mut self.reverb_conv {
                c.reset();
            }
        }
        if self.reverb.connected {
            // A stereo delay node runs its delay-time automation once per channel, so while the
            // pre-delay glides, the right channel's steps follow on from the left's.
            for c in 0..2 {
                for i in 0..QUANTUM {
                    let arate = self.reverb_pre_time.moving();
                    let t = if c == 0 { self.reverb_pre_time.next() } else { self.reverb_pre_time.next_again() };
                    self.b[c][i] = self.reverb_pre[c].tick(self.a[c][i] as f64, t, arate) as f32;
                }
            }
            match &mut self.reverb_conv {
                Some(conv) => {
                    let [bl, br] = &mut self.b;
                    conv.process(bl, br);
                }
                // No response yet: a convolver without a buffer outputs silence.
                None => self.b.iter_mut().for_each(|b| b.fill(0.0)),
            }
        } else {
            for _ in 0..QUANTUM {
                self.reverb_pre_time.next();
            }
        }
        Self::finish_block(&mut self.reverb, &self.a, &self.b, l, r);
    }

    fn run_eq(&mut self, l: &mut [f32], r: &mut [f32]) {
        self.begin(l, r);
        if self.eq.tick(QUANTUM) {
            self.eq_bands.iter_mut().for_each(Filter::reset);
        }
        if self.eq.connected {
            for i in 0..QUANTUM {
                let mut x = [self.a[0][i] as f64, self.a[1][i] as f64];
                for band in &mut self.eq_bands {
                    let co = band.step(0.0, self.sr);
                    for c in 0..2 {
                        // Each node's output is a 32-bit float.
                        x[c] = band.st[c].tick(&co, x[c]) as f32 as f64;
                    }
                }
                self.b[0][i] = x[0] as f32;
                self.b[1][i] = x[1] as f32;
            }
        }
        Self::finish_block(&mut self.eq, &self.a, &self.b, l, r);
    }

    fn run_comp(&mut self, l: &mut [f32], r: &mut [f32]) {
        self.begin(l, r);
        if self.comp.tick(QUANTUM) {
            self.comp_node.reset();
        }
        if self.comp.connected {
            let [bl, br] = &mut self.b;
            bl.copy_from_slice(&self.a[0]);
            br.copy_from_slice(&self.a[1]);
            self.comp_node.process(bl, br);
            for c in 0..2 {
                for s in &mut self.b[c] {
                    *s = (*s as f64 * self.comp_makeup) as f32;
                }
            }
        }
        Self::finish_block(&mut self.comp, &self.a, &self.b, l, r);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rng::Rng;

    /// A rack with every effect on whose state doesn't depend on a free-running LFO.
    fn rack(sr: f64) -> FxChain {
        let mut v = crate::params::default_values();
        for id in ["fx.dist.on", "fx.delay.on", "fx.reverb.on", "fx.eq.on", "fx.comp.on"] {
            v[index_of(id).unwrap()] = 1.0;
        }
        let mut fx = FxChain::new(sr);
        fx.update(&v);
        let req = fx.wanted_reverb().expect("the reverb asks for a response");
        let mut rng = Rng::new(3);
        let (l, r) = reverb_ir::impulse_response(req.size, req.damp, sr, || rng.next());
        assert!(fx.set_reverb(req, Box::new(Convolver::new(&l, &r))).is_none());
        fx.snap();
        fx
    }

    fn run(fx: &mut FxChain, quanta: usize, seed: u32) -> Vec<f32> {
        let mut rng = Rng::new(seed);
        let mut out = Vec::new();
        let (mut ol, mut or) = ([0f32; QUANTUM], [0f32; QUANTUM]);
        let silence = [0f32; QUANTUM];
        for _ in 0..quanta {
            let x: Vec<f32> = (0..QUANTUM).map(|_| (rng.next() * 2.0 - 1.0) as f32 * 0.5).collect();
            fx.process(&x, &x, &silence, &silence, &mut ol, &mut or);
            out.extend_from_slice(&ol);
            out.extend_from_slice(&or);
        }
        out
    }

    /// After a reset, the rack plays no trace of what went through it before: it sounds exactly
    /// like a new one with the same settings.
    #[test]
    fn a_reset_rack_matches_a_new_one() {
        let sr = 48000.0;
        let mut used = rack(sr);
        run(&mut used, 400, 1);
        used.reset();
        let mut fresh = rack(sr);
        assert!(run(&mut used, 400, 2) == run(&mut fresh, 400, 2));
    }

    #[test]
    fn latency_is_the_limiter_look_ahead() {
        assert_eq!(FxChain::new(48000.0).latency(), 288);
        assert_eq!(FxChain::new(44100.0).latency(), 264);
    }
}
