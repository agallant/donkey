# Donkey plugin

The native version of Donkey for DAWs, built from the same sound engine as the web app.

This folder is a Cargo workspace:

- `dsp`: the sound engine, ported from `src/dsp` to Rust.
- `donkey`: the plugin. [nih-plug](https://github.com/robbert-vdh/nih-plug) provides the CLAP
  plugin, and [clap-wrapper](https://github.com/free-audio/clap-wrapper) (through the
  `clap-wrapper` crate) adds VST3 and Audio Unit entry points to the same library.

## Building the plugin

```sh
npm run build   # the interface, embedded in the plugin
cd plugin && cargo build --release -p donkey && cd ..
npm run plugin:bundle -- plugin/target/release/libdonkey.so plugin/target/bundle   # .dylib on macOS, donkey.dll on Windows
```

That writes `Donkey.clap` and `Donkey.vst3` (plus `Donkey.component` on macOS) to
`plugin/target/bundle`. Copy them to the host's plugin folder, e.g. `~/.clap` and `~/.vst3` on
Linux, `~/Library/Audio/Plug-Ins/{CLAP,VST3,Components}` on macOS (sign them first with
`codesign --force --sign - <bundle>`), or `C:\Program Files\Common Files\{CLAP,VST3}` on Windows.
The **Plugin** workflow builds all three platforms, runs the CLAP, VST3 and Audio Unit
validators, and on `main` publishes a zip per platform as the
[latest release](https://github.com/agallant/donkey/releases/latest), which the app's
**Download plugin** links point to.

How the plugin plays:

- Every synth setting is a host parameter (named like "Osc 1 Level", grouped by section), mapped
  with the same knob curves as the web app, so automation moves like the on-screen knob.
- MIDI works as in the web app (MPE, poly and channel pressure, the Aux controller), plus CLAP
  note expressions for per-note pitch, pressure and brightness.
- The host's tempo drives the arpeggiator, synced LFOs and delay while the host reports one.
- Effects run in 128-frame blocks like Web Audio, and the output limiter looks 6 ms ahead, so the
  plugin reports 128 frames plus 6 ms of latency (416 frames at 48 kHz) for the host to compensate.
  The compressor's own look-ahead delays only its wet signal, as in the web app, so it isn't
  reported.
  The synth renders in its 32-frame control blocks whatever the host's buffer size, so a patch
  sounds the same at any buffer size; each note starts at the beginning of its block (at most
  0.7 ms early at 48 kHz).
- Wavetables and reverb impulse responses are built on a background thread; nothing on the
  audio thread waits for them.
- A new instance starts on the Init sound. The MIDI settings, overload protection and tuning,
  which the web app keeps on the device, are kept with the project here.

## The interface

On macOS and Windows the plugin's window is the web app itself (`src/`), running in the system's
webview (WebKit, or WebView2 on Windows) through `wry`. `donkey/build.rs` embeds the app from
`dist/` (run `npm run build` first; without it the window explains what's missing), and
`donkey/src/editor.rs` serves it from a private `donkey://` address with no network access. The
app sees `window.__DONKEY_PLUGIN__` and uses `src/audio/plugin.ts` in place of Web Audio:

- Knob edits become host parameter changes (`donkey/src/bridge.rs`), so they can be automated
  and undone in the DAW; host automation moves the knobs.
- The on-screen keyboard, wheels and pads play the plugin's engine directly.
- The patch's name, tags, macro names and custom tables are saved with the project. When the
  host loads another state, the window reloads from it.
- Recording, the microphone, Web MIDI and the service worker are left out: the host records and
  sends MIDI.

On Linux the app opens in the user's own browser instead: embedding WebKitGTK in a host's window
would need a GTK main loop the host doesn't run (and GTK 3 crashes hosts built on GTK 2, such as
Ardour). When the host first shows the plugin's window, `donkey/src/local_server.rs` starts a
small server on 127.0.0.1 (port 47800, or the next free one) and `xdg-open` opens the app from it.
The page talks to the plugin over a WebSocket with the same messages as the webview's IPC. Only
that page can connect: the server checks the Host and Origin headers and a random token in the
address it opened. One page is connected at a time; a newer tab takes over and the older one says
so. The host's window shows a small panel (`donkey/src/linux_editor.rs`, drawn with X11's core
requests on a connection of its own) with a button that opens the page again. The page works
while the host's window is open, as the webview does on macOS and Windows (the window holds the
host's context, which holds the plugin). When the window closes, the page says so and reconnects
by itself when it opens again, without a second tab. The server runs until the plugin is
removed. Presets saved in that tab are kept by the browser for its address: usually
`http://127.0.0.1:47800`, but another port when that one is taken (another instance's window is
open, or another program uses it), and a tab on another port doesn't see them. Export there and
Import in the other one moves them across. In a webview (macOS, Windows, and the Linux
window helper, whose page address carries `in=window`), which has no downloads, Export sends the
file to the plugin (`save` message), which writes it to the user's Downloads folder under a safe
name that never replaces an existing file, and answers with the path (`saved`).

Linux users can opt in to the interface in the host's own window instead, where it works. The
window helper (`webview/`, a small program linking WebKitGTK 4.1 and GTK 3) shows the same page
from the same server in a GTK window that it reparents into the host's X11 window, so the plugin
itself never loads GTK and a crash there costs only the window. The plugin carries the helper
(`donkey/src/embed.rs`, from `$DONKEY_WEBVIEW_BIN` at build time), writes it to
`~/.cache/donkey/` (named by its version and a digest of its contents) the first time a window
opens, and runs `donkey-webview --check` once per
process, off the host's thread (closing the window stops it). Only when that passes do the panel
("Show it in this window") and the About sheet ("Show the interface in") offer the choice, which
is kept in `~/.config/donkey/window`; a page that loaded before the check finished hears with its
next message. If the host won't resize its window to fit, the panel stays and says to open the
window again (the host asks for the size then). If the helper stops by itself, or WebKit's own
process goes, the window goes back to the panel and the browser. The page in the helper keeps its
storage in `~/.local/share/donkey/webview`, apart from the browser's, and for its address.

```sh
sudo apt-get install libwebkit2gtk-4.1-dev libgtk-3-dev   # the helper's build needs these
cd plugin && cargo build --release -p donkey-webview
DONKEY_WEBVIEW_BIN=$PWD/target/release/donkey-webview cargo build --release -p donkey
```

## Keeping the port in step

The Rust engine follows the TypeScript line by line, down to where values are rounded to 32-bit
floats, so the two can be compared sample by sample:

- `npm run plugin:spec` regenerates `dsp/src/generated.rs` (the parameter list and layout) from
  `src/dsp/params.ts`. CI fails if it is out of date.
- `npm run plugin:golden` renders reference output from the TypeScript engine into
  `target/golden`, and `cargo test --release` (run here) compares the port with it: the
  built-in wavetables, and seeded scenarios played through the whole synth (notes, the arpeggiator,
  modulation, MPE, tuning...) compared sample by sample.
- `npm run plugin:fx-golden` renders the web app's effects rack in Chromium (it needs Playwright,
  which isn't a project dependency) into `target/fx-golden`, for `tests/fx_golden.rs`. The web
  app builds its effects from the browser's audio nodes, so `dsp/src/fx` reimplements those nodes
  the way Chromium runs them, and the test holds each scenario to a floor on the
  signal-to-error ratio. CI runs it on Linux with the runner's Chrome.

A change to the TypeScript engine needs the same change in `dsp`, or the golden tests fail.
The web app plays `dsp` too, compiled to WebAssembly by `wasm` (`npm run engine:wasm`, which
writes `src/audio/donkey.wasm`). Redo that build after any change to `dsp`: `test/wasm.test.ts`
plays every factory preset through it and through the TypeScript engine, with the controllers
moving, which catches most stale builds but not every one.
