//! The plugin's interface on Linux: the web app in the user's own browser, served by the plugin
//! (local_server.rs), and a small panel in the host's window that opens it.
//!
//! The browser opens when the host shows the plugin's window, unless a page is open already; the
//! panel opens it again if it was closed. The page works while the host's window is open (the
//! window holds the host's context, as on macOS and Windows): when it closes, the page says so and
//! reconnects when it opens again. The server runs until the plugin goes.

use crate::bridge::Bridge;
use crate::local_server::{Handler, Server};
use nih_plug::prelude::*;
use std::any::Any;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;

/// The panel's size in the host's window.
pub const SIZE: (u32, u32) = (440, 168);

/// Hands the page's messages to the bridge, as the webview's IPC does on macOS and Windows.
struct Page {
    bridge: Arc<Bridge>,
    /// The host's context while its window is open. (Held only that long: it holds the plugin,
    /// which holds this.)
    host: Mutex<Option<Arc<dyn GuiContext>>>,
}

impl Page {
    fn host(&self) -> Option<Arc<dyn GuiContext>> {
        self.host.lock().ok().and_then(|h| h.clone())
    }
}

impl Handler for Page {
    fn available(&self) -> bool {
        self.host.lock().is_ok_and(|h| h.is_some())
    }

    fn message(&self, text: &str) -> Vec<String> {
        let Some(host) = self.host() else { return Vec::new() };
        self.bridge.handle(text, &(&*self.bridge.params, &*host))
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
}

impl BrowserEditor {
    pub fn new(bridge: Arc<Bridge>) -> Self {
        Self { page: Arc::new(Page { bridge, host: Mutex::new(None) }), server: Arc::default() }
    }
}

impl Drop for BrowserEditor {
    fn drop(&mut self) {
        // Stops the server and waits for its threads: the library may be unloaded next.
        if let Ok(mut s) = self.server.lock() {
            s.take();
        }
    }
}

/// Opens the interface in the user's browser (starting the server first, if needed).
fn open(page: &Arc<Page>, server: &Mutex<Option<Server>>, unless_waiting: bool) {
    let Ok(mut s) = server.lock() else { return };
    if s.is_none() {
        match Server::start(page.clone()) {
            Ok(started) => *s = Some(started),
            Err(e) => {
                nih_error!("Could not start the interface's server: {e}");
                return;
            }
        }
    }
    let Some(s) = s.as_ref() else { return };
    // A page that's open reconnects by itself.
    if unless_waiting && s.waiting() {
        return;
    }
    open_url(&s.url());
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
        open(&self.page, &self.server, true);
        let stop = Arc::new(AtomicBool::new(false));
        let thread = match parent {
            ParentWindowHandle::X11Window(window) => {
                let (page, server, stopping) = (self.page.clone(), self.server.clone(), stop.clone());
                std::thread::Builder::new()
                    .name("donkey-panel".into())
                    .spawn(move || {
                        let connected = || server.lock().ok().is_some_and(|s| s.as_ref().is_some_and(Server::connected));
                        let reopen = || open(&page, &server, false);
                        if let Err(e) = panel::run(window, &stopping, &connected, &reopen) {
                            nih_error!("Could not show the panel: {e}");
                        }
                    })
                    .ok()
            }
            _ => None,
        };
        Box::new(Open { page: self.page.clone(), stop, thread })
    }

    fn size(&self) -> (u32, u32) {
        SIZE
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

/// The panel: a few lines of text and a button, drawn with X11's core requests on a connection
/// of its own (the host's toolkit is left alone).
mod panel {
    use super::SIZE;
    use std::error::Error;
    use std::sync::atomic::{AtomicBool, Ordering};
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
    const BUTTON: (i16, i16, u16, u16) = (24, 100, 200, 44);
    /// Fonts tried in order; every X server has "fixed".
    const FONTS: [&str; 3] = ["-misc-fixed-bold-r-normal--18-*-*-*-*-*-iso8859-1", "9x15bold", "fixed"];

    pub fn run(parent: u32, stop: &AtomicBool, connected: &dyn Fn() -> bool, reopen: &dyn Fn()) -> Result<(), Box<dyn Error>> {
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

        let draw = |is_open: bool| -> Result<(), Box<dyn Error>> {
            conn.clear_area(false, win, 0, 0, 0, 0)?;
            if have_font {
                conn.change_gc(gc, &ChangeGCAux::new().foreground(TEXT).background(BG))?;
                conn.image_text8(win, gc, 24, 36, b"Donkey's interface opens in your browser.")?;
                conn.change_gc(gc, &ChangeGCAux::new().foreground(DIM).background(BG))?;
                let state: &[u8] = if is_open { b"It's open in a browser tab now." } else { b"It isn't open now." };
                conn.image_text8(win, gc, 24, 66, state)?;
            }
            let (x, y, w, h) = BUTTON;
            conn.change_gc(gc, &ChangeGCAux::new().foreground(ACCENT))?;
            conn.poly_fill_rectangle(win, gc, &[Rectangle { x, y, width: w, height: h }])?;
            if have_font {
                conn.change_gc(gc, &ChangeGCAux::new().foreground(ON_ACCENT).background(ACCENT))?;
                let label: &[u8] = if is_open { b"Open it again" } else { b"Open Donkey" };
                conn.image_text8(win, gc, x + 20, y + 28, label)?;
            }
            conn.flush()?;
            Ok(())
        };

        let mut shown: Option<bool> = None;
        let mut pressed = false;
        let mut ticks = 0u32;
        while !stop.load(Ordering::Acquire) {
            let mut redraw = false;
            while let Some(event) = conn.poll_for_event()? {
                match event {
                    Event::Expose(e) if e.count == 0 => redraw = true,
                    Event::ButtonPress(e) if e.detail == 1 => pressed = inside(e.event_x, e.event_y),
                    Event::ButtonRelease(e) if e.detail == 1 => {
                        if pressed && inside(e.event_x, e.event_y) {
                            reopen();
                        }
                        pressed = false;
                    }
                    _ => {}
                }
            }
            // Whether a page is connected, a few times a second.
            ticks = ticks.wrapping_add(1);
            if redraw || ticks.is_multiple_of(10) {
                let is_open = connected();
                if redraw || shown != Some(is_open) {
                    draw(is_open)?;
                    shown = Some(is_open);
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

    fn inside(x: i16, y: i16) -> bool {
        let (bx, by, w, h) = BUTTON;
        x >= bx && y >= by && x < bx + w as i16 && y < by + h as i16
    }
}
