//! donkey-webview: the plugin's interface in a WebKitGTK window, placed in the host's window, for
//! Linux users who opt in to it (plugin/donkey/src/embed.rs starts it). It shows the same page as
//! the browser tab, from the plugin's own server, so the plugin itself never loads GTK.
//!
//! `donkey-webview --check` says whether it can run here (exit code 0): WebKitGTK 4.1 and GTK 3
//! load, and there's an X display. `donkey-webview <parent window> <width> <height> <address>`
//! shows the page in that window until its standard input closes (the plugin holds the other end).

#[cfg(target_os = "linux")]
mod app;

fn main() {
    #[cfg(target_os = "linux")]
    std::process::exit(app::main());
    #[cfg(not(target_os = "linux"))]
    std::process::exit(2);
}
