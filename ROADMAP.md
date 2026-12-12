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
7. **Presets shared between the app and the plugin** *(This PR.)*: the same files and an easy way to move
   sounds from the browser into the DAW plugin and back.
