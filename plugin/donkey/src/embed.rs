//! Linux, opt-in: the interface in the host's window, by the window helper (plugin/webview),
//! which this library carries and runs as a program of its own. The plugin never loads GTK.
//!
//! The helper is offered only where it works: it's written out and checked once per process
//! (`donkey-webview --check`: WebKitGTK 4.1 loads and there's an X display). The user's choice
//! is kept in ~/.config/donkey/window.

use std::io::Write;
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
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

/// The helper's contents, as a name (FNV-1a): a rebuilt helper never runs as the one cached.
fn digest(bytes: &[u8]) -> u64 {
    static DIGEST: OnceLock<u64> = OnceLock::new();
    *DIGEST.get_or_init(|| bytes.iter().fold(0xcbf2_9ce4_8422_2325u64, |h, &b| (h ^ b as u64).wrapping_mul(0x0100_0000_01b3)))
}

/// The helper as a program on disk: written next to the user's other caches once per build.
fn program() -> Option<PathBuf> {
    let bytes = helper::WEBVIEW?;
    let base = std::env::var_os("XDG_CACHE_HOME").map(PathBuf::from).or_else(|| home().map(|h| h.join(".cache")))?;
    let dir = base.join("donkey");
    let path = dir.join(format!("donkey-webview-{}-{:016x}", env!("CARGO_PKG_VERSION"), digest(bytes)));
    if std::fs::metadata(&path).is_ok_and(|m| m.len() == bytes.len() as u64) {
        return Some(path);
    }
    std::fs::create_dir_all(&dir).ok()?;
    // Written whole, then renamed: another instance may be starting it, or writing it too (its
    // own file, then: a rename replaces the other's whole).
    static WRITES: AtomicU64 = AtomicU64::new(0);
    let tmp = dir.join(format!(".donkey-webview-{}-{}", std::process::id(), WRITES.fetch_add(1, Ordering::Relaxed)));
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
            // Written meanwhile by another instance?
            std::fs::metadata(&path).is_ok_and(|m| m.len() == bytes.len() as u64).then_some(path)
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

/// Finds out whether the interface can be shown in the host's window here, once per process
/// (checked() then says). Stops early, finding out nothing, once `cancel` is set.
pub fn check(cancel: &AtomicBool) {
    if AVAILABLE.get().is_none() {
        if let Some(ok) = run_check(cancel) {
            let _ = AVAILABLE.set(ok);
        }
    }
}

fn run_check(cancel: &AtomicBool) -> Option<bool> {
    if std::env::var_os("DISPLAY").is_none() {
        return Some(false);
    }
    let Some(path) = program() else { return Some(false) };
    let Ok(mut child) = command(&path).arg("--check").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn() else {
        return Some(false);
    };
    let start = Instant::now();
    loop {
        let result = match child.try_wait() {
            Ok(Some(status)) => return Some(status.success()),
            _ if cancel.load(Ordering::Acquire) => None,
            Ok(None) if start.elapsed() < CHECK_TIME => {
                std::thread::sleep(Duration::from_millis(30));
                continue;
            }
            _ => Some(false),
        };
        let _ = child.kill();
        let _ = child.wait();
        return result;
    }
}

/// Whether the check has finished, and how.
pub fn checked() -> Option<bool> {
    AVAILABLE.get().copied()
}

/// Tests: as if the check had passed.
#[cfg(test)]
pub fn pass_check() {
    let _ = AVAILABLE.set(true);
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
