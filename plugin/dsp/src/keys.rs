//! Scale and chord keys, from `src/dsp/keys.ts`: a played key can be moved onto a scale (so no
//! key is a wrong note) and can play a whole chord.

/// Semitones above the root in each scale (index 0, Off, plays every key).
pub const SCALES: [&[i32]; 11] = [
    &[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    &[0, 2, 4, 5, 7, 9, 11],
    &[0, 2, 3, 5, 7, 8, 10],
    &[0, 2, 3, 5, 7, 9, 10],
    &[0, 1, 3, 5, 7, 8, 10],
    &[0, 2, 4, 6, 7, 9, 11],
    &[0, 2, 4, 5, 7, 9, 10],
    &[0, 2, 3, 5, 7, 8, 11],
    &[0, 2, 4, 7, 9],
    &[0, 3, 5, 7, 10],
    &[0, 3, 5, 6, 7, 10],
];

/// Each chord's notes above the key, as major-scale intervals: moved down onto the scale when
/// there is one; with none, Seventh and Ninth are dominant chords.
const CHORDS_IN_SCALE: [&[i32]; 8] = [&[0], &[0, 12], &[0, 7], &[0, 4, 7], &[0, 4, 7, 11], &[0, 2, 7], &[0, 5, 7], &[0, 4, 7, 11, 14]];
const CHORDS_FREE: [&[i32]; 8] = [&[0], &[0, 12], &[0, 7], &[0, 4, 7], &[0, 4, 7, 10], &[0, 2, 7], &[0, 5, 7], &[0, 4, 7, 10, 14]];

/// Most notes one key can play.
pub const MAX_CHORD: usize = 5;

fn steps(scale: i32) -> &'static [i32] {
    SCALES.get(scale as usize).copied().unwrap_or(SCALES[0])
}

fn has(steps: &[i32], note: i32, root: i32) -> bool {
    steps.contains(&(note - root).rem_euclid(12))
}

/// Moves a note down onto the scale; at the very bottom, where there's nothing below, up.
pub fn snap(note: i32, root: i32, scale: i32) -> i32 {
    let s = steps(scale);
    if s.len() == 12 {
        return note;
    }
    for d in 0..12 {
        if note - d < 0 {
            break;
        }
        if has(s, note - d, root) {
            return note - d;
        }
    }
    for d in 1..12 {
        if has(s, note + d, root) {
            return note + d;
        }
    }
    note
}

/// The notes a key plays, lowest first, written into `out`; returns how many. Notes outside
/// 0–127 and repeats are left out.
pub fn key_notes(note: i32, root: i32, scale: i32, chord: i32, out: &mut [i32; MAX_CHORD]) -> usize {
    let base = snap(note, root, scale);
    let scaled = scale > 0 && steps(scale).len() < 12;
    let table = if scaled { &CHORDS_IN_SCALE } else { &CHORDS_FREE };
    let shape: &[i32] = table.get(chord as usize).copied().unwrap_or(&[0]);
    let mut n = 0;
    for &iv in shape {
        let m = if iv == 0 { base } else if scaled { snap(base + iv, root, scale) } else { base + iv };
        if !(0..=127).contains(&m) || out[..n].contains(&m) {
            continue;
        }
        out[n] = m;
        n += 1;
    }
    n
}

#[cfg(test)]
mod tests {
    use super::*;

    fn notes(note: i32, root: i32, scale: i32, chord: i32) -> Vec<i32> {
        let mut out = [0; MAX_CHORD];
        let n = key_notes(note, root, scale, chord, &mut out);
        out[..n].to_vec()
    }

    #[test]
    fn chords_fit_the_scale() {
        assert_eq!(notes(62, 0, 1, 3), [62, 65, 69]);
        assert_eq!(notes(67, 0, 1, 4), [67, 71, 74, 77]);
        assert_eq!(notes(60, 0, 0, 4), [60, 64, 67, 70]);
        assert_eq!(snap(60, 2, 1), 59);
        assert_eq!(snap(0, 2, 1), 1);
    }
}
