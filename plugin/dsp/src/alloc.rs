//! Voice allocation (src/dsp/alloc.ts): which voice plays each note.

use crate::generated::{MAX_VOICES, P, PART_COUNT, STEP_LANES};
use crate::lfo::Lfo;
use crate::rng::Rng;
use crate::voice::{key_pitch, Ctx, Source, Voice};

pub const POLY: i32 = -1;
pub const GLOBAL_MONO: i32 = PART_COUNT as i32;

#[derive(Clone, Copy, Debug)]
pub struct HeldNote {
    pub note: i32,
    pub velocity: f64,
    pub part_mask: u32,
    pub channel: i32,
    pub source: Source,
    pub group: i32,
    /// The key it plays for (see `Voice::key`).
    pub key: i32,
    /// The step sequencer's lane values it started with (see `Voice::lane`), restored when the voice falls back to it.
    pub lane: [f32; STEP_LANES],
}

/// A key held directly (see `held_direct`).
#[derive(Clone, Copy, Debug)]
pub struct Direct {
    pub note: i32,
    pub velocity: f64,
    pub channel: i32,
    pub part_mask: u32,
}

/// Gives a voice that just started (or moved to another key) its channel's expression, and the
/// key's own where it has any.
/// `key` is the key it plays for: an arp note a step transposed follows the key it comes from.
pub fn prime(ctx: &Ctx, v: &mut Voice, channel: i32, key: i32) {
    let e = &ctx.chan_expr[if (1..=16).contains(&channel) { channel as usize } else { 0 }];
    v.expr_bend = e[0];
    v.expr_pressure = e[1];
    v.expr_slide = e[2];
    let k = channel * 128 + key;
    if (0..ctx.key_expr.len() as i32).contains(&k) {
        let [b, p, s] = ctx.key_expr[k as usize];
        if !b.is_nan() {
            v.expr_bend = b;
        }
        if !p.is_nan() {
            v.expr_pressure = p;
        }
        if !s.is_nan() {
            v.expr_slide = s;
        }
    }
}

pub struct Allocator {
    pub voices: Vec<Voice>,
    pub stack: Vec<HeldNote>,
    pub last_note: i32,
    lanes: [Option<usize>; PART_COUNT],
    /// Voices for the parts' dedicated mono lanes, built up front so the audio thread never
    /// allocates one. Each takes its LFOs' random draws when it first plays, as in TypeScript.
    spares: Vec<Voice>,
    order: u64,
    alternate: f64,
}

fn part_group(ctx: &Ctx, q: usize) -> i32 {
    let global = ctx.p(P.voice_mode);
    let own = ctx.p(P.part[q].voice);
    let mode = if own == 0.0 { global } else { own - 1.0 };
    if mode == 0.0 {
        return POLY;
    }
    if mode == global {
        GLOBAL_MONO
    } else {
        q as i32
    }
}

fn send(ctx: &Ctx, q: usize) -> f32 {
    ctx.params[P.part[q].fx]
}

fn send_of(ctx: &Ctx, mask: u32) -> f32 {
    for q in 0..PART_COUNT {
        if mask & (1 << q) != 0 {
            return send(ctx, q);
        }
    }
    1.0
}

fn same_send(ctx: &Ctx, a: u32, b: u32) -> bool {
    send_of(ctx, a) == send_of(ctx, b)
}

impl Allocator {
    pub fn new(ctx: &mut Ctx) -> Self {
        let mut voices = Vec::with_capacity(MAX_VOICES + PART_COUNT);
        for _ in 0..MAX_VOICES {
            voices.push(Voice::new(&mut ctx.rng));
        }
        let mut unused = Rng::new(0);
        let spares = (0..PART_COUNT).map(|_| Voice::new(&mut unused)).collect();
        Self { voices, stack: Vec::with_capacity(256), last_note: 60, lanes: [None; PART_COUNT], spares, order: 0, alternate: 1.0 }
    }

    pub fn part_group(&self, ctx: &Ctx, q: usize) -> i32 {
        part_group(ctx, q)
    }

    fn pool(&self, ctx: &Ctx) -> (usize, usize) {
        let start = if ctx.p(P.voice_mode) == 0.0 { 0 } else { 1 };
        let vc = ctx.p(P.voice_count) as usize;
        let count = if ctx.voice_cap > 0 { vc.min(ctx.voice_cap) } else { vc };
        (start, count.max(start + 1))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn play(&mut self, ctx: &mut Ctx, note: i32, velocity: f64, source: Source, channel: i32, key: i32, mask: u32) {
        if mask == 0 {
            return;
        }
        // (group, send, mask), at most PART_COUNT of them.
        let mut groups: [(i32, f32, u32); PART_COUNT] = [(0, 0.0, 0); PART_COUNT];
        let mut ng = 0;
        for q in 0..PART_COUNT {
            if mask & (1 << q) == 0 {
                continue;
            }
            let group = part_group(ctx, q);
            let s = if group == POLY { send(ctx, q) } else { 0.0 };
            if let Some(g) = groups[..ng].iter_mut().find(|g| g.0 == group && g.1 == s) {
                g.2 |= 1 << q;
            } else {
                groups[ng] = (group, s, 1 << q);
                ng += 1;
            }
        }
        self.alternate = -self.alternate;
        for &(group, _, m) in &groups[..ng] {
            if group == POLY {
                self.play_poly(ctx, note, velocity, source, channel, key, m);
            } else {
                self.play_mono(ctx, group, note, velocity, source, channel, key, m);
            }
        }
        self.last_note = note;
    }

    #[allow(clippy::too_many_arguments)]
    fn play_poly(&mut self, ctx: &mut Ctx, note: i32, velocity: f64, source: Source, channel: i32, key: i32, mask: u32) {
        let (start, end) = self.pool(ctx);
        let mut voice = None;
        for i in start..end {
            let v = &self.voices[i];
            if v.active && v.group == POLY && v.note == note && v.channel == channel && v.source == source && same_send(ctx, v.part_mask, mask) {
                voice = Some(i);
                break;
            }
        }
        if voice.is_none() {
            voice = (start..end).find(|&i| !self.voices[i].active);
        }
        let i = voice.unwrap_or_else(|| self.steal(start, end));
        let from = key_pitch(&ctx.tuning, self.last_note);
        self.order += 1;
        let (order, alt) = (self.order, self.alternate);
        let v = &mut self.voices[i];
        v.start(ctx, note, velocity, from, true, order, alt, mask);
        v.channel = channel;
        v.source = source;
        v.key = key;
        v.group = POLY;
        prime(ctx, v, channel, key);
        v.lane = ctx.next_lane;
    }

    #[allow(clippy::too_many_arguments)]
    fn play_mono(&mut self, ctx: &mut Ctx, group: i32, note: i32, velocity: f64, source: Source, channel: i32, key: i32, mask: u32) {
        let own = if group == GLOBAL_MONO { ctx.p(P.voice_mode) } else { ctx.p(P.part[group as usize].voice) - 1.0 };
        self.stack.retain(|h| !(h.group == group && h.note == note && h.channel == channel && h.source == source));
        self.stack.push(HeldNote { note, velocity, part_mask: mask, channel, source, group, key, lane: ctx.next_lane });
        let vi = self.group_voice(ctx, group);
        let mut voice_mask = mask;
        for h in &self.stack {
            if h.group == group && h.note == note && h.channel == channel {
                voice_mask |= h.part_mask;
            }
        }
        let from_last = key_pitch(&ctx.tuning, self.last_note);
        self.order += 1;
        let (order, alt) = (self.order, self.alternate);
        let v = &mut self.voices[vi];
        let legato = own == 2.0 && v.active && v.gate && v.group == group;
        let from = if v.active { v.pitch } else { from_last };
        v.start(ctx, note, velocity, from, !legato, order, alt, voice_mask);
        v.channel = channel;
        v.source = source;
        v.key = key;
        v.group = group;
        prime(ctx, v, channel, key);
        v.lane = ctx.next_lane;
    }

    fn steal(&self, start: usize, end: usize) -> usize {
        let mut best: Option<usize> = None;
        for i in start..end {
            let v = &self.voices[i];
            if !v.gate && best.map_or(true, |b| v.started < self.voices[b].started) {
                best = Some(i);
            }
        }
        if let Some(b) = best {
            return b;
        }
        let mut b = start;
        for i in start + 1..end {
            if self.voices[i].started < self.voices[b].started {
                b = i;
            }
        }
        b
    }

    /// Ends a note; `channel` -1 ends it on any channel, and no `source` ends every source's.
    pub fn stop(&mut self, ctx: &mut Ctx, note: i32, channel: i32, source: Option<Source>) {
        let same = |n: i32, c: i32| n == note && (channel < 0 || c == channel);
        for v in self.voices.iter_mut() {
            if v.gate && v.group == POLY && same(v.note, v.channel) && source.map_or(true, |s| v.source == s) {
                v.release();
            }
        }
        self.stack.retain(|h| !(same(h.note, h.channel) && source.map_or(true, |s| h.source == s)));
        self.sync_all(ctx);
    }

    /// Whether anything is sounding or held for this key (whatever pitch an arp step moved it to).
    pub fn sounding(&self, key: i32, channel: i32) -> bool {
        self.stack.iter().any(|h| h.key == key && h.channel == channel) || self.voices.iter().any(|v| v.gate && v.key == key && v.channel == channel)
    }

    /// A tied arp note carries on for another key: the voice and its stack entries play for that
    /// key now, with its expression (the note itself isn't started again).
    pub fn adopt(&mut self, ctx: &mut Ctx, note: i32, channel: i32, source: Source, key: i32) {
        for h in self.stack.iter_mut() {
            if h.note == note && h.channel == channel && h.source == source {
                h.key = key;
            }
        }
        for v in self.voices.iter_mut() {
            if v.gate && v.group == POLY && v.note == note && v.channel == channel && v.source == source && v.key != key {
                v.key = key;
                prime(ctx, v, channel, key);
            }
        }
        // A mono voice follows its lane's top entry.
        self.sync_all(ctx);
    }

    pub fn held_direct(&self, out: &mut Vec<Direct>) {
        out.clear();
        for h in &self.stack {
            if h.source == Source::Direct {
                out.push(Direct { note: h.note, velocity: h.velocity, channel: h.channel, part_mask: h.part_mask });
            }
        }
        for v in &self.voices {
            if v.gate && v.group == POLY && v.source == Source::Direct {
                out.push(Direct { note: v.note, velocity: v.velocity, channel: v.channel, part_mask: v.part_mask });
            }
        }
    }

    pub fn drop_parts(&mut self, ctx: &mut Ctx, mask: u32) {
        for h in self.stack.iter_mut() {
            if h.source == Source::Direct || h.source == Source::Arp {
                h.part_mask &= !mask;
            }
        }
        self.stack.retain(|h| h.part_mask != 0);
        self.sync_all(ctx);
        for v in self.voices.iter_mut() {
            if !v.gate || v.group != POLY || (v.source != Source::Direct && v.source != Source::Arp) {
                continue;
            }
            v.part_mask &= !mask;
            if v.part_mask == 0 {
                v.release();
            }
        }
    }

    pub fn join_shared(&mut self, ctx: &mut Ctx, note: i32, channel: i32, q: usize) {
        let bit = 1u32 << q;
        let group = part_group(ctx, q);
        let same = |s: Source, n: i32, c: i32| s == Source::Arp && n == note && c == channel;
        let (mut velocity, mut key, mut lane) = (-1.0, note, ctx.next_lane);
        for h in &self.stack {
            if same(h.source, h.note, h.channel) {
                (velocity, key, lane) = (h.velocity, h.key, h.lane);
            }
        }
        for v in &self.voices {
            if v.gate && v.group == POLY && same(v.source, v.note, v.channel) {
                (velocity, key, lane) = (v.velocity, v.key, v.lane);
            }
        }
        if velocity < 0.0 {
            return;
        }
        if group == POLY {
            let found = (0..self.voices.len()).find(|&i| {
                let x = &self.voices[i];
                x.gate && x.group == POLY && same(x.source, x.note, x.channel) && same_send(ctx, x.part_mask, bit)
            });
            if let Some(i) = found {
                self.voices[i].part_mask |= bit;
                return;
            }
        } else if let Some(e) = self.stack.iter_mut().find(|h| h.group == group && same(h.source, h.note, h.channel)) {
            e.part_mask |= bit;
            self.sync(ctx, group);
            return;
        }
        // A voice of its own for the part, with the lane values the arp's note started with.
        let was = std::mem::replace(&mut ctx.next_lane, lane);
        if group == POLY {
            self.play_poly(ctx, note, velocity, Source::Arp, channel, key, bit);
        } else {
            self.play_mono(ctx, group, note, velocity, Source::Arp, channel, key, bit);
        }
        ctx.next_lane = was;
    }

    pub fn shrink(&mut self, ctx: &Ctx) {
        for i in self.pool(ctx).1..MAX_VOICES {
            if self.voices[i].gate {
                self.voices[i].release();
            }
        }
    }

    pub fn clear(&mut self, hard: bool) {
        self.stack.clear();
        for v in self.voices.iter_mut() {
            if hard {
                v.kill();
            } else if v.active {
                v.release();
            }
        }
    }

    pub fn sync_all(&mut self, ctx: &mut Ctx) {
        for g in 0..=GLOBAL_MONO {
            self.sync(ctx, g);
        }
    }

    fn group_voice(&mut self, ctx: &mut Ctx, group: i32) -> usize {
        if group == GLOBAL_MONO {
            return 0;
        }
        let g = group as usize;
        if let Some(i) = self.lanes[g] {
            return i;
        }
        let mut v = self.spares.pop().unwrap_or_else(|| Voice::new(&mut Rng::new(0)));
        v.lfos = std::array::from_fn(|_| Lfo::new(&mut ctx.rng));
        self.voices.push(v);
        let i = self.voices.len() - 1;
        self.lanes[g] = Some(i);
        i
    }

    fn sync(&mut self, ctx: &mut Ctx, group: i32) {
        let vi = if group == GLOBAL_MONO { Some(0) } else { self.lanes[group as usize] };
        let Some(vi) = vi else { return };
        {
            let v = &self.voices[vi];
            if !v.gate || v.group != group {
                return;
            }
        }
        let Some(top) = self.stack.iter().rev().find(|h| h.group == group).copied() else {
            self.voices[vi].release();
            return;
        };
        let mut mask = 0;
        for h in &self.stack {
            if h.group == group && h.note == top.note && h.channel == top.channel {
                mask |= h.part_mask;
            }
        }
        let v = &mut self.voices[vi];
        let moved = v.note != top.note || v.channel != top.channel;
        if moved {
            v.retarget(&ctx.tuning, top.note, top.velocity, mask, top.channel);
            self.last_note = top.note;
        } else {
            v.part_mask = mask;
            v.velocity = top.velocity;
        }
        // The voice plays for the top entry now: its source, and its key with that key's expression
        // (even on the same pitch, when another key's entry ended).
        v.source = top.source;
        // ...and the lane values that entry started with.
        v.lane = top.lane;
        if moved || v.key != top.key {
            v.key = top.key;
            prime(ctx, v, top.channel, top.key);
        }
    }

    /// The allocation invariants, as a list of what is broken (empty when they all hold).
    pub fn check(&self, ctx: &Ctx, sends: bool) -> Vec<String> {
        let mut errors = Vec::new();
        let (start, end) = self.pool(ctx);
        let mut mono = [None; GLOBAL_MONO as usize + 1];
        for (i, v) in self.voices.iter().enumerate() {
            if !v.gate {
                continue;
            }
            let at = format!("voice {i} (note {}, group {}, parts {:b})", v.note, v.group, v.part_mask);
            if v.part_mask == 0 {
                errors.push(format!("{at} sounds on no part"));
            }
            for q in 0..PART_COUNT {
                if v.part_mask & (1 << q) != 0 && part_group(ctx, q) != v.group {
                    errors.push(format!("{at} holds part {q} outside its group"));
                }
            }
            if v.group == POLY {
                if i < start || i >= MAX_VOICES {
                    errors.push(format!("{at} is a pool voice outside the pool"));
                }
                if sends {
                    let mut s: Option<f32> = None;
                    for q in 0..PART_COUNT {
                        if v.part_mask & (1 << q) != 0 {
                            let x = send(ctx, q);
                            if s.is_some_and(|y| y != x) {
                                errors.push(format!("{at} mixes FX Sends"));
                            }
                            s = Some(x);
                        }
                    }
                }
                if i >= end {
                    errors.push(format!("{at} is held beyond the voice count"));
                }
            } else {
                let home = if v.group == GLOBAL_MONO { Some(0) } else { usize::try_from(v.group).ok().and_then(|g| self.lanes.get(g).copied().flatten()) };
                if home != Some(i) {
                    errors.push(format!("{at} is not its group's voice"));
                } else if let Some(g) = usize::try_from(v.group).ok().filter(|&g| g <= GLOBAL_MONO as usize) {
                    mono[g] = Some(i);
                }
            }
        }
        for h in &self.stack {
            if h.part_mask == 0 {
                errors.push(format!("stack entry {} has no parts", h.note));
            }
            for q in 0..PART_COUNT {
                if h.part_mask & (1 << q) != 0 && part_group(ctx, q) != h.group {
                    errors.push(format!("stack entry {} holds part {q} outside group {}", h.note, h.group));
                }
            }
        }
        for (g, vi) in mono.iter().enumerate() {
            let Some(vi) = *vi else { continue };
            let v = &self.voices[vi];
            match self.stack.iter().rev().find(|h| h.group == g as i32) {
                None => errors.push(format!("mono group {g} sounds with nothing held")),
                Some(top) if v.note != top.note || v.channel != top.channel => {
                    errors.push(format!("mono group {g} plays {}, not its top key {}", v.note, top.note))
                }
                Some(_) => {}
            }
        }
        errors
    }
}
