//! Embeds the web app (the plugin's interface) in the library on the platforms that show it
//! (in a webview on macOS and Windows, in the browser on Linux): every file of its build
//! (`npm run build`, in ../../dist or $DONKEY_UI_DIR) becomes a static byte slice. Without a
//! build the interface is a page saying so; the plugin still works, with the host's own
//! parameter editor.

use std::path::{Path, PathBuf};
use std::{env, fs};

fn walk(root: &Path, dir: &Path, out: &mut Vec<(String, PathBuf)>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = entries.flatten().map(|e| e.path()).collect();
    entries.sort();
    for path in entries {
        if path.is_dir() {
            walk(root, &path, out);
        } else if path.extension().is_none_or(|e| e != "map") && path.file_name().is_none_or(|n| n != "sw.js") {
            let rel = path.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
            out.push((rel, path));
        }
    }
}

fn main() {
    println!("cargo:rerun-if-env-changed=DONKEY_UI_DIR");
    let os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let dir = env::var_os("DONKEY_UI_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| Path::new(&env::var("CARGO_MANIFEST_DIR").unwrap()).join("../../dist"));
    let mut files = Vec::new();
    if os == "macos" || os == "windows" || os == "linux" {
        println!("cargo:rerun-if-changed={}", dir.display());
        walk(&dir, &dir, &mut files);
    }
    let mut code = String::from("pub static ASSETS: &[(&str, &[u8])] = &[\n");
    for (rel, path) in &files {
        println!("cargo:rerun-if-changed={}", path.display());
        let abs = fs::canonicalize(path).unwrap();
        code.push_str(&format!("    ({rel:?}, include_bytes!({:?})),\n", abs.to_string_lossy()));
    }
    code.push_str("];\n");
    let out = Path::new(&env::var("OUT_DIR").unwrap()).to_path_buf();
    fs::write(out.join("assets.rs"), code).unwrap();

    // Linux: the window helper (plugin/webview, built first), carried for users who opt in to it.
    println!("cargo:rerun-if-env-changed=DONKEY_WEBVIEW_BIN");
    let helper = env::var_os("DONKEY_WEBVIEW_BIN").filter(|_| os == "linux").map(PathBuf::from).filter(|p| p.is_file());
    let code = match helper {
        Some(p) => {
            println!("cargo:rerun-if-changed={}", p.display());
            let abs = fs::canonicalize(&p).unwrap();
            format!("pub static WEBVIEW: Option<&[u8]> = Some(include_bytes!({:?}));\n", abs.to_string_lossy())
        }
        None => "pub static WEBVIEW: Option<&[u8]> = None;\n".to_string(),
    };
    fs::write(out.join("webview.rs"), code).unwrap();
}
