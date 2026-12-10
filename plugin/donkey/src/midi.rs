//! MIDI input, as the web app reads it (src/ui/midi.ts): notes, pitch bend, mod wheel, sustain and
//! aftertouch from any controller; MPE (per-note pitch, pressure and slide), polyphonic aftertouch
//! and one mappable Aux controller as extras. Channels are 1–16.

use crate::engine::Engine;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum MpeMode {
    /// Follow the controller's own MPE configuration message.
    #[default]
    Auto,
    /// Assume the lower zone (channels 2–16).
    On,
    Off,
}

/// MPE's default pitch-bend range on member channels, in semitones.
const MPE_MEMBER_RANGE: f64 = 48.0;

/// Controllers with a fixed meaning here (or in MIDI itself): they can't be the Aux controller.
const RESERVED_CC: [u8; 11] = [0, 1, 6, 32, 38, 64, 74, 98, 99, 100, 101];

pub fn valid_aux_cc(n: u8) -> bool {
    (1..=119).contains(&n) && !RESERVED_CC.contains(&n)
}

/// What MIDI does to the synth. The engine implements it; tests record the calls.
pub trait Sink {
    fn note_on(&mut self, note: i32, velocity: f64, channel: i32);
    fn note_off(&mut self, note: i32, channel: i32);
    fn bend(&mut self, v: f64);
    fn wheel(&mut self, v: f64);
    fn pressure(&mut self, v: f64);
    /// kind: 0 pitch offset (semitones), 1 pressure, 2 slide; `note` -1 for the whole channel.
    fn expression(&mut self, kind: usize, channel: i32, v: f64, note: i32);
    fn aux(&mut self, v: f64);
    fn sustain(&mut self, on: bool);
}

impl Sink for Engine {
    fn note_on(&mut self, note: i32, velocity: f64, channel: i32) {
        self.synth.note_on(note, velocity, channel);
    }
    fn note_off(&mut self, note: i32, channel: i32) {
        self.synth.note_off(note, channel);
    }
    fn bend(&mut self, v: f64) {
        self.synth.set_bend(v);
    }
    fn wheel(&mut self, v: f64) {
        self.synth.set_mod_wheel(v);
    }
    fn pressure(&mut self, v: f64) {
        self.synth.set_pressure(v);
    }
    fn expression(&mut self, kind: usize, channel: i32, v: f64, note: i32) {
        self.synth.expression(kind, channel, v, note);
    }
    fn aux(&mut self, v: f64) {
        self.synth.set_aux(v);
    }
    fn sustain(&mut self, on: bool) {
        self.host_sustain = on;
        self.synth.set_sustain(on || self.ui_sustain());
    }
}

pub struct MidiParser {
    pub mpe_mode: MpeMode,
    /// The controller number that feeds the Aux source; 0 = none.
    pub aux_cc: u8,
    /// Keys held (channel * 128 + note).
    held: Vec<bool>,
    midi_sustain: bool,
    rpn_msb: [u8; 17],
    rpn_lsb: [u8; 17],
    data_msb: [u8; 17],
    lower: u8,
    upper: u8,
    member_range: [f64; 17],
    was_mpe: bool,
    touched: [bool; 17],
}

impl Default for MidiParser {
    fn default() -> Self {
        Self {
            mpe_mode: MpeMode::Auto,
            aux_cc: 0,
            held: vec![false; 17 * 128],
            midi_sustain: false,
            rpn_msb: [127; 17],
            rpn_lsb: [127; 17],
            data_msb: [0; 17],
            lower: 0,
            upper: 0,
            member_range: [MPE_MEMBER_RANGE; 17],
            was_mpe: false,
            touched: [false; 17],
        }
    }
}

impl MidiParser {
    /// Whether the controller is in MPE mode right now.
    pub fn mpe(&self) -> bool {
        match self.mpe_mode {
            MpeMode::Off => false,
            MpeMode::On => true,
            MpeMode::Auto => self.lower > 0 || self.upper > 0,
        }
    }

    fn is_member(&self, ch: usize) -> bool {
        if !self.mpe() {
            return false;
        }
        // "On" forces the usual layout, whatever the controller advertised.
        if self.mpe_mode == MpeMode::On {
            return (2..=16).contains(&ch);
        }
        let (lo, up) = (self.lower as usize, self.upper as usize);
        (lo > 0 && ch >= 2 && ch <= 1 + lo) || (up > 0 && ch >= 16 - up && ch <= 15)
    }

    /// Lets go of every held note and the pedal (all notes off, or the host stopped).
    pub fn release(&mut self, sink: &mut dyn Sink) {
        if self.midi_sustain {
            self.midi_sustain = false;
            sink.sustain(false);
        }
        for k in 0..self.held.len() {
            if self.held[k] {
                self.held[k] = false;
                sink.note_off((k % 128) as i32, (k / 128) as i32);
            }
        }
    }

    fn clear_touched(&mut self, sink: &mut dyn Sink) {
        for ch in 0..17 {
            if self.touched[ch] {
                self.touched[ch] = false;
                for kind in 0..3 {
                    sink.expression(kind, ch as i32, 0.0, -1);
                }
            }
        }
    }

    /// Forgets that a key is down, without letting go of it (a host's choke stops it outright):
    /// its later note-off then does nothing. `channel` is 0-based.
    pub fn forget_key(&mut self, channel: u8, note: u8) {
        if channel < 16 && note < 128 {
            self.held[(channel as usize + 1) * 128 + note as usize] = false;
        }
    }

    /// Forgets the controller's MPE configuration and held state (a fresh start).
    pub fn reset(&mut self, sink: &mut dyn Sink) {
        self.release(sink);
        self.clear_touched(sink);
        let (mode, aux) = (self.mpe_mode, self.aux_cc);
        *self = Self { mpe_mode: mode, aux_cc: aux, ..Self::default() };
    }

    /// One channel message: status byte and its data bytes (0–127).
    pub fn handle(&mut self, status: u8, a: u8, b: u8, sink: &mut dyn Sink) {
        if !(0x80..0xf0).contains(&status) || a > 127 || b > 127 {
            return;
        }
        let kind = status & 0xf0;
        // Switching MPE off (the setting, or the controller's own message) puts per-note
        // expression back at rest.
        let mpe = self.mpe();
        if self.was_mpe && !mpe {
            self.clear_touched(sink);
        }
        self.was_mpe = mpe;
        let ch = (status & 0x0f) as usize + 1;
        if kind == 0xa0 || kind == 0xd0 || kind == 0xe0 || (kind == 0xb0 && (a == 74 || a == 121)) {
            self.touched[ch] = true;
        }
        let key = ch * 128 + a as usize;
        match kind {
            0x90 if b > 0 => {
                self.held[key] = true;
                sink.note_on(a as i32, b as f64 / 127.0, ch as i32);
            }
            0x90 | 0x80 => {
                if self.held[key] {
                    self.held[key] = false;
                    sink.note_off(a as i32, ch as i32);
                }
            }
            0xa0 => sink.expression(1, ch as i32, b as f64 / 127.0, a as i32),
            0xb0 => self.controller(ch, a, b, sink),
            0xd0 => {
                if self.is_member(ch) {
                    sink.expression(1, ch as i32, a as f64 / 127.0, -1);
                } else {
                    sink.pressure(a as f64 / 127.0);
                }
            }
            0xe0 => {
                let bend = ((((b as i32) << 7) + a as i32 - 8192) as f64 / 8191.0).clamp(-1.0, 1.0);
                if self.is_member(ch) {
                    sink.expression(0, ch as i32, bend * self.member_range[ch], -1);
                } else {
                    sink.bend(bend);
                }
            }
            _ => {}
        }
    }

    fn controller(&mut self, ch: usize, cc: u8, v: u8, sink: &mut dyn Sink) {
        match cc {
            1 => sink.wheel(v as f64 / 127.0),
            64 => {
                self.midi_sustain = v >= 64;
                sink.sustain(self.midi_sustain);
            }
            // Slide (brightness): per channel, so on an MPE controller it is per note.
            74 => sink.expression(2, ch as i32, v as f64 / 127.0, -1),
            120 | 123 => {
                self.release(sink);
                self.clear_touched(sink);
            }
            121 => {
                for kind in 0..3 {
                    sink.expression(kind, ch as i32, 0.0, -1);
                }
            }
            101 => self.rpn_msb[ch] = v,
            100 => self.rpn_lsb[ch] = v,
            // NRPN selected: the data entry that follows isn't an RPN.
            98 | 99 => {
                self.rpn_msb[ch] = 127;
                self.rpn_lsb[ch] = 127;
            }
            6 => {
                self.data_msb[ch] = v;
                self.registered(ch, v, 0, sink);
            }
            38 => self.registered(ch, self.data_msb[ch], v, sink),
            _ => {
                if self.aux_cc > 0 && cc == self.aux_cc {
                    sink.aux(v as f64 / 127.0);
                }
            }
        }
    }

    fn registered(&mut self, ch: usize, msb: u8, lsb: u8, sink: &mut dyn Sink) {
        if self.rpn_msb[ch] != 0 {
            return;
        }
        if self.rpn_lsb[ch] == 0 {
            // Pitch bend sensitivity: semitones (+ cents). It matters for MPE member channels.
            self.member_range[ch] = (msb as f64 + lsb as f64 / 100.0).clamp(0.0, 96.0);
        } else if self.rpn_lsb[ch] == 6 && (ch == 1 || ch == 16) && self.mpe_mode != MpeMode::Off {
            // MPE configuration: how many member channels the zone has (0 switches it off).
            let members = msb.min(15);
            if ch == 1 {
                self.lower = members;
            } else {
                self.upper = members;
            }
            self.member_range = [MPE_MEMBER_RANGE; 17];
            self.clear_touched(sink);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Default)]
    struct Log(Vec<String>);
    impl Sink for Log {
        fn note_on(&mut self, n: i32, v: f64, c: i32) {
            self.0.push(format!("on {n} {v:.3} {c}"));
        }
        fn note_off(&mut self, n: i32, c: i32) {
            self.0.push(format!("off {n} {c}"));
        }
        fn bend(&mut self, v: f64) {
            self.0.push(format!("bend {v:.3}"));
        }
        fn wheel(&mut self, v: f64) {
            self.0.push(format!("wheel {v:.3}"));
        }
        fn pressure(&mut self, v: f64) {
            self.0.push(format!("pressure {v:.3}"));
        }
        fn expression(&mut self, k: usize, c: i32, v: f64, n: i32) {
            self.0.push(format!("expr {k} {c} {v:.3} {n}"));
        }
        fn aux(&mut self, v: f64) {
            self.0.push(format!("aux {v:.3}"));
        }
        fn sustain(&mut self, on: bool) {
            self.0.push(format!("sustain {on}"));
        }
    }

    #[test]
    fn plain_keyboard() {
        let mut p = MidiParser::default();
        let mut s = Log::default();
        p.handle(0x90, 60, 127, &mut s);
        p.handle(0x90, 60, 0, &mut s);
        p.handle(0x80, 60, 0, &mut s); // not held any more: ignored
        p.handle(0xe0, 0, 0, &mut s);
        p.handle(0xd0, 127, 0, &mut s);
        p.handle(0xb0, 1, 127, &mut s);
        assert_eq!(s.0, ["on 60 1.000 1", "off 60 1", "bend -1.000", "pressure 1.000", "wheel 1.000"]);
    }

    #[test]
    fn mpe_zone_from_the_controller() {
        let mut p = MidiParser::default();
        let mut s = Log::default();
        // RPN 6 on channel 1: lower zone with 15 members.
        for (cc, v) in [(101, 0), (100, 6), (6, 15)] {
            p.handle(0xb0, cc, v, &mut s);
        }
        assert!(p.mpe());
        s.0.clear();
        p.handle(0xe1, 0x7f, 0x7f, &mut s); // channel 2, full up
        p.handle(0xd1, 64, 0, &mut s);
        p.handle(0xe0, 0x7f, 0x7f, &mut s); // channel 1 is the manager: whole-instrument bend
        assert_eq!(s.0, ["expr 0 2 48.000 -1", "expr 1 2 0.504 -1", "bend 1.000"]);
    }

    #[test]
    fn aux_and_all_notes_off() {
        let mut p = MidiParser { aux_cc: 16, ..Default::default() };
        let mut s = Log::default();
        p.handle(0x93, 64, 100, &mut s);
        p.handle(0xb0, 16, 127, &mut s);
        p.handle(0xb0, 64, 127, &mut s);
        p.handle(0xb0, 123, 0, &mut s);
        assert_eq!(s.0, ["on 64 0.787 4", "aux 1.000", "sustain true", "sustain false", "off 64 4"]);
    }
}
