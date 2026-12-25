//! Donkey as a plugin: the web app's synth and effects (donkey-dsp) behind nih-plug's CLAP
//! wrapper. The VST3 and AU builds wrap the CLAP one with clap-wrapper.

pub mod bridge;
#[cfg(any(target_os = "macos", target_os = "windows"))]
mod editor;
#[cfg(target_os = "linux")]
mod embed;
pub mod engine;
#[cfg(target_os = "linux")]
mod linux_editor;
#[cfg(target_os = "linux")]
mod local_server;
pub mod midi;
pub mod params;
#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
mod ui_assets;

use donkey_dsp::generated::{OSC_COUNT, PARAMS, PARAM_COUNT};
use bridge::Bridge;
use engine::{user_table, Engine, Job, Msg};
use midi::MidiParser;
use nih_plug::prelude::*;
use params::{plain, DonkeyParams, Extra};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{sync_channel, Receiver, SyncSender, TrySendError};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Messages that can wait for the audio thread at once (finished jobs and main-thread changes).
const QUEUE: usize = 256;
/// Jobs that can wait for the worker at once.
const JOBS: usize = 1024;

/// The instance's own background thread for wavetables, impulse responses and freeing memory.
/// (Not nih-plug's background tasks: its worker is shared by every instance and stops for good
/// when a task arrives for an instance that has gone, which a host does by removing a plugin.)
struct Worker {
    jobs: Option<SyncSender<Job>>,
    thread: Option<std::thread::JoinHandle<()>>,
    stop: Arc<AtomicBool>,
}

impl Worker {
    fn new(results: SyncSender<Msg>) -> Self {
        let (jobs, rx) = sync_channel::<Job>(JOBS);
        let stop = Arc::new(AtomicBool::new(false));
        let stopping = stop.clone();
        let thread = std::thread::Builder::new()
            .name("donkey-worker".into())
            .spawn(move || {
                while let Ok(job) = rx.recv() {
                    // Shutting down: skip whatever is still queued rather than build it.
                    if stopping.load(Ordering::Acquire) {
                        break;
                    }
                    let Some(mut m) = job.run() else { continue };
                    // A result is never dropped (the engine asks for a table or an impulse response
                    // only once): if the audio thread is behind, or not running, it waits for room.
                    loop {
                        match results.try_send(m) {
                            Ok(()) => break,
                            Err(TrySendError::Full(back)) if !stopping.load(Ordering::Acquire) => {
                                m = back;
                                std::thread::sleep(Duration::from_millis(2));
                            }
                            Err(_) => break,
                        }
                    }
                }
            })
            .ok();
        Self { jobs: Some(jobs), thread, stop }
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        // Closing the queue ends the thread once the job in hand is done (and stops it waiting
        // for room to deliver one).
        self.stop.store(true, Ordering::Release);
        self.jobs.take();
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

pub struct Donkey {
    params: Arc<DonkeyParams>,
    engine: Option<Engine>,
    midi: MidiParser,
    /// Each parameter's normalised value as last passed to the engine.
    seen: Vec<f32>,
    worker: Worker,
    /// The interface's side (main thread).
    bridge: Arc<Bridge>,
    /// Held here between engines (each initialize makes a new one).
    rx: Option<Receiver<Msg>>,
    user_gen: Arc<[AtomicU32; OSC_COUNT]>,
    /// The restored state (DonkeyParams::extra_seq) the last engine started from.
    extra_applied: u32,
}

impl Default for Donkey {
    fn default() -> Self {
        let (tx, rx) = sync_channel(QUEUE);
        let params = Arc::new(DonkeyParams::new());
        let user_gen: Arc<[AtomicU32; OSC_COUNT]> = Arc::new(Default::default());
        Self {
            bridge: Arc::new(Bridge::new(params.clone(), tx.clone(), user_gen.clone())),
            params,
            engine: None,
            midi: MidiParser::default(),
            seen: vec![f32::NAN; PARAM_COUNT],
            worker: Worker::new(tx),
            rx: Some(rx),
            user_gen,
            extra_applied: 0,
        }
    }
}

/// 0..1 to a 7-bit MIDI value.
fn seven(v: f32) -> u8 {
    (v.clamp(0.0, 1.0) * 127.0).round() as u8
}

impl Donkey {
    /// Takes up MIDI settings changed in the interface (or restored with a project).
    fn follow_midi_settings(&mut self) {
        let m = self.bridge.midi.load(Ordering::Acquire);
        let (mpe, aux) = bridge::unpack_midi(m);
        self.midi.mpe_mode = mpe;
        self.midi.aux_cc = aux;
    }

    /// Applies the non-parameter state: MIDI settings, overload protection, tuning and custom
    /// tables (built right here, as this runs before playback).
    fn apply_extra(&mut self, extra: &Extra) {
        self.bridge.set_midi(&extra.mpe, extra.aux_cc);
        self.follow_midi_settings();
        let Some(engine) = self.engine.as_mut() else { return };
        engine.apply(Msg::Guard(!extra.guard_off));
        engine.apply(Msg::Tuning(extra.tuning.as_ref().filter(|t| t.len() == 128).map(|t| t.clone().into_boxed_slice())));
        engine.apply(Msg::Morph(extra.morph.as_ref().map(|m| m.clone().into_boxed_slice())));
        for o in 0..OSC_COUNT {
            let gen = self.user_gen[o].fetch_add(1, Ordering::AcqRel).wrapping_add(1);
            let data = extra.user_tables.get(o).filter(|s| !s.is_empty()).and_then(|s| user_table(s));
            engine.apply(Msg::User { osc: o, gen, data });
        }
    }
}

impl Plugin for Donkey {
    const NAME: &'static str = "Donkey";
    const VENDOR: &'static str = "Donkey";
    const URL: &'static str = "https://agallant.github.io/donkey/";
    const EMAIL: &'static str = "";
    const VERSION: &'static str = env!("CARGO_PKG_VERSION");

    const AUDIO_IO_LAYOUTS: &'static [AudioIOLayout] = &[AudioIOLayout {
        main_input_channels: None,
        main_output_channels: NonZeroU32::new(2),
        ..AudioIOLayout::const_default()
    }];
    const MIDI_INPUT: MidiConfig = MidiConfig::MidiCCs;

    type SysExMessage = ();
    type BackgroundTask = ();

    fn params(&self) -> Arc<dyn Params> {
        self.params.clone()
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    fn editor(&mut self, _executor: AsyncExecutor<Self>) -> Option<Box<dyn Editor>> {
        Some(Box::new(editor::WebEditor { bridge: self.bridge.clone() }))
    }

    #[cfg(target_os = "linux")]
    fn editor(&mut self, _executor: AsyncExecutor<Self>) -> Option<Box<dyn Editor>> {
        Some(Box::new(linux_editor::BrowserEditor::new(self.bridge.clone())))
    }

    fn initialize(&mut self, _layout: &AudioIOLayout, config: &BufferConfig, context: &mut impl InitContext<Self>) -> bool {
        let rx = match (self.rx.take(), self.engine.take()) {
            (Some(rx), _) => rx,
            (None, Some(e)) => e.into_receiver(),
            (None, None) => return false,
        };
        // Whatever was on its way was for the previous engine.
        while rx.try_recv().is_ok() {}
        self.bridge.discard_held();
        let mut values = vec![0f32; PARAM_COUNT];
        for (i, p) in self.params.list.iter().enumerate() {
            let n = p.normalized();
            self.seen[i] = n;
            values[i] = plain(&PARAMS[i], n) as f32;
        }
        let max_block = config.max_buffer_size as usize;
        let mut engine = Engine::new(config.sample_rate as f64, max_block, &values, rx, self.user_gen.clone());
        engine.stats = self.bridge.stats.clone();
        engine.inbox = self.bridge.inbox.clone();
        // A project the host restored since: settings the interface sent for the old one are
        // out of date (the new engine starts from the restored ones).
        let restored = self.params.extra_seq.load(Ordering::Acquire);
        if restored != self.extra_applied {
            self.extra_applied = restored;
            self.bridge.inbox.forget_settings();
        }
        self.bridge.sample_rate.store(config.sample_rate.to_bits(), Ordering::Release);
        self.bridge.active.store(true, Ordering::Release);
        self.engine = Some(engine);
        let extra = self.params.extra.lock().map(|e| e.clone()).unwrap_or_default();
        self.apply_extra(&extra);
        if let Some(e) = self.engine.as_mut() {
            e.prepare();
            context.set_latency_samples(e.latency() as u32);
        }
        true
    }

    fn deactivate(&mut self) {
        // The host may destroy the plugin next: nothing may call it after that.
        self.bridge.active.store(false, Ordering::Release);
        self.bridge.stop_drain();
    }

    fn reset(&mut self) {
        if let Some(e) = self.engine.as_mut() {
            self.midi.reset(e);
            e.reset();
        }
    }

    fn process(&mut self, buffer: &mut Buffer, _aux: &mut AuxiliaryBuffers, context: &mut impl ProcessContext<Self>) -> ProcessStatus {
        if self.engine.is_none() {
            return ProcessStatus::Normal;
        }
        self.follow_midi_settings();
        let Some(engine) = self.engine.as_mut() else { return ProcessStatus::Normal };
        let started = Instant::now();
        let n = buffer.samples();
        engine.receive();
        for (i, p) in self.params.list.iter().enumerate() {
            let v = p.normalized();
            if v != self.seen[i] {
                self.seen[i] = v;
                engine.set_param(i, plain(&PARAMS[i], v));
            }
        }
        let transport = context.transport();
        engine.set_host_tempo(transport.tempo);
        // While the host plays, the arpeggiators land on its beats.
        engine.set_host_transport(if transport.playing { transport.pos_beats() } else { None });
        if let Some(jobs) = &self.worker.jobs {
            // A job the queue can't take now is handed back, and asked for again next block.
            engine.request(n, &mut |job| match jobs.try_send(job) {
                Ok(()) => None,
                Err(TrySendError::Full(job) | TrySendError::Disconnected(job)) => Some(job),
            });
        }

        let mut pos = 0;
        while let Some(event) = context.next_event() {
            let t = (event.timing() as usize).min(n);
            if t > pos {
                engine.render(t - pos);
                pos = t;
            }
            let midi = &mut self.midi;
            match event {
                NoteEvent::NoteOn { channel, note, velocity, .. } => midi.handle(0x90 | channel, note, seven(velocity).max(1), engine),
                NoteEvent::NoteOff { channel, note, .. } => midi.handle(0x80 | channel, note, 0, engine),
                NoteEvent::Choke { channel, note, .. } => {
                    midi.forget_key(channel, note);
                    engine.choke(note as i32, channel as i32 + 1);
                }
                NoteEvent::PolyPressure { channel, note, pressure, .. } => midi.handle(0xa0 | channel, note, seven(pressure), engine),
                NoteEvent::MidiChannelPressure { channel, pressure, .. } => midi.handle(0xd0 | channel, seven(pressure), 0, engine),
                NoteEvent::MidiPitchBend { channel, value, .. } => {
                    let raw = (value.clamp(0.0, 1.0) * 16383.0).round() as u16;
                    midi.handle(0xe0 | channel, (raw & 0x7f) as u8, (raw >> 7) as u8, engine);
                }
                NoteEvent::MidiCC { channel, cc, value, .. } => midi.handle(0xb0 | channel, cc, seven(value), engine),
                // CLAP note expressions (Bitwig and others): per-note pitch, pressure and slide.
                NoteEvent::PolyTuning { channel, note, tuning, .. } => engine.synth.expression(0, channel as i32 + 1, tuning as f64, note as i32),
                NoteEvent::PolyBrightness { channel, note, brightness, .. } => engine.synth.expression(2, channel as i32 + 1, brightness as f64, note as i32),
                _ => {}
            }
        }
        engine.render(n - pos);
        let out = buffer.as_slice();
        if let [l, r, ..] = out {
            engine.read(l, r);
        }
        engine.account(started.elapsed().as_secs_f64(), n);
        ProcessStatus::KeepAlive
    }
}

impl ClapPlugin for Donkey {
    const CLAP_ID: &'static str = "io.github.agallant.donkey";
    const CLAP_DESCRIPTION: Option<&'static str> = Some("Wavetable, FM and additive synth with arpeggiator, parts and effects");
    const CLAP_MANUAL_URL: Option<&'static str> = Some(Self::URL);
    const CLAP_SUPPORT_URL: Option<&'static str> = Some("https://github.com/agallant/donkey/issues");
    const CLAP_FEATURES: &'static [ClapFeature] = &[ClapFeature::Instrument, ClapFeature::Synthesizer, ClapFeature::Stereo];
}

nih_export_clap!(Donkey);
// VST3 (GetPluginFactory) and Audio Unit v2 entry points, both wrapping the CLAP one above.
clap_wrapper::export_vst3!();
clap_wrapper::export_auv2!();
