//! Custom tables made from a sound (src/dsp/resynth.ts): the engine only unpacks them. Analysis
//! (finding each frame's spectrum in a recording) happens in the UI, which stores the result in the
//! patch as a string.

use crate::wavetables::FRAMES;

pub const USER_HARMONICS: usize = 256;
pub const USER_VALUES: usize = FRAMES * USER_HARMONICS * 2;
const PREFIX: &str = "u1:";

fn b64(c: u8) -> Option<u32> {
    Some(match c {
        b'A'..=b'Z' => c - b'A',
        b'a'..=b'z' => c - b'a' + 26,
        b'0'..=b'9' => c - b'0' + 52,
        b'+' => 62,
        b'/' => 63,
        _ => return None,
    } as u32)
}

/// Standard base64 with optional padding, as `atob` reads it (whitespace is not accepted here).
pub(crate) fn decode_base64(s: &str) -> Option<Vec<u8>> {
    let s = s.trim_end_matches('=');
    let bytes = s.as_bytes();
    if bytes.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() * 3 / 4);
    for chunk in bytes.chunks(4) {
        let mut acc = 0u32;
        for (i, &c) in chunk.iter().enumerate() {
            acc |= b64(c)? << (18 - 6 * i);
        }
        out.push((acc >> 16) as u8);
        if chunk.len() > 2 {
            out.push((acc >> 8) as u8);
        }
        if chunk.len() > 3 {
            out.push(acc as u8);
        }
    }
    Some(out)
}

/// Unpacks a custom table's spectra from its patch string, or None for anything that isn't one.
pub fn decode_user_table(s: &str) -> Option<Vec<f32>> {
    let body = s.strip_prefix(PREFIX)?;
    let bytes = decode_base64(body)?;
    if bytes.len() != USER_VALUES * 2 {
        return None;
    }
    Some(bytes.chunks_exact(2).map(|b| (i16::from_le_bytes([b[0], b[1]]) as f64 / 32767.0) as f32).collect())
}
