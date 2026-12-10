//! The web app (the plugin's interface), embedded in the library by build.rs, for the editors to
//! serve: the webview on macOS and Windows, the local server on Linux.

mod files {
    include!(concat!(env!("OUT_DIR"), "/assets.rs"));
}

/// The page shown when the plugin was built without the web app.
pub const MISSING: &str = "<!doctype html><meta charset=utf-8><title>Donkey</title><body style=\"font:16px system-ui;background:#17181c;color:#eee;padding:2em\">This build of the plugin has no interface: build the web app (npm run build) before the plugin. Every setting is still in the host's parameter list.";

pub fn mime(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "webmanifest" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "woff2" => "font/woff2",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

/// A file of the web app by its path ("" or "/" is index.html), with its type; index.html is
/// always there (the MISSING page without a build).
pub fn find(path: &str) -> Option<(&'static [u8], &'static str)> {
    let path = path.trim_start_matches('/');
    let path = if path.is_empty() { "index.html" } else { path };
    let found = files::ASSETS.iter().find(|(p, _)| *p == path).map(|(_, b)| *b);
    match found {
        Some(b) => Some((b, mime(path))),
        None if path == "index.html" => Some((MISSING.as_bytes(), mime(path))),
        None => None,
    }
}
