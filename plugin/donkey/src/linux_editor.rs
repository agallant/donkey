//! The plugin's interface on Linux: the web app in the user's own browser, served by the plugin
//! (local_server.rs), and a small panel in the host's window that opens it. Or, for users who opt
//! in where it works, the same page in the host's window itself, by the window helper (embed.rs).
//!
//! The browser opens when the host shows the plugin's window, unless a page is open already; the
//! panel opens it again if it was closed. The page works while the host's window is open (the
//! window holds the host's context, as on macOS and Windows): when it closes, the page says so and
//! reconnects when it opens again. The server runs until the plugin goes.

use crate::bridge::Bridge;
use crate::embed;
use crate::local_server::{Handler, Server};
use nih_plug::prelude::*;
use std::any::Any;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

/// Added to the page's address in the window helper: that page has no downloads, so it hands
/// files to the plugin to save, as the macOS and Windows webviews do.
const IN_WINDOW: &str = "in=window";

/// The panel's size in the host's window.
pub const SIZE: (u32, u32) = (440, 168);
/// The window's size with the interface in it (as on macOS and Windows).
pub const EMBEDDED_SIZE: (u32, u32) = (1100, 760);

/// Hands the page's messages to the bridge, as the webview's IPC does on macOS and Windows.
struct Page {
    bridge: Arc<Bridge>,
    /// The host's context while its window is open. (Held only that long: it holds the plugin,
    /// which holds this.)
    host: Mutex<Option<Arc<dyn GuiContext>>>,
    /// Does the user want the interface in the host's window (where it works)?
    embedded: AtomicBool,
    /// The host kept its window's size when asked to fit the interface: it shows there when the
    /// window opens next (the host asks for the size then).
    refused: AtomicBool,
    /// The size last given to the host (Editor::size), and the size its window has: given when
    /// it opened the window, or accepted since.
    size: Mutex<((u32, u32), (u32, u32))>,
    /// Held while the window changes between the panel and the interface, so the helper starts
    /// only in a window the host has made big enough.
    switch: Mutex<()>,
    /// What the page was last told about the window (whether it works here, whether it's chosen,
    /// whether it waits for the window to open again).
    told: Mutex<Option<(bool, bool, bool)>>,
}

impl Page {
    fn host(&self) -> Option<Arc<dyn GuiContext>> {
        self.host.lock().ok().and_then(|h| h.clone())
    }

    /// Is the interface in the host's window now (wanted, and it works here)?
    fn embedding(&self) -> bool {
        self.embedded.load(Ordering::Acquire) && embed::checked() == Some(true)
    }

    /// The user's choice, from the page or the panel: kept for next time, and the window follows.
    fn set_embedded(&self, on: bool) {
        if on && embed::checked() != Some(true) {
            return;
        }
        let _switching = self.switch.lock();
        embed::choose(on);
        self.refused.store(false, Ordering::Release);
        self.embedded.store(on, Ordering::Release);
        if !self.resize() && on {
            // The interface would be cut off: the panel stays, and says to open the window again.
            self.embedded.store(false, Ordering::Release);
            self.refused.store(true, Ordering::Release);
        }
    }

    /// Asks the host to fit its window to the panel or the interface. Did it?
    fn resize(&self) -> bool {
        let done = self.host().is_some_and(|h| h.request_resize());
        if done {
            if let Ok(mut s) = self.size.lock() {
                s.1 = s.0;
            }
        }
        done
    }

    /// Is the interface to show in the window now? Wanted, it works here, and the host's window
    /// has its size (asked for here if not: when the host keeps its size, the panel stays).
    fn embed_now(&self) -> bool {
        let _switching = self.switch.lock();
        if !self.embedded.load(Ordering::Acquire) || embed::checked() != Some(true) {
            return false;
        }
        let fits = self.size.lock().is_ok_and(|s| s.1 == EMBEDDED_SIZE);
        if !fits && !self.resize() {
            self.embedded.store(false, Ordering::Release);
            self.refused.store(true, Ordering::Release);
            return false;
        }
        true
    }

    /// Is the panel to show in the window now? Under the same lock as choosing and starting the
    /// interface, so a choice made meanwhile isn't undone by the panel's resize: false when the
    /// interface was chosen (and can show) since `embed_now` said no, for the caller to try again.
    /// Otherwise drops a choice that can't work here and fits the host's window to the panel.
    fn panel_now(&self) -> bool {
        let _switching = self.switch.lock();
        if self.embedded.load(Ordering::Acquire) {
            if embed::checked() == Some(true) && !self.refused.load(Ordering::Acquire) {
                return false;
            }
            // Wanted, but it doesn't work here.
            self.embedded.store(false, Ordering::Release);
        }
        self.resize();
        true
    }

    /// The size to give the host now (and remember having given).
    fn size_now(&self) -> (u32, u32) {
        let size = if self.embedding() { EMBEDDED_SIZE } else { SIZE };
        if let Ok(mut s) = self.size.lock() {
            s.0 = size;
        }
        size
    }

    fn embed_status(&self) -> (bool, bool, bool) {
        let refused = self.refused.load(Ordering::Acquire);
        (embed::checked() == Some(true), self.embedded.load(Ordering::Acquire) || refused, refused)
    }

    /// Tells the page how things stand (and remembers that it has).
    fn embed_message(&self, now: (bool, bool, bool)) -> String {
        if let Ok(mut told) = self.told.lock() {
            *told = Some(now);
        }
        serde_json::json!({ "t": "embed", "ok": now.0, "on": now.1, "reopen": now.2 }).to_string()
    }
}

/// The one message the page sends the editor rather than the plugin.
#[derive(serde::Deserialize)]
#[serde(tag = "t", rename_all = "camelCase")]
enum ToEditor {
    Embed { on: bool },
}

/// Any message's kind.
#[derive(serde::Deserialize)]
struct Kind {
    t: String,
}

impl Handler for Page {
    fn available(&self) -> bool {
        self.host.lock().is_ok_and(|h| h.is_some())
    }

    fn message(&self, text: &str) -> Vec<String> {
        if let Ok(ToEditor::Embed { on }) = serde_json::from_str::<ToEditor>(text) {
            self.set_embedded(on);
            // How it went (the host may have kept its window's size).
            return vec![self.embed_message(self.embed_status())];
        }
        let Some(host) = self.host() else { return Vec::new() };
        let mut out = self.bridge.handle(text, &(&*self.bridge.params, &*host));
        // The page hears when that changes (the check finishing after it loaded, a switch made in
        // the panel), with its next message.
        let ready = serde_json::from_str::<Kind>(text).is_ok_and(|k| k.t == "ready");
        let now = self.embed_status();
        if ready || self.told.lock().is_ok_and(|t| *t != Some(now)) {
            out.push(self.embed_message(now));
        }
        out
    }

    fn info(&self) -> String {
        let (ok, on, reopen) = self.embed_status();
        serde_json::json!({ "embed": { "ok": ok, "on": on, "reopen": reopen } }).to_string()
    }

    fn closed(&self, replaced: bool) {
        self.bridge.editor_closed();
        // The page has gone (not handed over to another one): edits it left waiting for the host
        // were to go with its next message. Sends them while the host's window is still open; a
        // page that reconnects sends from then on too, and the window opening or closing again,
        // or the plugin deactivating, stops this.
        if !replaced {
            if let Some(host) = self.host() {
                self.bridge.drain_later(host);
            }
        }
    }
}

pub struct BrowserEditor {
    page: Arc<Page>,
    server: Arc<Mutex<Option<Server>>>,
    /// The check whether the window helper works here, while it runs, and what stops it.
    check: Mutex<Option<JoinHandle<()>>>,
    check_stop: Arc<AtomicBool>,
}

impl BrowserEditor {
    pub fn new(bridge: Arc<Bridge>) -> Self {
        let page = Page {
            bridge,
            host: Mutex::new(None),
            embedded: AtomicBool::new(embed::chosen()),
            refused: AtomicBool::new(false),
            size: Mutex::new((SIZE, SIZE)),
            switch: Mutex::new(()),
            told: Mutex::new(None),
        };
        Self { page: Arc::new(page), server: Arc::default(), check: Mutex::new(None), check_stop: Arc::default() }
    }
}

impl Drop for BrowserEditor {
    fn drop(&mut self) {
        // Stops the server and waits for its threads (and the check's): the library may be
        // unloaded next.
        if let Ok(mut s) = self.server.lock() {
            s.take();
        }
        self.check_stop.store(true, Ordering::Release);
        if let Some(t) = self.check.lock().ok().and_then(|mut c| c.take()) {
            let _ = t.join();
        }
    }
}

/// Starts the server, if it isn't running; returns the page's address.

fn serve(page: &Arc<Page>, server: &Mutex<Option<Server>>) -> Option<String> {
    let mut s = server.lock().ok()?;
    if s.is_none() {
        match Server::start(page.clone()) {
            Ok(started) => *s = Some(started),
            Err(e) => {
                nih_error!("Could not start the interface's server: {e}");
                return None;
            }
        }
    }
    s.as_ref().map(Server::url)
}

/// Opens the interface in the user's browser (starting the server first, if needed).
fn open(page: &Arc<Page>, server: &Mutex<Option<Server>>, unless_waiting: bool) {
    let Some(url) = serve(page, server) else { return };
    // A page that's open reconnects by itself.
    if unless_waiting && server.lock().ok().is_some_and(|s| s.as_ref().is_some_and(Server::waiting)) {
        return;
    }
    open_url(&url);
}

fn open_url(url: &str) {
    // xdg-open can run for as long as the browser it starts: the shell starts it in the
    // background and is gone at once, so there's no child of ours left to wait for.
    let status = std::process::Command::new("sh")
        .args(["-c", "xdg-open \"$1\" >/dev/null 2>&1 &", "sh", url])
        // Hosts that ship their own libraries point this at them, which can break the browser.
        .env_remove("LD_LIBRARY_PATH")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
    if !status.is_ok_and(|s| s.success()) {
        nih_error!("Could not open the browser (xdg-open). Open {url} yourself.");
    }
}

/// The open window. The host drops it on the thread that opened it.
struct Open {
    page: Arc<Page>,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Drop for Open {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
        // Asked for the interface in the window, which the host wouldn't resize: it opens with
        // the interface's size next time.
        if self.page.refused.swap(false, Ordering::AcqRel) {
            self.page.embedded.store(true, Ordering::Release);
        }
        // The page is told, lets go of its notes (Handler::closed) and waits for the window.
        let host = self.page.host.lock().ok().and_then(|mut h| h.take());
        if let Some(host) = host {
            self.page.bridge.drain_later(host);
        }
    }
}

impl Editor for BrowserEditor {
    fn spawn(&self, parent: ParentWindowHandle, context: Arc<dyn GuiContext>) -> Box<dyn Any + Send> {
        // The page sends what's waiting from now on.
        self.page.bridge.stop_drain();
        if let Ok(mut h) = self.page.host.lock() {
            *h = Some(context);
        }
        // The host made its window the size it was last given.
        if let Ok(mut s) = self.page.size.lock() {
            s.1 = s.0;
        }
        let stop = Arc::new(AtomicBool::new(false));
        let thread = match parent {
            ParentWindowHandle::X11Window(window) => {
                // Whether the window helper works here, found out once (off the host's thread).
                if embed::checked().is_none() {
                    if let Ok(mut c) = self.check.lock() {
                        if c.is_none() {
                            let cancel = self.check_stop.clone();
                            *c = std::thread::Builder::new().name("donkey-embed-check".into()).spawn(move || embed::check(&cancel)).ok();
                        }
                    }
                }
                let (page, server, stopping) = (self.page.clone(), self.server.clone(), stop.clone());
                std::thread::Builder::new().name("donkey-window".into()).spawn(move || show(window, &page, &server, &stopping)).ok()
            }
            _ => {
                open(&self.page, &self.server, true);
                None
            }
        };
        Box::new(Open { page: self.page.clone(), stop, thread })
    }

    fn size(&self) -> (u32, u32) {
        self.page.size_now()
    }

    fn set_scale_factor(&self, _factor: f32) -> bool {
        false
    }

    fn param_value_changed(&self, id: &str, normalized_value: f32) {
        self.page.bridge.host_changed(id, normalized_value);
    }

    fn param_modulation_changed(&self, _id: &str, _modulation_offset: f32) {}

    fn param_values_changed(&self) {
        self.page.bridge.all_changed();
    }
}

/// What the host's window shows while it's open: the interface (by the window helper) or the
/// panel, as the user chooses, switching when they do.
fn show(parent: u32, page: &Arc<Page>, server: &Mutex<Option<Server>>, stop: &AtomicBool) {
    let mut first = true;
    while !stop.load(Ordering::Acquire) {
        // Waits for the check the first time (it takes a moment): what the window shows depends on it.
        while page.embedded.load(Ordering::Acquire) && embed::checked().is_none() && !stop.load(Ordering::Acquire) {
            std::thread::sleep(Duration::from_millis(30));
        }
        if stop.load(Ordering::Acquire) {
            break;
        }
        if page.embed_now() {
            let Some(url) = serve(page, server) else { return };
            let Some(mut helper) = embed::Helper::start(parent, EMBEDDED_SIZE, &format!("{url}&{IN_WINDOW}")) else {
                nih_error!("Could not start the window helper: the interface opens in the browser.");
                page.embedded.store(false, Ordering::Release);
                continue;
            };
            while !stop.load(Ordering::Acquire) && page.embedded.load(Ordering::Acquire) && !helper.stopped() {
                std::thread::sleep(Duration::from_millis(50));
            }
            if helper.stopped() && !stop.load(Ordering::Acquire) {
                // Back to the browser for now (the user's choice stays as it is).
                nih_error!("The window helper stopped: the interface opens in the browser.");
                page.embedded.store(false, Ordering::Release);
            }
            drop(helper);
            first = false;
        } else {
            if !page.panel_now() {
                continue;
            }
            // On opening, a page that's open already reconnects; after the interface was in the
            // window, the browser takes over.
            open(page, server, first);
            first = false;
            let connected = || server.lock().ok().is_some_and(|s| s.as_ref().is_some_and(Server::connected));
            let reopen = || open(page, server, false);
            let offer = || embed::checked() == Some(true);
            let embed_here = || page.set_embedded(true);
            let refused = || page.refused.load(Ordering::Acquire);
            let done = || stop.load(Ordering::Acquire) || page.embedded.load(Ordering::Acquire);
            if let Err(e) = panel::run(parent, &done, &connected, &reopen, &offer, &embed_here, &refused) {
                nih_error!("Could not show the panel: {e}");
                return;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU32;
    use std::sync::Weak;

    /// Stands in for the host's window: asks the editor for its size, as nih-plug does, and
    /// takes it or keeps its own.
    struct Host {
        page: Mutex<Weak<Page>>,
        takes: AtomicBool,
        asked: AtomicU32,
    }

    impl GuiContext for Host {
        fn plugin_api(&self) -> PluginApi {
            PluginApi::Clap
        }
        fn request_resize(&self) -> bool {
            self.asked.fetch_add(1, Ordering::AcqRel);
            if let Some(page) = self.page.lock().unwrap().upgrade() {
                page.size_now();
            }
            self.takes.load(Ordering::Acquire)
        }
        unsafe fn raw_begin_set_parameter(&self, _param: ParamPtr) {}
        unsafe fn raw_set_parameter_normalized(&self, _param: ParamPtr, _normalized: f32) {}
        unsafe fn raw_end_set_parameter(&self, _param: ParamPtr) {}
        fn get_state(&self) -> PluginState {
            unimplemented!()
        }
        fn set_state(&self, _state: PluginState) {}
    }

    fn page(embedded: bool, takes: bool) -> (Arc<Page>, Arc<Host>) {
        let (tx, _rx) = std::sync::mpsc::sync_channel(16);
        let bridge = Arc::new(Bridge::new(Arc::new(crate::params::DonkeyParams::new()), tx, Arc::new(Default::default())));
        let editor = BrowserEditor::new(bridge);
        editor.page.embedded.store(embedded, Ordering::Release);
        let host = Arc::new(Host { page: Mutex::new(Weak::new()), takes: AtomicBool::new(takes), asked: AtomicU32::new(0) });
        *host.page.lock().unwrap() = Arc::downgrade(&editor.page);
        // The host opens its window at the size it's given.
        Editor::size(&editor);
        *editor.page.host.lock().unwrap() = Some(host.clone());
        if let Ok(mut s) = editor.page.size.lock() {
            s.1 = s.0;
        }
        (editor.page.clone(), host)
    }

    #[test]
    fn the_interface_shows_in_the_window_only_once_the_host_has_made_room() {
        let dir = std::env::temp_dir().join(format!("donkey-test-{}", std::process::id()));
        std::env::set_var("XDG_CONFIG_HOME", &dir);
        embed::pass_check();

        // Chosen from the page or the panel, and the host keeps its window's size: the panel
        // stays, the choice is kept for when the window opens again, and the page hears so.
        let (p, host) = page(false, false);
        p.set_embedded(true);
        assert!(!p.embedding());
        assert!(!p.embed_now(), "no helper in the small window");
        assert_eq!(p.embed_status(), (true, true, true));
        assert!(embed::chosen());

        // A host that makes room.
        host.takes.store(true, Ordering::Release);
        p.set_embedded(true);
        assert!(p.embed_now());
        assert_eq!(p.embed_status(), (true, true, false));

        // Opened with the choice saved while the check was still running: the window has the
        // panel's size, so the host is asked first, and its answer counts.
        let (p, host) = page(true, false);
        if let Ok(mut s) = p.size.lock() {
            *s = (SIZE, SIZE);
        }
        assert!(!p.embed_now());
        assert_eq!(host.asked.load(Ordering::Acquire), 1);
        assert_eq!(p.embed_status(), (true, true, true));

        // Opened with the interface's size already: nothing to ask.
        let (p, host) = page(true, false);
        assert!(p.embed_now());
        assert_eq!(host.asked.load(Ordering::Acquire), 0);

        // Chosen while the panel was being put up: the panel gives way, without resizing the
        // window back to its own size, and the interface starts next.
        let (p, host) = page(false, true);
        p.set_embedded(true);
        let asked = host.asked.load(Ordering::Acquire);
        assert!(!p.panel_now());
        assert_eq!(host.asked.load(Ordering::Acquire), asked);
        assert!(p.embed_now());
        // Not chosen (or refused): the panel shows, at its own size.
        let (p, host) = page(false, true);
        assert!(p.panel_now());
        assert_eq!(host.asked.load(Ordering::Acquire), 1);
        assert_eq!(p.size.lock().unwrap().1, SIZE);
        host.takes.store(false, Ordering::Release);
        p.set_embedded(true);
        assert!(p.panel_now(), "a refused choice leaves the panel up");
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// The panel: a few lines of text and a button, drawn with X11's core requests on a connection
/// of its own (the host's toolkit is left alone).
mod panel {
    use super::SIZE;
    use std::error::Error;
    use std::time::Duration;
    use x11rb::connection::Connection;
    use x11rb::protocol::xproto::{
        ChangeGCAux, ConnectionExt, CreateGCAux, CreateWindowAux, EventMask, Rectangle, WindowClass,
    };
    use x11rb::protocol::Event;
    use x11rb::rust_connection::RustConnection;
    use x11rb::COPY_DEPTH_FROM_PARENT;

    const BG: u32 = 0x17181c;
    const TEXT: u32 = 0xeeeeee;
    const DIM: u32 = 0xa8acb8;
    const ACCENT: u32 = 0xf0a63c;
    const ON_ACCENT: u32 = 0x17181c;
    const RAISED: u32 = 0x2c2e35;
    const BUTTON: (i16, i16, u16, u16) = (24, 100, 180, 44);
    /// "Show it in this window", where the window helper works.
    const HERE: (i16, i16, u16, u16) = (216, 100, 200, 44);
    /// Fonts tried in order; every X server has "fixed".
    const FONTS: [&str; 3] = ["-misc-fixed-bold-r-normal--18-*-*-*-*-*-iso8859-1", "9x15bold", "fixed"];

    /// Shows the panel until `done`.
    pub fn run(
        parent: u32,
        done: &dyn Fn() -> bool,
        connected: &dyn Fn() -> bool,
        reopen: &dyn Fn(),
        offer: &dyn Fn() -> bool,
        embed_here: &dyn Fn(),
        refused: &dyn Fn() -> bool,
    ) -> Result<(), Box<dyn Error>> {
        let (conn, _) = RustConnection::connect(None)?;
        let win = conn.generate_id()?;
        let aux = CreateWindowAux::new()
            .background_pixel(BG)
            .event_mask(EventMask::EXPOSURE | EventMask::BUTTON_PRESS | EventMask::BUTTON_RELEASE);
        conn.create_window(COPY_DEPTH_FROM_PARENT, win, parent, 0, 0, SIZE.0 as u16, SIZE.1 as u16, 0, WindowClass::INPUT_OUTPUT, x11rb::COPY_FROM_PARENT, &aux)?;
        let font = conn.generate_id()?;
        let mut have_font = false;
        for name in FONTS {
            if conn.open_font(font, name.as_bytes())?.check().is_ok() {
                have_font = true;
                break;
            }
        }
        let gc = conn.generate_id()?;
        let mut gc_aux = CreateGCAux::new().foreground(TEXT).background(BG);
        if have_font {
            gc_aux = gc_aux.font(font);
        }
        conn.create_gc(gc, win, &gc_aux)?;
        conn.map_window(win)?;
        conn.flush()?;

        let button = |(x, y, w, h): (i16, i16, u16, u16), fill: u32, ink: u32, label: &[u8]| -> Result<(), Box<dyn Error>> {
            conn.change_gc(gc, &ChangeGCAux::new().foreground(fill))?;
            conn.poly_fill_rectangle(win, gc, &[Rectangle { x, y, width: w, height: h }])?;
            if have_font {
                conn.change_gc(gc, &ChangeGCAux::new().foreground(ink).background(fill))?;
                conn.image_text8(win, gc, x + 16, y + 28, label)?;
            }
            Ok(())
        };
        let draw = |is_open: bool, here: bool, refused: bool| -> Result<(), Box<dyn Error>> {
            conn.clear_area(false, win, 0, 0, 0, 0)?;
            if have_font {
                conn.change_gc(gc, &ChangeGCAux::new().foreground(TEXT).background(BG))?;
                conn.image_text8(win, gc, 24, 36, b"Donkey's interface opens in your browser.")?;
                conn.change_gc(gc, &ChangeGCAux::new().foreground(DIM).background(BG))?;
                let state: &[u8] = if refused {
                    b"Close this window and open it again for it."
                } else if is_open {
                    b"It's open in a browser tab now."
                } else {
                    b"It isn't open now."
                };
                conn.image_text8(win, gc, 24, 66, state)?;
            }
            button(BUTTON, ACCENT, ON_ACCENT, if is_open { b"Open it again" } else { b"Open Donkey" })?;
            if here && !refused {
                button(HERE, RAISED, TEXT, b"Show it in this window")?;
            }
            conn.flush()?;
            Ok(())
        };

        let mut shown: Option<(bool, bool, bool)> = None;
        let mut pressed: Option<(i16, i16, u16, u16)> = None;
        let mut ticks = 0u32;
        while !done() {
            let mut redraw = false;
            let here = offer() && !refused();
            while let Some(event) = conn.poll_for_event()? {
                match event {
                    Event::Expose(e) if e.count == 0 => redraw = true,
                    Event::ButtonPress(e) if e.detail == 1 => {
                        pressed = [BUTTON, HERE].into_iter().find(|b| inside(*b, e.event_x, e.event_y));
                    }
                    Event::ButtonRelease(e) if e.detail == 1 => {
                        match pressed {
                            Some(b) if b == BUTTON && inside(b, e.event_x, e.event_y) => reopen(),
                            Some(b) if b == HERE && here && inside(b, e.event_x, e.event_y) => embed_here(),
                            _ => {}
                        }
                        pressed = None;
                    }
                    _ => {}
                }
            }
            // Whether a page is connected, a few times a second.
            ticks = ticks.wrapping_add(1);
            if redraw || ticks.is_multiple_of(10) {
                let now = (connected(), here, refused());
                if redraw || shown != Some(now) {
                    draw(now.0, now.1, now.2)?;
                    shown = Some(now);
                }
            }
            std::thread::sleep(Duration::from_millis(30));
        }
        let _ = conn.destroy_window(win);
        let _ = conn.free_gc(gc);
        if have_font {
            let _ = conn.close_font(font);
        }
        conn.flush()?;
        Ok(())
    }

    fn inside((bx, by, w, h): (i16, i16, u16, u16), x: i16, y: i16) -> bool {
        x >= bx && y >= by && x < bx + w as i16 && y < by + h as i16
    }
}

