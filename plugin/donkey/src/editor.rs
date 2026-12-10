//! The plugin's window: the web app in the system's webview (WebKit on macOS, WebView2 on
//! Windows), served from the library itself, talking to the plugin through bridge.rs.

use crate::bridge::Bridge;
use crate::ui_assets;
use nih_plug::prelude::*;
use raw_window_handle::{HandleError, HasWindowHandle, RawWindowHandle, WindowHandle};
use std::any::Any;
use std::borrow::Cow;
use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;
use wry::dpi::{LogicalPosition, LogicalSize};
use wry::http::{header::CONTENT_TYPE, Request, Response};
use wry::{Rect, WebContext, WebView, WebViewBuilder};

/// The window's size in logical pixels: room for the web app's tablet layout.
pub const SIZE: (u32, u32) = (1100, 760);

#[cfg(target_os = "windows")]
const START: &str = "https://donkey.localhost/index.html";
#[cfg(not(target_os = "windows"))]
const START: &str = "donkey://localhost/index.html";

fn serve(path: &str) -> Response<Cow<'static, [u8]>> {
    let (status, body, kind) = match ui_assets::find(path) {
        Some((b, kind)) => (200, b, kind),
        None => (404, &b""[..], "text/plain"),
    };
    Response::builder().status(status).header(CONTENT_TYPE, kind).body(Cow::Borrowed(body)).unwrap_or_else(|_| Response::new(Cow::Borrowed(&b""[..])))
}

/// Where the webview keeps its data (presets the user saves, settings). WebView2 needs a writable
/// folder: by default it would use one beside the host's own program.
fn data_dir() -> Option<std::path::PathBuf> {
    #[cfg(target_os = "windows")]
    {
        std::env::var_os("LOCALAPPDATA").map(|d| std::path::PathBuf::from(d).join("Donkey").join("WebView"))
    }
    #[cfg(not(target_os = "windows"))]
    {
        None
    }
}

struct Parent(ParentWindowHandle);

impl HasWindowHandle for Parent {
    fn window_handle(&self) -> Result<WindowHandle<'_>, HandleError> {
        let raw = match self.0 {
            #[cfg(target_os = "macos")]
            ParentWindowHandle::AppKitNsView(view) => {
                let view = std::ptr::NonNull::new(view).ok_or(HandleError::Unavailable)?;
                RawWindowHandle::AppKit(raw_window_handle::AppKitWindowHandle::new(view))
            }
            #[cfg(target_os = "windows")]
            ParentWindowHandle::Win32Hwnd(hwnd) => {
                let hwnd = std::num::NonZeroIsize::new(hwnd as isize).ok_or(HandleError::Unavailable)?;
                RawWindowHandle::Win32(raw_window_handle::Win32WindowHandle::new(hwnd))
            }
            _ => return Err(HandleError::NotSupported),
        };
        // SAFETY: the host keeps its window alive for as long as the editor is open.
        Ok(unsafe { WindowHandle::borrow_raw(raw) })
    }
}

/// The open window. The host drops it on the thread that opened it.
struct Open {
    webview: Rc<RefCell<Option<WebView>>>,
    _context: Box<WebContext>,
    bridge: Arc<Bridge>,
    host: Arc<dyn GuiContext>,
}

// SAFETY: nih-plug only creates and drops editor handles on the host's main thread.
unsafe impl Send for Open {}

impl Drop for Open {
    fn drop(&mut self) {
        // The page's message handler holds on to the webview cell: let go of the webview here.
        if let Ok(mut w) = self.webview.try_borrow_mut() {
            w.take();
        }
        self.bridge.editor_closed();
        // Edits still waiting for the host to take earlier ones were sent on the page's next
        // message, and there won't be one: send them as the host takes the rest.
        if self.bridge.has_waiting() {
            let (bridge, host) = (self.bridge.clone(), self.host.clone());
            std::thread::spawn(move || {
                for _ in 0..500 {
                    bridge.flush(&(&*bridge.params, &*host));
                    if !bridge.has_waiting() {
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
            });
        }
    }
}

pub struct WebEditor {
    pub bridge: Arc<Bridge>,
}

impl Editor for WebEditor {
    fn spawn(&self, parent: ParentWindowHandle, context: Arc<dyn GuiContext>) -> Box<dyn Any + Send> {
        let webview: Rc<RefCell<Option<WebView>>> = Rc::new(RefCell::new(None));
        let bridge = self.bridge.clone();
        let cell = webview.clone();
        let host = context.clone();
        let ipc = move |req: Request<String>| {
            let setter = (&*bridge.params, &*context);
            let replies = bridge.handle(req.body(), &setter);
            if !replies.is_empty() {
                let js: String = replies.iter().map(|m| format!("window.__donkeyReceive&&window.__donkeyReceive({m});")).collect();
                if let Ok(w) = cell.try_borrow() {
                    if let Some(w) = w.as_ref() {
                        let _ = w.evaluate_script(&js);
                    }
                }
            }
        };
        let mut web_context = Box::new(WebContext::new(data_dir()));
        let builder = WebViewBuilder::new_with_web_context(&mut web_context)
            .with_bounds(Rect { position: LogicalPosition::new(0, 0).into(), size: LogicalSize::new(SIZE.0, SIZE.1).into() })
            .with_initialization_script(format!("window.__DONKEY_PLUGIN__={{version:{:?}}};", env!("CARGO_PKG_VERSION")))
            .with_custom_protocol("donkey".into(), |_, req| serve(req.uri().path()))
            .with_ipc_handler(ipc)
            .with_accept_first_mouse(true)
            .with_background_color((23, 24, 28, 255))
            .with_url(START);
        #[cfg(target_os = "windows")]
        let builder = {
            use wry::WebViewBuilderExtWindows;
            builder.with_https_scheme(true)
        };
        match builder.build_as_child(&Parent(parent)) {
            Ok(w) => *webview.borrow_mut() = Some(w),
            Err(e) => nih_error!("Could not open the interface: {e}"),
        }
        Box::new(Open { webview, _context: web_context, bridge: self.bridge.clone(), host })
    }

    fn size(&self) -> (u32, u32) {
        SIZE
    }

    fn set_scale_factor(&self, _factor: f32) -> bool {
        // The webview follows the window's own scale.
        false
    }

    fn param_value_changed(&self, id: &str, normalized_value: f32) {
        self.bridge.host_changed(id, normalized_value);
    }

    fn param_modulation_changed(&self, _id: &str, _modulation_offset: f32) {}

    fn param_values_changed(&self) {
        self.bridge.all_changed();
    }
}
