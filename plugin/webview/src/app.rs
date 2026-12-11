use gdkx11::X11Window;
use gtk::glib;
use gtk::prelude::*;
use std::io::Read;
use std::rc::Rc;
use wry::dpi::{LogicalPosition, LogicalSize};
use webkit2gtk::WebViewExt;
use wry::{Rect, WebContext, WebViewBuilder, WebViewBuilderExtUnix, WebViewExtUnix};
use x11rb::connection::Connection;
use x11rb::protocol::xproto::{ConnectionExt, InputFocus};
use x11rb::rust_connection::RustConnection;

/// Exit codes the plugin tells apart.
const OK: i32 = 0;
const CANT: i32 = 3;
const USAGE: i32 = 2;

pub fn main() -> i32 {
    let args: Vec<String> = std::env::args().skip(1).collect();
    // A blank window on some GPU drivers otherwise (WebKitGTK's DMA-BUF renderer).
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
    // The host's window is an X11 window (XWayland on a Wayland desktop): GTK has to be on X11 too.
    std::env::set_var("GDK_BACKEND", "x11");
    match args.as_slice() {
        [check] if check == "--check" => check_here(),
        [parent, w, h, url] => match (parent.parse::<u32>(), w.parse::<u32>(), h.parse::<u32>()) {
            (Ok(parent), Ok(w), Ok(h)) if parent != 0 => show(parent, w, h, url),
            _ => USAGE,
        },
        _ => USAGE,
    }
}

fn check_here() -> i32 {
    if gtk::init().is_err() || RustConnection::connect(None).is_err() {
        return CANT;
    }
    // A webview can be made (WebKitGTK's own processes start).
    let window = gtk::Window::new(gtk::WindowType::Toplevel);
    let mut context = WebContext::new(None);
    let ok = WebViewBuilder::new_with_web_context(&mut context).with_html("<!doctype html>").build_gtk(&window).is_ok();
    if ok {
        OK
    } else {
        CANT
    }
}

/// Where the window's page keeps its storage (presets the user saves, settings).
fn data_dir() -> Option<std::path::PathBuf> {
    let base = std::env::var_os("XDG_DATA_HOME")
        .map(std::path::PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| std::path::PathBuf::from(h).join(".local/share")))?;
    Some(base.join("donkey").join("webview"))
}

fn show(parent: u32, w: u32, h: u32, url: &str) -> i32 {
    if gtk::init().is_err() {
        return CANT;
    }
    let Ok((conn, _)) = RustConnection::connect(None) else { return CANT };
    let conn = Rc::new(conn);

    let window = gtk::Window::new(gtk::WindowType::Toplevel);
    window.set_decorated(false);
    window.set_default_size(w as i32, h as i32);
    window.set_resizable(false);
    let mut context = WebContext::new(data_dir());
    let webview = WebViewBuilder::new_with_web_context(&mut context)
        .with_bounds(Rect { position: LogicalPosition::new(0, 0).into(), size: LogicalSize::new(w, h).into() })
        .with_background_color((23, 24, 28, 255))
        .with_url(url)
        .build_gtk(&window);
    let Ok(webview) = webview else { return CANT };

    // Into the host's window before it's ever shown, so the window manager never takes it.
    window.realize();
    let Some(xid) = window.window().and_then(|g| g.downcast::<X11Window>().ok()).map(|x| x.xid() as u32) else { return CANT };
    if conn.reparent_window(xid, parent, 0, 0).is_err() || conn.flush().is_err() {
        return CANT;
    }
    window.show_all();

    // No window manager hands it the keyboard inside the host's window: take it on a click.
    let focus = conn.clone();
    window.connect_button_press_event(move |_, _| {
        let _ = focus.set_input_focus(InputFocus::PARENT, xid, x11rb::CURRENT_TIME);
        let _ = focus.flush();
        glib::Propagation::Proceed
    });

    // The plugin closes our standard input when the window goes (or when it does).
    let (tx, rx) = std::sync::mpsc::channel::<()>();
    std::thread::spawn(move || {
        let mut sink = [0u8; 64];
        let mut stdin = std::io::stdin();
        while matches!(stdin.read(&mut sink), Ok(n) if n > 0) {}
        let _ = tx.send(());
    });
    glib::timeout_add_local(std::time::Duration::from_millis(100), move || {
        if rx.try_recv().is_ok() {
            gtk::main_quit();
            return glib::ControlFlow::Break;
        }
        glib::ControlFlow::Continue
    });
    window.connect_destroy(|_| gtk::main_quit());
    // WebKit's own process gone (crashed, or killed for memory): the window would stay blank, so
    // the helper goes too, and the plugin shows the interface in the browser instead.
    webview.webview().connect_web_process_terminated(|_, _| gtk::main_quit());
    gtk::main();
    drop(webview);
    OK
}
