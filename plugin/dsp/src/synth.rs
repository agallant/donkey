//! The synth engine (src/dsp/synth.ts): voice allocation, sustain, the arpeggiators, free LFOs
//! and parameter state.

use crate::alloc::{prime, Allocator, Direct};
use crate::arp::{mode as arp_mode, Arp, ArpHost, ArpSettings};
use crate::generated::{
    ARP_STEPS, CHAIN_PATTERNS, DIVISION_BEATS, LFO_COUNT, MOD_SLOTS, OSC_COUNT, P, PARAMS, PARAM_COUNT, PART_COUNT, PATTERNS,
    STEP_LANES, TABLE_SLOTS,
};
use crate::keys::{key_notes, MAX_CHORD};
use crate::lfo::Lfo;
use crate::params::{default_values, morph_keeps, morph_value, sanitize, sync_beats, to_norm};
use crate::patterns::PatternData;
use crate::rng::Rng;
use crate::tuning::{equal_table, KEYS};
use crate::voice::{Ctx, Scratch, Source, Voice, BLOCK};
use crate::wavetables::{sine_table, TABLE_LENGTH};
use std::sync::Arc;

const OUTPUT_GAIN: f64 = 0.35;
const PART_ARP_SHARED: f64 = 1.0;
const PART_ARP_OWN: f64 = 2.0;

#[derive(Default, Clone, Copy, Debug)]
struct Chain {
    slot: usize,
    plays: usize,
    active: bool,
    waiting: bool,
}

fn part_source(params: &[f32], q: usize) -> Source {
    let m = params[P.part[q].arp] as f64;
    if m == PART_ARP_OWN {
        return Source::Part(q);
    }
    if m == PART_ARP_SHARED && params[P.arp.mode] as usize != arp_mode::OFF {
        Source::Arp
    } else {
        Source::Direct
    }
}

/// Which parts a note plays on (bit q = part q).
fn part_mask(ctx: &Ctx, note: i32, source: Source, channel: i32) -> u32 {
    let p = &ctx.params;
    let mut used = 0u32;
    for o in 0..OSC_COUNT {
        if p[P.osc[o].on] > 0.5 {
            used |= 1 << (p[P.osc[o].part] as u32);
        }
    }
    if p[P.noise_level] > 0.0 || ctx.noise_modulated {
        used |= 1 << (p[P.noise_part] as u32);
    }
    let mut mask = 0;
    for q in 0..PART_COUNT {
        let pp = &P.part[q];
        if used & (1 << q) == 0 || p[pp.mute] > 0.5 {
            continue;
        }
        let n = note as f32;
        if n < p[pp.lo] || n > p[pp.hi] {
            continue;
        }
        if p[pp.chan] > 0.0 && channel > 0 && p[pp.chan] as i32 != channel {
            continue;
        }
        if part_source(p, q) != source {
            continue;
        }
        mask |= 1 << q;
    }
    mask
}

fn play(ctx: &mut Ctx, alloc: &mut Allocator, note: i32, velocity: f64, source: Source, channel: i32, key: i32) {
    let mask = part_mask(ctx, note, source, channel);
    alloc.play(ctx, note, velocity, source, channel, key, mask);
}

fn chain_pattern(params: &[f32], chain: &Chain) -> Option<&'static PatternData> {
    if params[P.arp.chain_on] < 0.5 || chain.waiting {
        return None;
    }
    let slot = chain.slot % (params[P.arp.chain_len] as usize).max(1);
    let idx = CHAIN_PATTERNS[params[P.arp.chain[slot].pat] as usize];
    if idx < 0 {
        None
    } else {
        PATTERNS.get(idx as usize)
    }
}

fn fill_arp(params: &[f32], chain: &mut Chain, a: &mut ArpSettings) {
    let p = |i: usize| params[i] as f64;
    a.mode = params[P.arp.mode] as usize;
    a.octaves = params[P.arp.octaves] as usize;
    a.latch = p(P.arp.latch) > 0.5;
    a.tempo = p(P.tempo);
    if p(P.arp.chain_on) >= 0.5 {
        if !chain.active {
            chain.waiting = true;
        }
        chain.active = true;
    } else {
        chain.active = false;
        chain.waiting = false;
    }
    let pat = chain_pattern(params, chain);
    if let Some(pat) = pat {
        if a.mode != arp_mode::OFF {
            a.mode = pat.mode;
        }
        a.beats = pat.beats;
        a.gate = pat.gate;
        a.swing = pat.swing;
        a.steps = pat.steps;
    } else {
        a.beats = DIVISION_BEATS[params[P.arp.rate] as usize];
        a.gate = p(P.arp.gate);
        a.swing = p(P.arp.swing);
        a.steps = params[P.arp.steps] as usize;
    }
    for i in 0..ARP_STEPS {
        if let Some(pat) = pat {
            let inside = i < pat.steps;
            a.step_on[i] = if inside { pat.on[i] as f32 } else { 0.0 };
            a.step_transpose[i] = if inside { pat.tr[i] as f32 } else { 0.0 };
            a.step_velocity[i] = if inside { pat.vel[i] as f32 } else { 1.0 };
            a.step_gate[i] = if inside { pat.step_gate[i] as f32 } else { 1.0 };
            a.step_prob[i] = if inside { pat.prob[i] as f32 } else { 1.0 };
            a.step_ratchet[i] = if inside { pat.rat[i] as f32 } else { 1.0 };
            a.step_tie[i] = if inside { pat.tie[i] as f32 } else { 0.0 };
        } else {
            let st = &P.arp.step[i];
            a.step_on[i] = params[st.on];
            a.step_transpose[i] = params[st.tr];
            a.step_velocity[i] = params[st.vel];
            a.step_gate[i] = params[st.gate];
            a.step_prob[i] = params[st.prob];
            a.step_ratchet[i] = params[st.rat];
            a.step_tie[i] = params[st.tie];
        }
    }
}

/// Where an arp's notes go: the shared arp (with the pattern chain) or one part's own arp.
struct Host<'a> {
    ctx: &'a mut Ctx,
    alloc: &'a mut Allocator,
    source: Source,
    chain: Option<&'a mut Chain>,
}

impl ArpHost for Host<'_> {
    fn on(&mut self, note: i32, velocity: f64, channel: i32, key: i32) {
        // The notes a step of the shared arp starts carry its lane values (Step A / Step B).
        let ps = self.ctx.lane_step;
        if self.chain.is_some() && (0..ARP_STEPS as i32).contains(&ps) {
            for k in 0..STEP_LANES {
                self.ctx.next_lane[k] = self.ctx.params[P.arp.step[ps as usize].lane[k]];
            }
        }
        play(self.ctx, self.alloc, note, velocity, self.source, channel, key);
        self.ctx.next_lane = [0.0; STEP_LANES];
    }
    fn step(&mut self, ps: usize) {
        if self.chain.is_some() {
            self.ctx.lane_step = ps as i32;
        }
    }
    fn off(&mut self, note: i32, channel: i32) {
        self.alloc.stop(self.ctx, note, channel, Some(self.source));
    }
    fn adopt(&mut self, note: i32, channel: i32, key: i32) {
        self.alloc.adopt(self.ctx, note, channel, self.source, key);
    }
    fn on_cycle(&mut self, first: bool, s: &mut ArpSettings) {
        let Some(chain) = self.chain.as_deref_mut() else { return };
        let params = &self.ctx.params;
        if params[P.arp.chain_on] < 0.5 {
            return;
        }
        let len = (params[P.arp.chain_len] as usize).max(1);
        if first || chain.waiting {
            chain.waiting = false;
            chain.slot = 0;
            chain.plays = 0;
        } else {
            chain.plays += 1;
            if chain.plays as f32 >= params[P.arp.chain[chain.slot % len].rep] {
                chain.slot = (chain.slot + 1) % len;
                chain.plays = 0;
            }
        }
        fill_arp(params, chain, s);
    }
    fn rng(&mut self) -> &mut Rng {
        &mut self.ctx.rng
    }
}

/// The tempo range an outside clock (MIDI clock, or the DAW) may set: wider than the tempo knob's.
pub const CLOCK_TEMPO_MIN: f64 = 20.0;
pub const CLOCK_TEMPO_MAX: f64 = 300.0;

pub struct Synth {
    pub ctx: Ctx,
    pub alloc: Allocator,
    free_lfos: [Lfo; LFO_COUNT],
    sustain: bool,
    /// Keys let go while the pedal is down (channel * 128 + note), in the order they were let go.
    sustained: Vec<i32>,
    arp: Arp,
    arp_settings: ArpSettings,
    part_arps: [Arp; PART_COUNT],
    part_arp_settings: [ArpSettings; PART_COUNT],
    part_pat: [i32; PART_COUNT],
    loaded: [bool; TABLE_SLOTS],
    chain: Chain,
    held: Vec<Direct>,
    /// Scale and chord keys: how many notes each held key plays (channel * 128 + note), 0 when
    /// it isn't held; the notes themselves; and how many held keys play each note.
    key_count: Vec<u8>,
    /// The sound's own settings, as set (`ctx.params` is what plays: these, blended into the morph target).
    base: Vec<f32>,
    /// The morph target's settings (allocated once, so setting one never allocates), and whether
    /// there is one.
    morph_to: Vec<f32>,
    morph_on: bool,
    /// How far into the target the settings are now (0..1).
    morph_at: f64,
    /// Something changed that the blend has to take in.
    morph_dirty: bool,
    /// Settings a morph leaves alone (morph_keeps), by index.
    morph_keep: Vec<bool>,
    key_plays: Vec<[i32; MAX_CHORD]>,
    /// How many notes each key played the last time it was pressed, kept after it's let go (when
    /// `key_count` is 0) while the pedal, a latched arp or a release can still be sounding them:
    /// a choke stops what the key played, not its own note.
    /// Each key's notes since it was last choked (bit n for note n), which a choke stops.
    key_played: Vec<u128>,
    note_refs: Vec<u8>,
    /// Where a running clock is, in beats, at the start of the next process(); negative for none.
    beat: f64,
}

impl Synth {
    pub fn new(sr: f64, rng: Rng) -> Self {
        let sine: Arc<[f32]> = sine_table().into();
        let params = default_values();
        let norm: Vec<f32> = (0..PARAM_COUNT).map(|i| to_norm(&PARAMS[i], params[i] as f64) as f32).collect();
        let mut ctx = Ctx {
            sr,
            params,
            norm,
            tables: vec![sine; TABLE_SLOTS],
            samples: Default::default(),
            mod_wheel: 0.0,
            bend: 0.0,
            pressure: 0.0,
            aux: 0.0,
            xy: [0.5; 4],
            free_lfo: [0.0; LFO_COUNT],
            slots: [0; MOD_SLOTS],
            slot_count: 0,
            scratch: Scratch::default(),
            tuning: equal_table(),
            voice_cap: 0,
            chan_expr: [[0.0; 3]; 17],
            key_expr: vec![[f64::NAN; 3]; 17 * 128],
            noise_modulated: false,
            lane_step: -1,
            next_lane: [0.0; STEP_LANES],
            rng,
        };
        let alloc = Allocator::new(&mut ctx);
        let free_lfos = std::array::from_fn(|_| Lfo::new(&mut ctx.rng));
        let mut s = Self {
            ctx,
            alloc,
            free_lfos,
            sustain: false,
            sustained: Vec::with_capacity(256),
            arp: Arp::default(),
            arp_settings: ArpSettings::new(arp_mode::OFF),
            part_arps: Default::default(),
            part_arp_settings: std::array::from_fn(|_| ArpSettings::new(arp_mode::UP)),
            part_pat: [-1; PART_COUNT],
            loaded: [false; TABLE_SLOTS],
            chain: Chain::default(),
            held: Vec::with_capacity(64),
            key_count: vec![0; 17 * 128],
            base: default_values(),
            morph_to: vec![0.0; PARAM_COUNT],
            morph_on: false,
            morph_at: 0.0,
            morph_dirty: false,
            morph_keep: PARAMS.iter().map(|d| morph_keeps(d.id)).collect(),
            key_plays: vec![[0; MAX_CHORD]; 17 * 128],
            key_played: vec![0; 17 * 128],
            note_refs: vec![0; 17 * 128],
            beat: -1.0,
        };
        s.update_slots();
        s
    }

    pub fn voices(&self) -> &[Voice] {
        &self.alloc.voices
    }

    pub fn params(&self) -> &[f32] {
        &self.ctx.params
    }

    /// Microtuning: each key's pitch in semitones, or None for equal temperament.
    pub fn set_tuning(&mut self, pitches: Option<&[f64]>) {
        let equal = equal_table();
        for k in 0..KEYS {
            let v = match pitches {
                Some(p) if p.len() == KEYS => p[k],
                _ => f64::NAN,
            };
            self.ctx.tuning[k] = if v.is_finite() { v.clamp(-36.0, 160.0) as f32 } else { equal[k] };
        }
    }

    pub fn voice_cap(&self) -> usize {
        self.ctx.voice_cap
    }

    pub fn set_voice_cap(&mut self, n: usize) {
        let lower = n > 0 && (self.ctx.voice_cap == 0 || n < self.ctx.voice_cap);
        self.ctx.voice_cap = n;
        if lower {
            self.alloc.shrink(&self.ctx);
        }
    }

    /// Oscillator `o`'s recorded sound for the Sample type (None for none); returns the one it replaces.
    pub fn set_sample(&mut self, o: usize, data: Option<Arc<[f32]>>) -> Option<Arc<[f32]>> {
        if o >= OSC_COUNT {
            return data;
        }
        std::mem::replace(&mut self.ctx.samples[o], data.filter(|d| d.len() > 1))
    }

    pub fn set_table(&mut self, index: usize, data: Arc<[f32]>) {
        // A short table would be read past its end; keep the slot's current one instead.
        if index < self.ctx.tables.len() && data.len() >= TABLE_LENGTH {
            self.ctx.tables[index] = data;
            self.loaded[index] = true;
        }
    }

    /// The voice allocation invariants, as a list of what is broken (empty when they all hold).
    /// `sends` also checks that no pool voice mixes FX Sends, which only holds while they stay put.
    pub fn check_allocation(&self, sends: bool) -> Vec<String> {
        self.alloc.check(&self.ctx, sends)
    }

    pub fn has_table(&self, index: usize) -> bool {
        self.loaded.get(index).copied().unwrap_or(false)
    }

    pub fn set_param(&mut self, index: usize, value: f64) {
        let Some(def) = PARAMS.get(index) else { return };
        let v = sanitize(def, value);
        self.base[index] = v as f32;
        if self.morph_on && !self.morph_keep[index] {
            let b = self.morph_to[index] as f64;
            self.apply(index, morph_value(def, self.base[index] as f64, b, self.morph_at));
        } else {
            self.apply(index, v);
        }
        if index == P.morph_amount || index == P.morph_src {
            self.morph_dirty = true;
        }
    }

    /// Puts a setting into what the synth plays, with what changing it does.
    fn apply(&mut self, index: usize, value: f64) {
        let def = &PARAMS[index];
        let v = value as f32;
        let prev = self.ctx.params[index];
        if prev == v {
            return;
        }
        self.ctx.params[index] = v;
        self.ctx.norm[index] = to_norm(def, v as f64) as f32;
        if def.id.starts_with("mod") {
            self.update_slots();
        }
        if index == P.arp.mode && prev != v {
            if v as usize == arp_mode::OFF {
                let mut h = Host { ctx: &mut self.ctx, alloc: &mut self.alloc, source: Source::Arp, chain: None };
                self.arp.clear(&mut h);
            } else if prev as usize == arp_mode::OFF {
                let m = self.arped_parts();
                self.hand_over_direct(m);
            }
        }
        if index == P.voice_count && v < prev {
            self.alloc.shrink(&self.ctx);
        }
        if index == P.arp.latch && v < 0.5 {
            self.arp.unlatch();
        }
        for q in 0..PART_COUNT {
            let pp = &P.part[q];
            if index == pp.latch && v < 0.5 {
                self.part_arps[q].unlatch();
            }
            if index == pp.arp && prev != v {
                if prev as f64 == PART_ARP_OWN {
                    let mut h = Host { ctx: &mut self.ctx, alloc: &mut self.alloc, source: Source::Part(q), chain: None };
                    self.part_arps[q].clear(&mut h);
                }
                let was_shared = prev as f64 == PART_ARP_SHARED && self.ctx.params[P.arp.mode] as usize != arp_mode::OFF;
                if part_source(&self.ctx.params, q) != Source::Direct {
                    self.hand_over_direct(1 << q);
                } else if was_shared {
                    self.alloc.drop_parts(&mut self.ctx, 1 << q);
                }
            }
        }
        if (index == P.voice_mode || P.part.iter().any(|pp| pp.voice == index)) && prev != v {
            self.all_notes_off(true);
        }
    }

    pub fn set_all(&mut self, values: &[f32]) {
        self.all_notes_off(true);
        for i in 0..PARAM_COUNT.min(values.len()) {
            let def = &PARAMS[i];
            self.ctx.params[i] = sanitize(def, values[i] as f64) as f32;
            self.base[i] = self.ctx.params[i];
            self.ctx.norm[i] = to_norm(def, self.ctx.params[i] as f64) as f32;
        }
        self.update_slots();
        self.morph_dirty = true;
        self.update_morph();
    }

    /// The sound to morph into (every setting, as for set_all), or None for none: see setMorph in
    /// src/dsp/synth.ts.
    pub fn set_morph(&mut self, values: Option<&[f32]>) {
        self.morph_on = values.is_some();
        if let Some(values) = values {
            for i in 0..PARAM_COUNT {
                self.morph_to[i] = if i < values.len() { sanitize(&PARAMS[i], values[i] as f64) as f32 } else { self.base[i] };
            }
        }
        self.morph_dirty = true;
        self.update_morph();
    }

    /// How far into the morph target the settings are now (0 without one).
    pub fn morph(&self) -> f64 {
        if self.morph_on {
            self.morph_at
        } else {
            0.0
        }
    }

    /// Brings the blend up to date now rather than at the next block (`morph` then says where it
    /// will play), as a new engine does before anything has rendered.
    pub fn refresh_morph(&mut self) {
        if self.morph_on || self.morph_dirty {
            self.update_morph();
        }
    }

    /// What Morph By adds to the Morph knob.
    fn morph_control(&self) -> f64 {
        match self.base[P.morph_src] as usize {
            1 => self.ctx.mod_wheel,
            s @ 2..=5 => self.base[P.macros[s - 2]] as f64,
            6 => self.ctx.xy[0] as f64,
            7 => self.ctx.xy[1] as f64,
            8 => self.ctx.aux,
            _ => 0.0,
        }
    }

    /// Blends the settings again if the morph moved or something it blends changed.
    fn update_morph(&mut self) {
        let at = if self.morph_on { (self.base[P.morph_amount] as f64 + self.morph_control()).clamp(0.0, 1.0) } else { 0.0 };
        if at == self.morph_at && !self.morph_dirty {
            return;
        }
        self.morph_at = at;
        self.morph_dirty = false;
        for i in 0..PARAM_COUNT {
            if self.morph_keep[i] {
                continue;
            }
            let a = self.base[i] as f64;
            let v = if self.morph_on { morph_value(&PARAMS[i], a, self.morph_to[i] as f64, at) } else { a };
            self.apply(i, v);
        }
    }

    fn update_slots(&mut self) {
        let p = &self.ctx.params;
        let mut n = 0;
        self.ctx.noise_modulated = false;
        for s in 0..MOD_SLOTS {
            let m = &P.mods[s];
            if p[m.src] > 0.0 && p[m.dst] > 0.0 && p[m.amt] != 0.0 {
                self.ctx.slots[n] = s;
                n += 1;
                if p[m.dst] as usize == crate::generated::D.noise {
                    self.ctx.noise_modulated = true;
                }
            }
        }
        self.ctx.slot_count = n;
    }

    fn held_key(note: i32, channel: i32) -> Option<usize> {
        ((0..=127).contains(&note) && (0..=16).contains(&channel)).then_some((channel * 128 + note) as usize)
    }

    /// `channel` is the MIDI channel (1–16); 0 means it didn't come from MIDI. With scale and
    /// chord keys a key can play other notes than its own: what it plays is kept from when it
    /// was pressed, and a note two held keys play lasts until both are let go.
    pub fn note_on(&mut self, note: i32, velocity: f64, channel: i32) {
        if velocity <= 0.0 {
            self.note_off(note, channel);
            return;
        }
        // As noteOn in synth.ts: start the note under the blend the morph has moved to.
        if self.morph_on || self.morph_dirty {
            self.update_morph();
        }
        let Some(k) = Self::held_key(note, channel) else { return self.key_on(note, velocity, channel) };
        let p = &self.ctx.params;
        let mut out = [0; MAX_CHORD];
        let n = key_notes(note, p[P.key_root] as i32, p[P.key_scale] as i32, p[P.key_chord] as i32, &mut out);
        // Pressed again without being let go: what it played before, and doesn't now, ends.
        for i in 0..self.key_count[k] as usize {
            let m = self.key_plays[k][i];
            let r = (channel * 128 + m) as usize;
            if self.note_refs[r] > 0 {
                self.note_refs[r] -= 1;
                if self.note_refs[r] == 0 && !out[..n].contains(&m) {
                    self.key_off(m, channel);
                }
            }
        }
        self.key_count[k] = n as u8;
        for &m in &out[..n] {
            self.key_played[k] |= 1u128 << m;
        }
        self.key_plays[k] = out;
        for &m in &out[..n] {
            self.note_refs[(channel * 128 + m) as usize] += 1;
            self.key_on(m, velocity, channel);
        }
    }

    pub fn note_off(&mut self, note: i32, channel: i32) {
        let Some(k) = Self::held_key(note, channel) else { return self.key_off(note, channel) };
        let n = self.key_count[k] as usize;
        // A key that isn't held (a panic let it go, say) is passed on as it is, unless a key pressed
        // since then plays its note.
        if n == 0 {
            if self.note_refs[k] == 0 {
                self.key_off(note, channel);
            }
            return;
        }
        self.key_count[k] = 0;
        let plays = self.key_plays[k];
        for &m in &plays[..n] {
            let r = (channel * 128 + m) as usize;
            if self.note_refs[r] > 0 {
                self.note_refs[r] -= 1;
                if self.note_refs[r] == 0 {
                    self.key_off(m, channel);
                }
            }
        }
    }

    /// The notes a key plays: those it was pressed with while held, else just itself.
    fn key_notes_of(&self, note: i32, channel: i32) -> ([i32; MAX_CHORD], usize) {
        match Self::held_key(note, channel) {
            Some(k) if self.key_count[k] > 0 => (self.key_plays[k], self.key_count[k] as usize),
            _ => ([note; MAX_CHORD], 1),
        }
    }

    fn key_on(&mut self, note: i32, velocity: f64, channel: i32) {
        let k = channel * 128 + note;
        self.sustained.retain(|&x| x != k);
        // A fresh press starts without the last one's expression.
        if (0..self.ctx.key_expr.len() as i32).contains(&k) {
            self.ctx.key_expr[k as usize] = [f64::NAN; 3];
        }
        let latch = self.ctx.params[P.arp.latch] > 0.5;
        if part_mask(&self.ctx, note, Source::Arp, channel) != 0 {
            self.arp.key_down(note, velocity, latch, channel);
        }
        for q in 0..PART_COUNT {
            if part_source(&self.ctx.params, q) == Source::Part(q) && part_mask(&self.ctx, note, Source::Part(q), channel) != 0 {
                let latch = self.ctx.params[P.part[q].latch] > 0.5;
                self.part_arps[q].key_down(note, velocity, latch, channel);
            }
        }
        play(&mut self.ctx, &mut self.alloc, note, velocity, Source::Direct, channel, note);
    }

    fn arped_parts(&self) -> u32 {
        let mut m = 0;
        for q in 0..PART_COUNT {
            if part_source(&self.ctx.params, q) == Source::Arp {
                m |= 1 << q;
            }
        }
        m
    }

    fn key_off(&mut self, note: i32, channel: i32) {
        if self.sustain {
            let k = channel * 128 + note;
            if !self.sustained.contains(&k) {
                self.sustained.push(k);
            }
            return;
        }
        self.release(note, channel);
    }

    fn release(&mut self, note: i32, channel: i32) {
        self.arp.key_up(note, self.ctx.params[P.arp.latch] > 0.5, channel);
        for q in 0..PART_COUNT {
            self.part_arps[q].key_up(note, self.ctx.params[P.part[q].latch] > 0.5, channel);
        }
        self.alloc.stop(&mut self.ctx, note, channel, Some(Source::Direct));
        // The key's expression stays while anything can still play it: a voice or stack entry,
        // or an arp that keeps the key (latched) for its next steps.
        if !self.alloc.sounding(note, channel) && !self.arp.holds(note, channel) && !self.part_arps.iter().any(|a| a.holds(note, channel)) {
            let k = channel * 128 + note;
            if (0..self.ctx.key_expr.len() as i32).contains(&k) {
                self.ctx.key_expr[k as usize] = [f64::NAN; 3];
            }
        }
    }

    /// Stops a note at once, whatever state it's in (a plugin host's choke): held, kept by the
    /// sustain pedal, in the arps, or ringing out after its release. Other notes play on. (The web
    /// app has nothing that sends this.)
    ///
    /// With scale and chord keys, that is what the key played when it was pressed (held, or let go
    /// and still sounding), less any note another held key plays too: that one carries on.
    pub fn choke(&mut self, note: i32, channel: i32) {
        let Some(k) = Self::held_key(note, channel) else { return self.choke_note(note, channel) };
        let held = self.key_count[k] as usize;
        let played = self.key_played[k];
        if played == 0 {
            if self.note_refs[k] == 0 {
                self.choke_note(note, channel);
            }
            return;
        }
        // While held, the key gives up its own claim on what it plays.
        let plays = self.key_plays[k];
        for &m in &plays[..held] {
            let r = (channel * 128 + m) as usize;
            self.note_refs[r] = self.note_refs[r].saturating_sub(1);
        }
        self.key_count[k] = 0;
        self.key_played[k] = 0;
        // Everything it played since it was last choked (pressed again with the chord changed, the
        // pedal can still be keeping an earlier note), less what another held key plays.
        for m in 0..128 {
            if played & (1u128 << m) != 0 && self.note_refs[(channel * 128 + m) as usize] == 0 {
                self.choke_note(m, channel);
            }
        }
    }

    fn choke_note(&mut self, note: i32, channel: i32) {
        let k = channel * 128 + note;
        self.sustained.retain(|&x| x != k);
        // Out of the arps even when latched, ratchets still to come included: a choke is not a
        // key being let go.
        self.arp.forget_key(note, channel);
        for q in 0..PART_COUNT {
            self.part_arps[q].forget_key(note, channel);
        }
        // What the key sounds is found by the key a voice or mono entry plays for, not its pitch (an
        // arp step can transpose it). A note another key's arp also lands on carries on for that key.
        let (arp, part_arps) = (&self.arp, &self.part_arps);
        let heir = |source: Source, n: i32| match source {
            Source::Direct => None,
            Source::Arp => arp.source_of(n, channel),
            Source::Part(q) => part_arps[q].source_of(n, channel),
        };
        self.alloc.stack.retain_mut(|h| {
            if h.key != note || h.channel != channel {
                return true;
            }
            heir(h.source, h.note).map(|key| h.key = key).is_some()
        });
        // A mono voice falls back to what its lane still holds before anything is stopped.
        self.alloc.sync_all(&mut self.ctx);
        for v in self.alloc.voices.iter_mut() {
            if !v.active || v.key != note || v.channel != channel {
                continue;
            }
            match heir(v.source, v.note) {
                Some(key) if v.gate => {
                    // Carries on for that key, with its expression.
                    v.key = key;
                    prime(&self.ctx, v, channel, key);
                }
                _ => v.kill(),
            }
        }
        if (0..self.ctx.key_expr.len() as i32).contains(&k) {
            self.ctx.key_expr[k as usize] = [f64::NAN; 3];
        }
    }

    pub fn set_sustain(&mut self, on: bool) {
        self.sustain = on;
        if !on {
            let keys = std::mem::take(&mut self.sustained);
            for &k in &keys {
                self.release(k % 128, k / 128);
            }
            self.sustained = keys;
            self.sustained.clear();
        }
    }

    fn hand_over_direct(&mut self, mask: u32) {
        let mut held = std::mem::take(&mut self.held);
        self.alloc.held_direct(&mut held);
        self.alloc.drop_parts(&mut self.ctx, mask);
        for h in &held {
            for q in 0..PART_COUNT {
                if mask & h.part_mask & (1 << q) == 0 {
                    continue;
                }
                let src = part_source(&self.ctx.params, q);
                // Only a key the part would take from its arp now (its range, channel and mute as they are).
                if src == Source::Direct || part_mask(&self.ctx, h.note, src, h.channel) & (1 << q) == 0 {
                    continue;
                }
                match src {
                    Source::Arp => {
                        self.arp.key_down(h.note, h.velocity, self.ctx.params[P.arp.latch] > 0.5, h.channel);
                        self.alloc.join_shared(&mut self.ctx, h.note, h.channel, q);
                    }
                    Source::Part(_) => {
                        let latch = self.ctx.params[P.part[q].latch] > 0.5;
                        self.part_arps[q].key_down(h.note, h.velocity, latch, h.channel);
                    }
                    Source::Direct => {}
                }
            }
        }
        self.held = held;
    }

    pub fn all_notes_off(&mut self, hard: bool) {
        self.key_count.fill(0);
        self.key_played.fill(0);
        self.note_refs.fill(0);
        {
            let mut h = Host { ctx: &mut self.ctx, alloc: &mut self.alloc, source: Source::Arp, chain: None };
            self.arp.clear(&mut h);
        }
        for q in 0..PART_COUNT {
            let mut h = Host { ctx: &mut self.ctx, alloc: &mut self.alloc, source: Source::Part(q), chain: None };
            self.part_arps[q].clear(&mut h);
        }
        self.sustained.clear();
        self.alloc.clear(hard);
    }

    pub fn active_voices(&self) -> usize {
        self.alloc.voices.iter().filter(|v| v.active).count()
    }

    /// Expressive MIDI: kind 0 = pitch offset (semitones), 1 = pressure, 2 = slide; `note` -1 for
    /// the whole channel.
    pub fn expression(&mut self, kind: usize, channel: i32, value: f64, note: i32) {
        if !(1..=16).contains(&channel) || !value.is_finite() || kind > 2 {
            return;
        }
        let v = if kind == 0 { value.clamp(-96.0, 96.0) } else { value.clamp(0.0, 1.0) };
        // A key's own expression goes to every note it plays (scale and chord keys).
        let (plays, n) = if note < 0 { ([note; MAX_CHORD], 1) } else { self.key_notes_of(note, channel) };
        for &m in &plays[..n] {
            self.express(kind, channel, v, m);
        }
    }

    fn express(&mut self, kind: usize, channel: i32, v: f64, note: i32) {
        if note < 0 {
            // A channel-wide value replaces the per-note ones on its channel (they drive the same value).
            self.ctx.chan_expr[channel as usize][kind] = v;
            let base = channel as usize * 128;
            for e in &mut self.ctx.key_expr[base..base + 128] {
                e[kind] = f64::NAN;
            }
        } else {
            // Remembered for the key: voices an arp starts on it later, and a mono or legato
            // voice coming back to it, take it too.
            let k = channel * 128 + note;
            if (0..self.ctx.key_expr.len() as i32).contains(&k) {
                self.ctx.key_expr[k as usize][kind] = v;
            }
        }
        for voice in self.alloc.voices.iter_mut() {
            // A note follows its key, whatever pitch an arp step moved it to.
            if !voice.active || voice.channel != channel || (note >= 0 && voice.key != note) {
                continue;
            }
            match kind {
                0 => voice.expr_bend = v,
                1 => voice.expr_pressure = v,
                _ => voice.expr_slide = v,
            }
        }
    }

    pub fn reset_expression(&mut self) {
        self.ctx.chan_expr = [[0.0; 3]; 17];
        for v in self.alloc.voices.iter_mut() {
            v.expr_bend = 0.0;
            v.expr_pressure = 0.0;
            v.expr_slide = 0.0;
        }
        self.ctx.key_expr.fill([f64::NAN; 3]);
    }

    /// Plays at an outside clock's tempo, which needn't be a whole number (the tempo knob is) nor in
    /// the knob's 40–240 range: see setTempo in src/dsp/synth.ts. A later change of the knob
    /// replaces it.
    pub fn set_tempo(&mut self, bpm: f64) {
        if !bpm.is_finite() {
            return;
        }
        let d = &PARAMS[P.tempo];
        let v = bpm.clamp(CLOCK_TEMPO_MIN, CLOCK_TEMPO_MAX);
        self.ctx.params[P.tempo] = v as f32;
        self.ctx.norm[P.tempo] = to_norm(d, v) as f32;
    }

    pub fn set_mod_wheel(&mut self, v: f64) {
        self.ctx.mod_wheel = v;
    }
    pub fn set_bend(&mut self, v: f64) {
        self.ctx.bend = v;
    }
    pub fn set_pressure(&mut self, v: f64) {
        self.ctx.pressure = v;
    }
    pub fn set_aux(&mut self, v: f64) {
        self.ctx.aux = v;
    }
    pub fn set_xy(&mut self, i: usize, v: f64) {
        if i < 4 {
            self.ctx.xy[i] = v as f32;
        }
    }

    fn fill_part_arp(&mut self, q: usize) {
        let p = &self.ctx.params;
        let pp = &P.part[q];
        let Some(pat) = PATTERNS.get(p[pp.pat] as usize) else { return };
        let a = &mut self.part_arp_settings[q];
        a.mode = pat.mode;
        a.tempo = p[P.tempo] as f64;
        a.octaves = p[pp.octaves] as usize;
        a.latch = p[pp.latch] > 0.5;
        a.beats = if p[pp.rate] > 0.0 { DIVISION_BEATS[p[pp.rate] as usize - 1] } else { pat.beats };
        a.gate = pat.gate;
        a.swing = pat.swing;
        a.steps = pat.steps;
        if self.part_pat[q] == p[pp.pat] as i32 {
            return;
        }
        self.part_pat[q] = p[pp.pat] as i32;
        let srcs: [(&mut [f32; ARP_STEPS], &[f64], f32); 7] = [
            (&mut a.step_on, pat.on, 0.0),
            (&mut a.step_transpose, pat.tr, 0.0),
            (&mut a.step_velocity, pat.vel, 1.0),
            (&mut a.step_gate, pat.step_gate, 1.0),
            (&mut a.step_prob, pat.prob, 1.0),
            (&mut a.step_ratchet, pat.rat, 1.0),
            (&mut a.step_tie, pat.tie, 0.0),
        ];
        for (dst, src, rest) in srcs {
            for i in 0..ARP_STEPS {
                dst[i] = if i < pat.steps { src[i] as f32 } else { rest };
            }
        }
    }

    /// Renders n samples into out (overwriting them); with dry buffers, the share of each part
    /// outside its FX Send goes there instead.
    /// Where a running clock (the host's transport) is, in beats, or None when none is running.
    /// It moves on by itself at the tempo; the arpeggiators follow its grid.
    pub fn set_transport(&mut self, beat: Option<f64>) {
        self.beat = match beat {
            Some(b) if b.is_finite() && b >= 0.0 => b,
            _ => -1.0,
        };
    }

    pub fn transport(&self) -> Option<f64> {
        (self.beat >= 0.0).then_some(self.beat)
    }

    pub fn process(&mut self, out_l: &mut [f32], out_r: &mut [f32], n: usize, mut dry: Option<(&mut [f32], &mut [f32])>) {
        if self.morph_on || self.morph_dirty {
            self.update_morph();
        }
        out_l[..n].fill(0.0);
        out_r[..n].fill(0.0);
        if let Some((dl, dr)) = dry.as_mut() {
            dl[..n].fill(0.0);
            dr[..n].fill(0.0);
        }
        fill_arp(&self.ctx.params, &mut self.chain, &mut self.arp_settings);
        for q in 0..PART_COUNT {
            if part_source(&self.ctx.params, q) == Source::Part(q) {
                self.fill_part_arp(q);
            }
        }
        let sr = self.ctx.sr;
        let bps = self.ctx.params[P.tempo] as f64 / 60.0 / sr;
        let mut off = 0;
        while off < n {
            let len = BLOCK.min(n - off);
            let dt = len as f64 / sr;
            let grid = if self.beat >= 0.0 { self.beat + off as f64 * bps } else { -1.0 };
            self.arp_settings.grid = grid;
            for q in 0..PART_COUNT {
                self.part_arp_settings[q].grid = grid;
            }
            {
                let mut h = Host { ctx: &mut self.ctx, alloc: &mut self.alloc, source: Source::Arp, chain: Some(&mut self.chain) };
                self.arp.process(len as f64, sr, &mut self.arp_settings, &mut h);
            }
            for q in 0..PART_COUNT {
                if part_source(&self.ctx.params, q) == Source::Part(q) {
                    let mut h = Host { ctx: &mut self.ctx, alloc: &mut self.alloc, source: Source::Part(q), chain: None };
                    self.part_arps[q].process(len as f64, sr, &mut self.part_arp_settings[q], &mut h);
                }
            }
            for l in 0..LFO_COUNT {
                let lp = &P.lfo[l];
                let p = &self.ctx.params;
                self.ctx.free_lfo[l] = self.free_lfos[l].value(p[lp.shape] as f64, p, lp, false) as f32;
                let beats = sync_beats(p[lp.sync] as f64);
                let rate = if beats > 0.0 { p[P.tempo] as f64 / 60.0 / beats } else { p[lp.rate] as f64 };
                self.free_lfos[l].advance(dt, rate, false, &mut self.ctx.rng);
            }
            for v in self.alloc.voices.iter_mut() {
                if v.active {
                    let d = dry.as_mut().map(|(a, b)| (&mut **a, &mut **b));
                    v.render(&mut self.ctx, out_l, out_r, off, len, d);
                }
            }
            off += BLOCK;
        }
        if self.beat >= 0.0 {
            self.beat += n as f64 * bps;
        }
        for i in 0..n {
            out_l[i] = (out_l[i] as f64 * OUTPUT_GAIN) as f32;
            out_r[i] = (out_r[i] as f64 * OUTPUT_GAIN) as f32;
        }
        if let Some((dl, dr)) = dry.as_mut() {
            for i in 0..n {
                dl[i] = (dl[i] as f64 * OUTPUT_GAIN) as f32;
                dr[i] = (dr[i] as f64 * OUTPUT_GAIN) as f32;
            }
        }
    }

    /// The voice started most recently that is still sounding.
    pub fn newest(&self) -> Option<&Voice> {
        self.alloc.voices.iter().filter(|v| v.active).max_by_key(|v| v.started)
    }

    #[doc(hidden)]
    pub fn _prime(&mut self, i: usize, channel: i32, note: i32) {
        let v = &mut self.alloc.voices[i];
        prime(&self.ctx, v, channel, note);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_note_starts_under_the_voice_mode_the_morph_just_moved_to() {
        // As in test/morph.test.ts: Poly into Mono, the morph moved and a note played before the
        // next block. The note mustn't start in Poly and be cut off when the block applies Mono.
        let mut s = Synth::new(48_000.0, Rng::new(1));
        let mut to = crate::params::default_values();
        to[P.voice_mode] = 1.0;
        s.set_morph(Some(&to));
        let (mut l, mut r) = (vec![0f32; BLOCK], vec![0f32; BLOCK]);
        s.process(&mut l, &mut r, BLOCK, None);
        s.set_param(P.morph_amount, 1.0);
        s.note_on(60, 1.0, 0);
        s.process(&mut l, &mut r, BLOCK, None);
        assert_eq!(s.params()[P.voice_mode], 1.0);
        assert_eq!(s.active_voices(), 1);
    }

    #[test]
    fn a_short_wavetable_leaves_the_slot_as_it_was() {
        let mut s = Synth::new(48_000.0, Rng::new(1));
        let had = s.has_table(0);
        s.set_table(0, Arc::from(Vec::<f32>::new()));
        assert_eq!(s.has_table(0), had);
        s.note_on(60, 1.0, 0);
        let (mut l, mut r) = (vec![0f32; BLOCK], vec![0f32; BLOCK]);
        s.process(&mut l, &mut r, BLOCK, None);
        assert!(l.iter().chain(&r).all(|x| x.is_finite()));
    }

    #[test]
    fn slot_values_match_what_the_voice_adds() {
        use crate::generated::{src, MOD_SLOTS};
        use crate::voice::slot_values;
        let mut s = Synth::new(48_000.0, Rng::new(1));
        let dst = crate::generated::D.filter[0].cutoff as f64;
        s.set_param(P.mods[0].src, src::VELOCITY as f64);
        s.set_param(P.mods[0].dst, dst);
        s.set_param(P.mods[0].amt, 0.5);
        s.set_param(P.mods[1].src, src::CONSTANT as f64);
        s.set_param(P.mods[1].dst, dst);
        s.set_param(P.mods[1].amt, -0.25);
        s.set_param(P.mods[1].via, src::VELOCITY as f64);
        s.note_on(60, 0.8, 0);
        let (mut l, mut r) = (vec![0f32; BLOCK], vec![0f32; BLOCK]);
        s.process(&mut l, &mut r, BLOCK, None);
        let mut out = [1.0; MOD_SLOTS];
        slot_values(s.params(), s.newest().map(|v| &v.src), &mut out);
        assert!((out[0] - 0.4).abs() < 1e-6 && (out[1] + 0.2).abs() < 1e-6, "{out:?}");
        assert!(out[2..].iter().all(|&x| x == 0.0));
        slot_values(s.params(), None, &mut out);
        assert!(out.iter().all(|&x| x == 0.0));
    }

    #[test]
    fn a_note_keeps_its_lane_values_when_adopted_or_fallen_back_to() {
        let lanes = |s: &Synth| s.alloc.voices.iter().find(|v| v.gate).map(|v| v.lane).unwrap();
        // Mono: an arp note with a step's lanes, then a note played straight over it.
        let mut s = Synth::new(48_000.0, Rng::new(1));
        s.set_param(P.voice_mode, 1.0);
        s.ctx.next_lane = [0.8, -0.5];
        s.alloc.play(&mut s.ctx, 72, 1.0, Source::Arp, 0, 72, 1);
        s.ctx.next_lane = [0.0; STEP_LANES];
        assert_eq!(lanes(&s), [0.8, -0.5]);
        s.alloc.play(&mut s.ctx, 60, 1.0, Source::Direct, 0, 60, 1);
        assert_eq!(lanes(&s), [0.0, 0.0]);
        // Letting go of it falls back to the arp note, with its lanes; a tie for another key keeps them.
        s.alloc.stop(&mut s.ctx, 60, 0, Some(Source::Direct));
        assert_eq!(lanes(&s), [0.8, -0.5]);
        s.alloc.adopt(&mut s.ctx, 72, 0, Source::Arp, 60);
        assert_eq!(lanes(&s), [0.8, -0.5]);
        // Poly: adopting keeps them too.
        let mut p = Synth::new(48_000.0, Rng::new(1));
        p.ctx.next_lane = [0.3, 0.0];
        p.alloc.play(&mut p.ctx, 72, 1.0, Source::Arp, 0, 72, 1);
        p.ctx.next_lane = [0.0; STEP_LANES];
        p.alloc.adopt(&mut p.ctx, 72, 0, Source::Arp, 60);
        assert_eq!(lanes(&p), [0.3, 0.0]);
    }

    #[test]
    fn a_part_joining_an_arp_note_on_its_own_voice_gets_its_lanes() {
        // Part B on another FX Send (a pool voice of its own), then on a mono lane of its own.
        for (param, value) in [(P.part[1].fx, 0.0), (P.part[1].voice, 2.0)] {
            let mut s = Synth::new(48_000.0, Rng::new(1));
            s.set_param(param, value);
            s.ctx.next_lane = [0.8, -0.5];
            s.alloc.play(&mut s.ctx, 60, 1.0, Source::Arp, 0, 60, 1);
            s.ctx.next_lane = [0.0; STEP_LANES];
            s.alloc.join_shared(&mut s.ctx, 60, 0, 1);
            let lanes: Vec<_> = s.alloc.voices.iter().filter(|v| v.gate).map(|v| v.lane).collect();
            assert_eq!(lanes, [[0.8, -0.5]; 2]);
        }
    }

    fn sounding(s: &Synth) -> Vec<i32> {
        let mut v: Vec<i32> = s.alloc.voices.iter().filter(|v| v.active).map(|v| v.note).collect();
        v.sort();
        v
    }

    #[test]
    fn a_choke_stops_what_its_key_plays_through_the_arp() {
        let (mut l, mut r) = (vec![0f32; BLOCK], vec![0f32; BLOCK]);
        // A step transposes the key: its voice plays another note.
        let mut s = Synth::new(48_000.0, Rng::new(1));
        s.set_param(P.arp.mode, arp_mode::UP as f64);
        s.set_param(P.arp.steps, 1.0);
        s.set_param(P.arp.step[0].tr, 12.0);
        s.note_on(60, 1.0, 2);
        s.process(&mut l, &mut r, BLOCK, None);
        assert_eq!(sounding(&s), [72]);
        s.choke(60, 2);
        assert!(sounding(&s).is_empty());
        // Two keys land on one note: choking either leaves it to the other.
        for (first, second) in [(60, 72), (72, 60)] {
            let mut s = Synth::new(48_000.0, Rng::new(1));
            s.set_param(P.arp.mode, arp_mode::CHORD as f64);
            s.set_param(P.arp.octaves, 2.0);
            s.set_param(P.arp.steps, 1.0);
            s.note_on(60, 1.0, 2);
            s.note_on(72, 1.0, 2);
            s.process(&mut l, &mut r, BLOCK, None);
            assert_eq!(sounding(&s), [60, 72, 84]);
            s.choke(first, 2);
            assert_eq!(sounding(&s), if first == 60 { [72, 84] } else { [60, 72] });
            s.choke(second, 2);
            assert!(sounding(&s).is_empty());
        }
    }

    #[test]
    fn a_choke_stops_what_a_scale_key_played() {
        let (mut l, mut r) = (vec![0f32; BLOCK], vec![0f32; BLOCK]);
        let keys = |chord: f64| {
            let mut s = Synth::new(48_000.0, Rng::new(1));
            s.set_param(P.key_scale, 1.0); // C major
            s.set_param(P.key_chord, chord);
            s
        };
        let mut uniq = |s: &mut Synth| {
            s.process(&mut l, &mut r, BLOCK, None);
            let mut v = sounding(s);
            v.dedup();
            v
        };
        // Let go under the pedal, a key's mapped note still sounds: a choke of the key stops it.
        let mut s = keys(0.0);
        s.set_sustain(true);
        s.note_on(61, 1.0, 1);
        s.note_off(61, 1);
        assert_eq!(uniq(&mut s), [60]);
        s.choke(61, 1);
        assert!(uniq(&mut s).is_empty());
        // Triads sharing notes: choking one key leaves the notes the other still plays.
        let mut s = keys(3.0);
        s.note_on(60, 1.0, 1);
        s.note_on(64, 1.0, 1);
        assert_eq!(uniq(&mut s), [60, 64, 67, 71]);
        s.choke(60, 1);
        assert_eq!(uniq(&mut s), [64, 67, 71]);
        s.choke(64, 1);
        assert!(uniq(&mut s).is_empty());
        // Pressed again after the key changed, under the pedal: a choke stops the earlier note too.
        let mut s = keys(0.0);
        s.set_sustain(true);
        s.note_on(61, 1.0, 1);
        s.note_off(61, 1);
        s.set_param(P.key_root, 2.0); // D major: 61 plays C♯
        s.note_on(61, 1.0, 1);
        assert_eq!(uniq(&mut s), [60, 61]);
        s.choke(61, 1);
        assert!(uniq(&mut s).is_empty());
    }

    #[test]
    fn letting_go_of_a_key_from_before_a_panic_leaves_a_newer_keys_note() {
        let (mut l, mut r) = (vec![0f32; BLOCK], vec![0f32; BLOCK]);
        let mut s = Synth::new(48_000.0, Rng::new(1));
        s.set_param(P.key_scale, 1.0); // C major: C# plays C
        s.note_on(60, 1.0, 1);
        s.all_notes_off(true);
        s.note_on(61, 1.0, 1);
        s.note_off(60, 1);
        s.process(&mut l, &mut r, BLOCK, None);
        let gated: Vec<i32> = s.alloc.voices.iter().filter(|v| v.gate).map(|v| v.note).collect();
        assert_eq!(gated, [60]);
        s.note_off(61, 1);
        s.process(&mut l, &mut r, BLOCK, None);
        assert!(s.alloc.voices.iter().all(|v| !v.gate));
    }

    #[test]
    fn a_tied_arp_note_is_choked_with_the_key_it_carries_on_for() {
        // Step 1 plays key 60 up an octave and ties into step 2, which plays key 72: the same pitch.
        let (mut l, mut r) = (vec![0f32; BLOCK], vec![0f32; BLOCK]);
        let mut s = Synth::new(48_000.0, Rng::new(1));
        s.set_param(P.arp.mode, arp_mode::UP as f64);
        s.set_param(P.arp.steps, 2.0);
        s.set_param(P.arp.step[0].tr, 12.0);
        s.set_param(P.arp.step[0].tie, 1.0);
        s.note_on(60, 1.0, 2);
        s.note_on(72, 1.0, 2);
        for _ in 0..(7_500 / BLOCK) {
            s.process(&mut l, &mut r, BLOCK, None); // into step 2
        }
        let keys: Vec<(i32, i32)> = s.alloc.voices.iter().filter(|v| v.gate).map(|v| (v.note, v.key)).collect();
        assert_eq!(keys, [(72, 72)]);
        s.choke(72, 2);
        assert!(sounding(&s).is_empty());
        s.note_off(60, 2);
        assert!(s.alloc.voices.iter().all(|v| !v.gate));
    }

    #[test]
    fn a_voice_takes_the_expression_of_the_key_it_now_plays_for() {
        let (mut l, mut r) = (vec![0f32; BLOCK], vec![0f32; BLOCK]);
        let gated = |s: &Synth, note: i32| s.alloc.voices.iter().position(|v| v.gate && v.note == note).unwrap();
        // A tied arp note carries on for key 72.
        let mut s = Synth::new(48_000.0, Rng::new(1));
        s.set_param(P.arp.mode, arp_mode::UP as f64);
        s.set_param(P.arp.steps, 2.0);
        s.set_param(P.arp.step[0].tr, 12.0);
        s.set_param(P.arp.step[0].tie, 1.0);
        s.note_on(60, 1.0, 2);
        s.note_on(72, 1.0, 2);
        s.expression(0, 2, 2.0, 60);
        s.expression(0, 2, -3.0, 72);
        s.expression(1, 2, 0.6, 72);
        for _ in 0..(7_500 / BLOCK) {
            s.process(&mut l, &mut r, BLOCK, None);
        }
        let v = &s.alloc.voices[gated(&s, 72)];
        assert_eq!((v.key, v.expr_bend, v.expr_pressure), (72, -3.0, 0.6));
        // A choke leaves a shared note to the other key.
        let mut s = Synth::new(48_000.0, Rng::new(1));
        s.set_param(P.arp.mode, arp_mode::CHORD as f64);
        s.set_param(P.arp.octaves, 2.0);
        s.set_param(P.arp.steps, 1.0);
        s.note_on(60, 1.0, 2);
        s.note_on(72, 1.0, 2);
        s.expression(0, 2, 2.0, 60);
        s.expression(0, 2, -3.0, 72);
        s.process(&mut l, &mut r, BLOCK, None);
        let vi = gated(&s, 72);
        let (gone, left, bend) = if s.alloc.voices[vi].key == 72 { (72, 60, 2.0) } else { (60, 72, -3.0) };
        s.choke(gone, 2);
        let v = &s.alloc.voices[vi];
        assert_eq!((v.gate, v.key, v.expr_bend), (true, left, bend));
    }

    /// Global mono; part A plays keys directly, part B is arpeggiated.
    fn mono_with_arp_part() -> Synth {
        let mut s = Synth::new(48_000.0, Rng::new(1));
        s.set_param(P.osc[1].on, 1.0);
        s.set_param(P.osc[1].part, 1.0);
        s.set_param(P.part[0].arp, 0.0);
        s.set_param(P.part[1].arp, 1.0);
        s.set_param(P.arp.mode, arp_mode::UP as f64);
        s.set_param(P.voice_mode, 1.0);
        s
    }

    #[test]
    fn a_mono_voice_takes_its_top_entrys_key_source_and_expression() {
        // Key 72 played directly, and key 60's arp note transposed onto the same pitch.
        let mut s = mono_with_arp_part();
        s.expression(1, 2, 0.2, 72);
        s.expression(1, 2, 0.9, 60);
        play(&mut s.ctx, &mut s.alloc, 72, 1.0, Source::Direct, 2, 72);
        play(&mut s.ctx, &mut s.alloc, 72, 1.0, Source::Arp, 2, 60);
        let vi = s.alloc.voices.iter().position(|v| v.gate).unwrap();
        assert_eq!((s.alloc.voices[vi].key, s.alloc.voices[vi].expr_pressure), (60, 0.9));
        s.alloc.stop(&mut s.ctx, 72, 2, Some(Source::Arp));
        let v = &s.alloc.voices[vi];
        assert_eq!((v.gate, v.note, v.key, v.source, v.expr_pressure), (true, 72, 72, Source::Direct, 0.2));
        // Falling back to an arp entry makes the voice the arp's again, so a tie can hand it on.
        let mut s = mono_with_arp_part();
        play(&mut s.ctx, &mut s.alloc, 72, 1.0, Source::Arp, 2, 60);
        s.note_on(65, 1.0, 3);
        s.note_off(65, 3);
        let vi = s.alloc.voices.iter().position(|v| v.gate).unwrap();
        assert_eq!((s.alloc.voices[vi].note, s.alloc.voices[vi].source), (72, Source::Arp));
        s.expression(2, 2, 0.4, 72);
        s.alloc.adopt(&mut s.ctx, 72, 2, Source::Arp, 72);
        let v = &s.alloc.voices[vi];
        assert_eq!((v.key, v.expr_slide), (72, 0.4));
    }
}
