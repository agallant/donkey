# Roadmap

What's planned next for Donkey, in order. Each item lands as its own pull request; this list is
updated as they merge.

1. **Share a sound as a link or QR code.** *(Done.)* The preset travels inside the link, so
   opening it loads the sound, ready to play from the keys or pads, with no server involved.
   Links are compressed where the browser can do it; a browser that can't decompress (older
   Safari, before 16.4) says so, and a link made there is plain and opens anywhere.
2. **Per-step parameter changes in the sequencer.** *(Done.)* Each step can set its own filter cutoff,
   wavetable position or a mod amount, so a pattern moves the sound as well as the pitch.
3. **Live visuals.** *(Done.)* An oscilloscope and spectrum of what's playing, and knobs that show their
   modulation moving as you play, so the mod matrix is easier to follow.
4. **Export a sequencer pattern as a MIDI file** *(Done.)*, to drag a sequence written on the phone into a
   DAW.
5. **A sample / granular oscillator.** *(Done.)* Play a recorded or loaded sound itself, not just one cycle
   of it, with position, grain size and spray. In both the web and plugin sound engines.
6. **A short guided tour on first launch** *(Done.)*: oscillators, filter, mod matrix and saving a preset,
   skippable and available again from the menu.
7. **Presets shared between the app and the plugin** *(Done.)*: the same files and an easy way to move
   sounds from the browser into the DAW plugin and back.
8. **Scale and chord keys.** *(Done.)* Lock the keys to a key and scale so there are no wrong
   notes, and play a chord that fits the scale from one finger. In the sound engine, so a MIDI
   keyboard and a DAW's notes follow it too.
9. **Sync to other gear (MIDI clock).** *(Done.)* The arpeggiator and sequencer follow the tempo of a drum
   machine, DAW or another app, and can send it.
10. **Bounce a pattern to WAV.** *(Done.)* Render a pattern or chain into a seamless loop in a second or two,
    instead of recording it live.
11. **Drawable modulation shapes.** *(Done.)* Draw your own LFO or envelope shape, step by step or as a
    curve, in both the web and plugin sound engines.
12. **Morph between two presets.** *(Done.)* One slider (and a mod target) blends every setting from one
    sound to another.
13. **One sound engine for the app and the plugin.** *(This PR.)* The plugin's Rust engine compiled to
    WebAssembly for the browser too, so the app and the plugin play the same code. The TypeScript
    engine stays, as the reference the Rust one is tested against and the fallback for browsers
    without WebAssembly, so a sound change is still made in both until it's retired.
