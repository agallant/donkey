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
        embed::choose(on);
        self.embedded.store(on, Ordering::Release);
        self.resize();
    }

    /// Asks the host to fit its window to the panel or the interface.
    fn resize(&self) {
        if let Some(h) = self.host() {
            h.request_resize();
        }
    }
}

/// The one message the page sends the editor rather than the plugin.
#[derive(serde::Deserialize)]
#[serde(tag = "t", rename_all = "camelCase")]
enum ToEditor {
    Embed { on: bool },
}

impl Handler for Page {
    fn available(&self) -> bool {
        self.host.lock().is_ok_and(|h| h.is_some())
    }

    fn message(&self, text: &str) -> Vec<String> {
        if let Ok(ToEditor::Embed { on }) = serde_json::from_str::<ToEditor>(text) {
            self.set_embedded(on);
            return Vec::new();
        }
        let Some(host) = self.host() else { return Vec::new() };
        self.bridge.handle(text, &(&*self.bridge.params, &*host))
    }

    fn info(&self) -> String {
        serde_json::json!({ "embed": { "ok": embed::checked() == Some(true), "on": self.embedded.load(Ordering::Acquire) } }).to_string()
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
    /// The check whether the window helper works here, while it runs.
    check: Mutex<Option<JoinHandle<()>>>,
}

impl BrowserEditor {
    pub fn new(bridge: Arc<Bridge>) -> Self {
        let page = Page { bridge, host: Mutex::new(None), embedded: AtomicBool::new(embed::chosen()) };
        Self { page: Arc::new(page), server: Arc::default(), check: Mutex::new(None) }
    }
}

impl Drop for BrowserEditor {
    fn drop(&mut self) {
        // Stops the server and waits for its threads (and the check's): the library may be
        // unloaded next.
        if let Ok(mut s) = self.server.lock() {
            s.take();
        }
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
        let stop = Arc::new(AtomicBool::new(false));
        let thread = match parent {
            ParentWindowHandle::X11Window(window) => {
                // Whether the window helper works here, found out once (off the host's thread).
                if embed::checked().is_none() {
                    if let Ok(mut c) = self.check.lock() {
                        if c.is_none() {
                            *c = std::thread::Builder::new().name("donkey-embed-check".into()).spawn(|| {
                                let _ = embed::available();
                            }).ok();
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
        if self.page.embedding() {
            EMBEDDED_SIZE
        } else {
            SIZE
        }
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
        if page.embedded.load(Ordering::Acquire) && embed::available() {
            page.resize();
            let Some(url) = serve(page, server) else { return };
            let Some(mut helper) = embed::Helper::start(parent, EMBEDDED_SIZE, &url) else {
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
            if page.embedded.load(Ordering::Acquire) {
                // Wanted, but it doesn't work here.
                page.embedded.store(false, Ordering::Release);
            }
            page.resize();
            // On opening, a page that's open already reconnects; after the interface was in the
            // window, the browser takes over.
            open(page, server, first);
            first = false;
            let connected = || server.lock().ok().is_some_and(|s| s.as_ref().is_some_and(Server::connected));
            let reopen = || open(page, server, false);
            let offer = || embed::checked() == Some(true);
            let embed_here = || page.set_embedded(true);
            let done = || stop.load(Ordering::Acquire) || page.embedded.load(Ordering::Acquire);
            if let Err(e) = panel::run(parent, &done, &connected, &reopen, &offer, &embed_here) {
                nih_error!("Could not show the panel: {e}");
                return;
            }
        }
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
        let draw = |is_open: bool, here: bool| -> Result<(), Box<dyn Error>> {
            conn.clear_area(false, win, 0, 0, 0, 0)?;
            if have_font {
                conn.change_gc(gc, &ChangeGCAux::new().foreground(TEXT).background(BG))?;
                conn.image_text8(win, gc, 24, 36, b"Donkey's interface opens in your browser.")?;
                conn.change_gc(gc, &ChangeGCAux::new().foreground(DIM).background(BG))?;
                let state: &[u8] = if is_open { b"It's open in a browser tab now." } else { b"It isn't open now." };
                conn.image_text8(win, gc, 24, 66, state)?;
            }
            button(BUTTON, ACCENT, ON_ACCENT, if is_open { b"Open it again" } else { b"Open Donkey" })?;
            if here {
                button(HERE, RAISED, TEXT, b"Show it in this window")?;
            }
            conn.flush()?;
            Ok(())
        };

        let mut shown: Option<(bool, bool)> = None;
        let mut pressed: Option<(i16, i16, u16, u16)> = None;
        let mut ticks = 0u32;
        while !done() {
            let mut redraw = false;
            let here = offer();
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
                let now = (connected(), here);
                if redraw || shown != Some(now) {
                    draw(now.0, now.1)?;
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

