//! Arpeggiator and step sequencer (src/dsp/arp.ts), clocked in samples by the synth.

use crate::rng::Rng;

pub mod mode {
    pub const OFF: usize = 0;
    pub const UP: usize = 1;
    pub const DOWN: usize = 2;
    pub const UP_DOWN: usize = 3;
    pub const RANDOM: usize = 4;
    pub const PLAYED: usize = 5;
    pub const CHORD: usize = 6;
    pub const SEQ: usize = 7;
}

use crate::generated::ARP_STEPS;

/// The first step boundary on the beat grid at least `min` beats after beat `b`: steps are
/// `unit` beats long, in pairs whose first (on the beat) is longer by the swing.
pub fn grid_boundary(b: f64, unit: f64, swing: f64, min: f64) -> f64 {
    let pair = 2.0 * unit;
    let base = (b / pair).floor() * pair;
    let mid = (1.0 + swing) * unit;
    for k in 0..3 {
        let m = base + (k / 2) as f64 * pair + if k % 2 == 0 { mid } else { pair };
        if m - b >= min {
            return m;
        }
    }
    base + 2.0 * pair + mid
}

/// The step boundary on the beat grid at or before beat `b`.
pub fn grid_previous(b: f64, unit: f64, swing: f64) -> f64 {
    let pair = 2.0 * unit;
    let base = (b / pair).floor() * pair;
    let mid = base + (1.0 + swing) * unit;
    if b >= mid {
        mid
    } else {
        base
    }
}

/// A step pressed this late after a grid boundary (a share of a step) still starts on it.
pub const GRID_GRACE: f64 = 0.25;

#[derive(Clone, Debug)]
pub struct ArpSettings {
    pub mode: usize,
    /// Step length in beats.
    pub beats: f64,
    pub octaves: usize,
    pub gate: f64,
    pub swing: f64,
    pub latch: bool,
    pub tempo: f64,
    /// Where a running clock is, in beats, at the start of the span being processed; negative
    /// when none is running. While one runs, steps fall on its beat grid.
    pub grid: f64,
    pub steps: usize,
    pub step_on: [f32; ARP_STEPS],
    pub step_transpose: [f32; ARP_STEPS],
    pub step_velocity: [f32; ARP_STEPS],
    pub step_gate: [f32; ARP_STEPS],
    pub step_prob: [f32; ARP_STEPS],
    pub step_ratchet: [f32; ARP_STEPS],
    pub step_tie: [f32; ARP_STEPS],
}

impl ArpSettings {
    pub fn new(mode: usize) -> Self {
        Self {
            mode,
            beats: 0.25,
            octaves: 1,
            gate: 0.5,
            swing: 0.0,
            latch: false,
            tempo: 120.0,
            grid: -1.0,
            steps: ARP_STEPS,
            step_on: [0.0; ARP_STEPS],
            step_transpose: [0.0; ARP_STEPS],
            step_velocity: [0.0; ARP_STEPS],
            step_gate: [0.0; ARP_STEPS],
            step_prob: [0.0; ARP_STEPS],
            step_ratchet: [0.0; ARP_STEPS],
            step_tie: [0.0; ARP_STEPS],
        }
    }
}

/// Where an arp's notes go, and who decides each pass's pattern.
pub trait ArpHost {
    /// `channel` is the MIDI channel the key came from (0 when it didn't come from MIDI).
    /// `key` is the held key the note comes from (a step can transpose it).
    fn on(&mut self, note: i32, velocity: f64, channel: i32, key: i32);
    fn off(&mut self, note: i32, channel: i32);
    /// A tied note carries on for another key.
    fn adopt(&mut self, _note: i32, _channel: i32, _key: i32) {}
    /// A new pass through the pattern is about to start (`first` for the first after starting).
    fn on_cycle(&mut self, _first: bool, _s: &mut ArpSettings) {}
    /// The pattern step whose notes start next (and their ratchet repeats).
    fn step(&mut self, _ps: usize) {}
    fn rng(&mut self) -> &mut Rng;
}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Held {
    note: i32,
    velocity: f64,
    channel: i32,
    /// The key this note comes from (`note` itself for a held key; an octave copy or a step's
    /// transposition keeps its key's), so a choked key's pending ratchets can be found.
    key: i32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Sounding {
    note: i32,
    channel: i32,
}

#[inline]
fn key_id(note: i32, channel: i32) -> i32 {
    channel * 128 + note
}

/// Shortest gate, in samples.
pub const MIN_GATE: f64 = 64.0;

#[derive(Clone, Debug)]
pub struct Arp {
    held: Vec<Held>,
    /// Keys physically down (insertion order is irrelevant: only membership is asked).
    down: Vec<i32>,
    sounding: Vec<Sounding>,
    step: u64,
    pos: usize,
    seq_index: usize,
    to_next: f64,
    to_off: f64,
    repeats: usize,
    repeat_len: f64,
    repeat_gate: f64,
    repeat_notes: Vec<Held>,
    tied: bool,
    running: bool,
    /// On a clock: the beat the next step falls on (-1 for none). The countdown to it is worked
    /// out afresh from the clock at every span, so it follows the clock's tempo and position.
    target: f64,
    /// On a clock: how far apart a ratcheted step's repeats are, in beats (they end at the target).
    repeat_beats: f64,
    /// On a clock: where it should be at the next span if it runs on (-1 for none), to spot jumps.
    expect: f64,
    /// On a clock, the beat the sounding gate ends on (-1 for none), so the gate follows the clock's tempo.
    off_beat: f64,
    /// Samples processed so far, and the sample a sounding gate's minimum length runs to.
    elapsed: f64,
    floor_end: f64,
    /// The first pattern (a chain's first slot) is already loaded for the first step.
    primed: bool,
    cache: Option<(usize, usize)>,
    seq: Vec<Held>,
    scratch: Vec<Held>,
    keep: Vec<i32>,
}

impl Default for Arp {
    fn default() -> Self {
        Self {
            held: Vec::with_capacity(64),
            down: Vec::with_capacity(64),
            sounding: Vec::with_capacity(64),
            step: 0,
            pos: 0,
            seq_index: 0,
            to_next: 0.0,
            to_off: -1.0,
            repeats: 0,
            repeat_len: 0.0,
            repeat_gate: 0.0,
            repeat_notes: Vec::with_capacity(256),
            tied: false,
            running: false,
            target: -1.0,
            repeat_beats: 0.0,
            expect: -1.0,
            off_beat: -1.0,
            elapsed: 0.0,
            floor_end: 0.0,
            primed: false,
            cache: None,
            seq: Vec::with_capacity(256),
            scratch: Vec::with_capacity(256),
            keep: Vec::with_capacity(64),
        }
    }
}

impl Arp {
    pub fn active(&self) -> bool {
        !self.held.is_empty()
    }

    pub fn key_down(&mut self, note: i32, velocity: f64, latch: bool, channel: i32) {
        if latch && self.down.is_empty() {
            self.held.clear();
        }
        let id = key_id(note, channel);
        if !self.down.contains(&id) {
            self.down.push(id);
        }
        if let Some(h) = self.held.iter_mut().find(|h| h.note == note && h.channel == channel) {
            h.velocity = velocity;
        } else {
            self.held.push(Held { note, velocity, channel, key: note });
        }
        self.cache = None;
    }

    pub fn key_up(&mut self, note: i32, latch: bool, channel: i32) {
        let id = key_id(note, channel);
        self.down.retain(|&k| k != id);
        if !latch {
            self.held.retain(|h| !(h.note == note && h.channel == channel));
            self.cache = None;
        }
    }

    /// Whether the arp still plays this key (held, or kept by the latch).
    pub fn holds(&self, note: i32, channel: i32) -> bool {
        self.held.iter().any(|h| h.note == note && h.channel == channel)
    }

    /// Drops a key outright (a host's choke): out of the held keys even when latched, and out of
    /// the current step's pending ratchets, so it doesn't sound again. Other keys play on.
    /// The notes it was sounding for that key alone are no longer its own: the caller stops them.
    pub fn forget_key(&mut self, note: i32, channel: i32) {
        self.key_up(note, false, channel);
        self.repeat_notes.retain(|h| !(h.key == note && h.channel == channel));
        let notes = &self.repeat_notes;
        self.sounding.retain(|s| notes.iter().any(|h| h.note == s.note && h.channel == s.channel));
    }

    /// The key a note it's sounding now comes from (the first, when several land on it).
    pub fn source_of(&self, note: i32, channel: i32) -> Option<i32> {
        if !self.sounding.iter().any(|s| s.note == note && s.channel == channel) {
            return None;
        }
        self.repeat_notes.iter().find(|h| h.note == note && h.channel == channel).map(|h| h.key)
    }

    pub fn unlatch(&mut self) {
        let down = &self.down;
        self.held.retain(|h| down.contains(&key_id(h.note, h.channel)));
        self.cache = None;
    }

    pub fn clear(&mut self, out: &mut dyn ArpHost) {
        self.held.clear();
        self.down.clear();
        self.cache = None;
        self.silence(out);
        self.running = false;
    }

    fn silence(&mut self, out: &mut dyn ArpHost) {
        for n in self.sounding.drain(..) {
            out.off(n.note, n.channel);
        }
        self.to_off = -1.0;
        self.tied = false;
        self.repeats = 0;
    }

    /// The note pattern for one cycle, across octaves (left in `self.seq`).
    fn sequence(&mut self, mode: usize, octaves: usize) {
        if self.cache == Some((mode, octaves)) {
            return;
        }
        let all = &mut self.scratch;
        all.clear();
        for o in 0..octaves {
            for h in &self.held {
                all.push(Held { note: h.note + 12 * o as i32, velocity: h.velocity, channel: h.channel, key: h.key });
            }
        }
        let seq = &mut self.seq;
        seq.clear();
        if mode == mode::PLAYED {
            seq.extend_from_slice(all);
        } else {
            // A stable sort, as Array.prototype.sort is.
            all.sort_by(|a, b| a.note.cmp(&b.note).then(a.channel.cmp(&b.channel)));
            for (i, h) in all.iter().enumerate() {
                if i == 0 || all[i - 1].note != h.note || all[i - 1].channel != h.channel {
                    seq.push(*h);
                }
            }
            if mode == mode::DOWN {
                seq.reverse();
            } else if mode == mode::UP_DOWN && seq.len() > 2 {
                let n = seq.len();
                for i in (1..n - 1).rev() {
                    let h = seq[i];
                    seq.push(h);
                }
            }
        }
        self.cache = Some((mode, octaves));
    }

    /// Advances the clock by n samples, emitting note events that fall in this span.
    pub fn process(&mut self, n: f64, sr: f64, s: &mut ArpSettings, out: &mut dyn ArpHost) {
        if s.mode == mode::OFF || self.held.is_empty() {
            self.silence(out);
            self.running = false;
            return;
        }
        // Read once: on_cycle may refill the settings partway through.
        let start = self.elapsed;
        self.elapsed += n;
        let grid = s.grid;
        let synced = grid >= 0.0;
        let bps = s.tempo / 60.0 / sr;
        if !self.running {
            self.running = true;
            self.step = 0;
            self.pos = 0;
            self.seq_index = 0;
            self.to_next = 0.0;
            self.target = -1.0;
            self.expect = -1.0;
            self.primed = false;
            if synced {
                // The first pattern's rate and swing set the grid, so it's loaded before the wait is found.
                out.on_cycle(true, s);
                self.primed = true;
            }
        }
        if !synced {
            self.target = -1.0;
            self.expect = -1.0;
            self.off_beat = -1.0;
        } else {
            // A clock that has just started (or joined notes already playing), or one that has jumped
            // (more than a few clock corrections would move it): the next step is the next on its grid.
            let jumped = self.expect >= 0.0 && (grid - self.expect).abs() > GRID_GRACE * s.beats;
            if self.target < 0.0 || jumped {
                self.retarget(grid, s);
            }
            // Count down to the next step (or ratchet repeat) from where the clock is now, so it follows
            // the clock's tempo.
            self.to_next = ((self.target - self.repeats as f64 * self.repeat_beats - grid) / bps).max(0.0);
            // And the sounding gate to its beat, so it stays the same share of the step.
            if self.to_off >= 0.0 && self.off_beat >= 0.0 {
                // (never shorter than the minimum it was given at note-on).
                self.to_off = ((self.off_beat - grid) / bps).max(0.0).max(self.floor_end - start);
            }
            if self.to_off >= self.to_next {
                self.to_off = (self.to_next - 1.0).max(0.0);
            }
            self.expect = grid + n * bps;
        }
        let mut left = n;
        while left > 0.0 {
            if self.to_off >= 0.0 && self.to_off <= self.to_next && self.to_off < left {
                left -= self.to_off;
                self.to_next -= self.to_off;
                self.keep.clear();
                self.release(out);
                self.to_off = -1.0;
                continue;
            }
            if self.to_next >= left {
                self.to_next -= left;
                if self.to_off >= 0.0 {
                    self.to_off -= left;
                }
                return;
            }
            left -= self.to_next;
            if self.to_off >= 0.0 {
                self.to_off -= self.to_next;
            }
            if self.repeats > 0 {
                self.repeats -= 1;
                for n in self.sounding.drain(..) {
                    out.off(n.note, n.channel);
                }
                for h in &self.repeat_notes {
                    // Keys that land on the same note play it once (the first key's).
                    if self.sounding.iter().any(|s| s.note == h.note && s.channel == h.channel) {
                        continue;
                    }
                    out.on(h.note, h.velocity, h.channel, h.key);
                    self.sounding.push(Sounding { note: h.note, channel: h.channel });
                }
                self.to_next = self.repeat_len;
                // On a clock, each repeat runs to its own beat, wherever the clock is now.
                if synced {
                    self.to_next = ((self.target - self.repeats as f64 * self.repeat_beats - (grid + (n - left) * bps)) / bps).max(0.0);
                }
                // The gate is a share of this repeat's own length (on a clock, as long as it is now).
                let len = if synced { self.to_next } else { self.repeat_len };
                self.to_off = if self.repeats == 0 && self.tied {
                    -1.0
                } else {
                    (len - 1.0).min(MIN_GATE.max(len * self.repeat_gate - 1.0))
                };
                if self.to_off >= self.to_next {
                    self.to_off = (self.to_next - 1.0).max(0.0);
                }
                self.off_beat = if synced && self.to_off >= 0.0 { grid + (n - left + self.to_off) * bps } else { -1.0 };
                self.floor_end = start + n - left + MIN_GATE.min(self.to_off);
                continue;
            }
            if self.pos % s.steps.max(1) == 0 {
                if self.primed {
                    self.primed = false;
                } else {
                    out.on_cycle(self.step == 0, s);
                }
                self.pos = 0;
            }
            let step_len = (60.0 / s.tempo) * s.beats * sr;
            let ps = self.pos % s.steps.max(1);
            let fired = self.fire(s, out);
            let swing = if self.step % 2 == 1 { 1.0 + s.swing } else { 1.0 - s.swing };
            let mut len = (step_len * swing).max(1.0);
            let ratchet = if fired { crate::js::round(s.step_ratchet[ps] as f64).min(4.0).max(1.0) } else { 1.0 };
            self.repeat_beats = 0.0;
            if synced {
                // Up to the next boundary on the clock's grid (at least half the shortest step away).
                let b = grid + (n - left) * bps;
                self.target = grid_boundary(b, s.beats, s.swing, 0.5 * (1.0 - s.swing) * s.beats);
                self.repeat_beats = (self.target - b) / ratchet;
                len = ((self.target - b) / bps).max(1.0);
            }
            let gate = s.gate * s.step_gate[ps] as f64;
            let slice = len / ratchet;
            self.repeats = ratchet as usize - 1;
            self.repeat_len = slice;
            self.repeat_gate = gate;
            self.to_next = slice;
            self.to_off = if fired && self.tied { -1.0 } else { (slice - 1.0).min(MIN_GATE.max(slice * gate - 1.0)) };
            self.off_beat = if synced && self.to_off >= 0.0 { grid + (n - left + self.to_off) * bps } else { -1.0 };
            self.floor_end = start + n - left + MIN_GATE.min(self.to_off);
        }
    }

    /// Aims the next step at the clock's grid from beat `grid`: the next boundary, or now if the
    /// last one has only just gone. Ratchet repeats still to come are dropped.
    fn retarget(&mut self, grid: f64, s: &ArpSettings) {
        let late = grid - grid_previous(grid, s.beats, s.swing);
        self.target = if late > GRID_GRACE * s.beats { grid_boundary(grid, s.beats, s.swing, 1e-9) } else { grid };
        self.repeats = 0;
        self.repeat_beats = 0.0;
        // A gate sounding across a jump keeps its own length.
        self.off_beat = -1.0;
    }

    /// Releases the sounding notes, except those in `self.keep`.
    fn release(&mut self, out: &mut dyn ArpHost) {
        let keep = &self.keep;
        self.sounding.retain(|n| {
            if keep.contains(&key_id(n.note, n.channel)) {
                return true;
            }
            out.off(n.note, n.channel);
            false
        });
    }

    /// Plays the next pattern step. Returns whether it played anything.
    fn fire(&mut self, s: &ArpSettings, out: &mut dyn ArpHost) -> bool {
        let ps = self.pos % s.steps.max(1);
        out.step(ps);
        self.pos = ps + 1;
        self.step += 1;
        let was_tied = self.tied;
        self.tied = false;
        self.keep.clear();
        if s.step_on[ps] == 0.0 {
            self.release(out);
            return false;
        }
        let prob = s.step_prob[ps] as f64;
        if prob < 1.0 && out.rng().next() >= prob {
            self.release(out);
            return false;
        }
        let tr = s.step_transpose[ps] as f64;
        let accent = s.step_velocity[ps] as f64;
        let mut notes = std::mem::take(&mut self.repeat_notes);
        notes.clear();
        let add = |notes: &mut Vec<Held>, note: i32, velocity: f64, channel: i32, key: i32| {
            if accent <= 0.0 {
                return;
            }
            let n = (note as f64 + tr).min(127.0).max(0.0) as i32;
            // Keys that land on the same note (an octave copy, or at the edge of the range) play it
            // once, as do its ratchets; each stays listed as playing it, so a choke of one leaves
            // the note to the others.
            notes.push(Held { note: n, velocity: (velocity * accent).max(0.01), channel, key });
        };
        if s.mode == mode::CHORD {
            for o in 0..s.octaves {
                for h in &self.held {
                    add(&mut notes, h.note + 12 * o as i32, h.velocity, h.channel, h.key);
                }
            }
        } else if s.mode == mode::SEQ {
            let mut root = self.held[0];
            for h in &self.held {
                if h.note < root.note {
                    root = *h;
                }
            }
            add(&mut notes, root.note, root.velocity, root.channel, root.key);
        } else {
            self.sequence(s.mode, s.octaves);
            if self.seq.is_empty() {
                self.repeat_notes = notes;
                self.release(out);
                return false;
            }
            let h = if s.mode == mode::RANDOM {
                let i = (out.rng().next() * self.seq.len() as f64).floor() as usize;
                self.seq[i]
            } else {
                self.seq[self.seq_index % self.seq.len()]
            };
            self.seq_index += 1;
            add(&mut notes, h.note, h.velocity, h.channel, h.key);
        }
        let tie = s.step_tie[ps] != 0.0 && !notes.is_empty();
        if was_tied {
            for n in &notes {
                self.keep.push(key_id(n.note, n.channel));
            }
        }
        self.release(out);
        for (i, n) in notes.iter().enumerate() {
            if !self.sounding.iter().any(|s| s.note == n.note && s.channel == n.channel) {
                out.on(n.note, n.velocity, n.channel, n.key);
                self.sounding.push(Sounding { note: n.note, channel: n.channel });
            } else if notes.iter().position(|x| x.note == n.note && x.channel == n.channel) == Some(i) {
                // Still sounding from before this step: a tied note, which carries on for the
                // key this step plays it for (the first that lands on it).
                out.adopt(n.note, n.channel, n.key);
            }
        }
        let played = !notes.is_empty();
        self.repeat_notes = notes;
        self.tied = tie;
        played
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Log {
        ons: Vec<i32>,
        rng: Rng,
    }
    impl ArpHost for Log {
        fn on(&mut self, note: i32, _velocity: f64, _channel: i32, _key: i32) {
            self.ons.push(note);
        }
        fn off(&mut self, _note: i32, _channel: i32) {}
        fn rng(&mut self) -> &mut Rng {
            &mut self.rng
        }
    }

    #[test]
    fn a_forgotten_key_plays_none_of_its_pending_ratchets() {
        let mut s = ArpSettings::new(mode::CHORD);
        s.steps = 1;
        s.step_on[0] = 1.0;
        s.step_velocity[0] = 1.0;
        s.step_gate[0] = 1.0;
        s.step_prob[0] = 1.0;
        s.step_ratchet[0] = 4.0;
        let mut a = Arp::default();
        let mut out = Log { ons: Vec::new(), rng: Rng::new(1) };
        a.key_down(60, 1.0, false, 0);
        a.key_down(64, 1.0, false, 0);
        a.process(10.0, 48_000.0, &mut s, &mut out); // the step's first hit
        assert_eq!(out.ons, [60, 64]);
        out.ons.clear();
        a.forget_key(60, 0);
        assert!(!a.holds(60, 0));
        // The rest of the step (a sixteenth at 120 bpm is 6000 samples): three more hits, 64 only.
        a.process(5_000.0, 48_000.0, &mut s, &mut out);
        assert_eq!(out.ons, [64, 64, 64]);
    }

    #[test]
    fn a_note_two_keys_land_on_stays_with_the_one_not_forgotten() {
        let mut s = ArpSettings::new(mode::CHORD);
        s.octaves = 2;
        s.steps = 1;
        s.step_on[0] = 1.0;
        s.step_velocity[0] = 1.0;
        s.step_gate[0] = 1.0;
        s.step_prob[0] = 1.0;
        s.step_ratchet[0] = 3.0;
        for (forget, left) in [(72, [60, 72]), (60, [72, 84])] {
            let mut a = Arp::default();
            let mut out = Log { ons: Vec::new(), rng: Rng::new(1) };
            a.key_down(60, 1.0, false, 2);
            a.key_down(72, 1.0, false, 2);
            a.process(10.0, 48_000.0, &mut s, &mut out);
            assert_eq!(out.ons, [60, 72, 84]); // 72 once, though both keys land on it
            out.ons.clear();
            a.forget_key(forget, 2);
            assert_eq!(a.source_of(72, 2), Some(if forget == 72 { 60 } else { 72 }));
            a.process(5_000.0, 48_000.0, &mut s, &mut out);
            assert_eq!(out.ons, [left, left].concat());
        }
    }

    struct Times {
        t: f64,
        ons: Vec<f64>,
        offs: Vec<f64>,
        rng: Rng,
    }
    impl ArpHost for Times {
        fn on(&mut self, _note: i32, _velocity: f64, _channel: i32, _key: i32) {
            self.ons.push(self.t);
        }
        fn off(&mut self, _note: i32, _channel: i32) {
            self.offs.push(self.t);
        }
        fn rng(&mut self) -> &mut Rng {
            &mut self.rng
        }
    }

    #[test]
    fn a_clocked_gate_keeps_its_minimum_length_when_the_tempo_rises_just_after_note_on() {
        let mut s = ArpSettings::new(mode::CHORD);
        s.steps = 1;
        s.step_on[0] = 1.0;
        s.step_velocity[0] = 1.0;
        s.step_gate[0] = 1.0;
        s.step_prob[0] = 1.0;
        s.step_ratchet[0] = 1.0;
        s.gate = 0.001; // short enough to get the minimum gate
        let mut a = Arp::default();
        let mut out = Times { t: 0.0, ons: Vec::new(), offs: Vec::new(), rng: Rng::new(1) };
        a.key_down(60, 1.0, false, 0);
        let sr = 48_000.0;
        for t in 0..2000 {
            out.t = t as f64;
            // 120 BPM for the first sample, then 300.
            let (tempo, beat) = if t < 1 { (120.0, 0.0) } else { (300.0, 2.0 / sr + (t - 1) as f64 / sr * 5.0) };
            s.tempo = tempo;
            s.grid = beat;
            a.process(1.0, sr, &mut s, &mut out);
        }
        assert_eq!(out.ons[0], 0.0);
        let held = out.offs[0] - out.ons[0];
        assert!((MIN_GATE - 1.0..=MIN_GATE + 1.0).contains(&held), "held {held}");
    }
}
