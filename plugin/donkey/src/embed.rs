//! Linux, opt-in: the interface in the host's window, by the window helper (plugin/webview),
//! which this library carries and runs as a program of its own. The plugin never loads GTK.
//!
//! The helper is offered only where it works: it's written out and checked once per process
//! (`donkey-webview --check`: WebKitGTK 4.1 loads and there's an X display). The user's choice
//! is kept in ~/.config/donkey/window.

use std::io::Write;
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

mod helper {
    include!(concat!(env!("OUT_DIR"), "/webview.rs"));
}

/// How long the check may take (WebKitGTK starts its own processes).
const CHECK_TIME: Duration = Duration::from_secs(15);

fn home() -> Option<PathBuf> {
    std::env::var_os("HOME").map(PathBuf::from)
}

fn config_file() -> Option<PathBuf> {
    let base = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).or_else(|| home().map(|h| h.join(".config")))?;
    Some(base.join("donkey").join("window"))
}

/// Has the user chosen the host's window over the browser?
pub fn chosen() -> bool {
    config_file().and_then(|f| std::fs::read_to_string(f).ok()).is_some_and(|s| s.trim() == "embedded")
}

pub fn choose(embedded: bool) {
    let Some(f) = config_file() else { return };
    if let Some(dir) = f.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(f, if embedded { "embedded\n" } else { "browser\n" });
}

/// The helper as a program on disk: written next to the user's other caches once per version.
fn program() -> Option<PathBuf> {
    let bytes = helper::WEBVIEW?;
    let base = std::env::var_os("XDG_CACHE_HOME").map(PathBuf::from).or_else(|| home().map(|h| h.join(".cache")))?;
    let dir = base.join("donkey");
    let path = dir.join(format!("donkey-webview-{}-{}", env!("CARGO_PKG_VERSION"), bytes.len()));
    if std::fs::metadata(&path).is_ok_and(|m| m.len() == bytes.len() as u64) {
        return Some(path);
    }
    std::fs::create_dir_all(&dir).ok()?;
    // Written whole, then renamed: another instance may be starting it.
    let tmp = dir.join(format!(".donkey-webview-{}", std::process::id()));
    let write = || -> std::io::Result<()> {
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o755).open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        std::fs::rename(&tmp, &path)
    };
    match write() {
        Ok(()) => Some(path),
        Err(_) => {
            let _ = std::fs::remove_file(&tmp);
            None
        }
    }
}

/// Runs a program the way the helper is run: without the host's own libraries in its way.
fn command(path: &PathBuf) -> Command {
    let mut c = Command::new(path);
    c.env_remove("LD_LIBRARY_PATH").env_remove("LD_PRELOAD");
    c
}

static AVAILABLE: OnceLock<bool> = OnceLock::new();

/// Can the interface be shown in the host's window here? (Checked once, the first time.)
pub fn available() -> bool {
    *AVAILABLE.get_or_init(|| {
        if std::env::var_os("DISPLAY").is_none() {
            return false;
        }
        let Some(path) = program() else { return false };
        let Ok(mut child) = command(&path).arg("--check").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn() else {
            return false;
        };
        let start = Instant::now();
        loop {
            match child.try_wait() {
                Ok(Some(status)) => return status.success(),
                Ok(None) if start.elapsed() < CHECK_TIME => std::thread::sleep(Duration::from_millis(50)),
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return false;
                }
            }
        }
    })
}

/// Whether the check has finished, and how.
pub fn checked() -> Option<bool> {
    AVAILABLE.get().copied()
}

/// The helper, showing the page in a window of the host's.
pub struct Helper {
    child: Child,
    stdin: Option<ChildStdin>,
}

impl Helper {
    pub fn start(parent: u32, size: (u32, u32), url: &str) -> Option<Self> {
        let path = program()?;
        let mut child = command(&path)
            .args([parent.to_string(), size.0.to_string(), size.1.to_string(), url.to_string()])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let stdin = child.stdin.take();
        Some(Self { child, stdin })
    }

    /// Has it stopped by itself (crashed, or couldn't show the window)?
    pub fn stopped(&mut self) -> bool {
        !matches!(self.child.try_wait(), Ok(None))
    }
}

impl Drop for Helper {
    fn drop(&mut self) {
        // Closing its standard input tells it to go; it's made to if it doesn't, soon.
        self.stdin.take();
        let start = Instant::now();
        while matches!(self.child.try_wait(), Ok(None)) && start.elapsed() < Duration::from_millis(1500) {
            std::thread::sleep(Duration::from_millis(20));
        }
        if matches!(self.child.try_wait(), Ok(None)) {
            let _ = self.child.kill();
        }
        let _ = self.child.wait();
    }
}
