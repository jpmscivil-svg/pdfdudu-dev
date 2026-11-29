// PDF Dudu for Windows: a window around the same web app as the Android version (../dist, built from
// app/src/main/assets/www) plus the native parts: Save dialog with a checked write, Windows OCR, opening
// files from Explorer, About/releases, and the unsaved-changes question on close.
// The app has no network code: the page is locked down by CSP and cannot navigate anywhere else.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Emitter, Manager, Theme, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

mod ocr;

const RELEASES: &str = "https://github.com/jpmscivil-svg/pdfdudu-dev/releases/latest";
const MAX_OPEN: u64 = 512 * 1024 * 1024;

#[derive(Clone, Serialize)]
struct OpenFile { name: String, token: String }

#[derive(Default)]
struct Files { ready: bool, queued: Vec<OpenFile>, paths: HashMap<String, PathBuf> }

#[derive(Default)]
struct State {
    files: Mutex<Files>,
    close_asked: Mutex<Option<Instant>>,
    ocr_busy: AtomicBool,
}

static TOKENS: AtomicU64 = AtomicU64::new(1);

fn is_pdf(p: &Path) -> bool {
    p.is_file() && p.extension().map_or(false, |e| e.eq_ignore_ascii_case("pdf"))
}

/// PDFs named on a command line (Explorer "Open with", double-click, or a second launch)
fn offer_files(app: &AppHandle, args: &[String], cwd: Option<&str>) {
    let found: Vec<PathBuf> = args.iter().skip(1)
        .filter(|a| !a.starts_with('-'))
        .map(|a| { let p = PathBuf::from(a); match (p.is_relative(), cwd) { (true, Some(c)) => Path::new(c).join(p), _ => p } })
        .filter(|p| is_pdf(p)).collect();
    if found.is_empty() { return; }
    let st = app.state::<State>();
    let mut f = st.files.lock().unwrap();
    let mut new = Vec::new();
    for p in found {
        let token = format!("f{}", TOKENS.fetch_add(1, Ordering::Relaxed));
        let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "document.pdf".into());
        f.paths.insert(token.clone(), p);
        new.push(OpenFile { name, token });
    }
    if f.ready { drop(f); let _ = app.emit("dudu-open", new); } else { f.queued.extend(new); }
}

#[tauri::command]
fn js_ready(state: tauri::State<'_, State>) -> Vec<OpenFile> {
    let mut f = state.files.lock().unwrap();
    f.ready = true;
    std::mem::take(&mut f.queued)
}

#[tauri::command]
fn take_open_file(state: tauri::State<'_, State>, token: String) -> Result<Response, String> {
    let path = state.files.lock().unwrap().paths.remove(&token).ok_or("unknown")?;
    let len = fs::metadata(&path).map_err(|_| "missing")?.len();
    if len > MAX_OPEN { return Err("too_big".into()); }
    fs::read(&path).map(Response::new).map_err(|_| "read".into())
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Some(v) = std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v); i += 3; continue;
            }
        }
        out.push(b[i]); i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// A safe default file name for the Save dialog (Windows forbids some characters)
fn clean_name(raw: &str) -> String {
    let n: String = raw.chars().map(|c| if r#"<>:"/\|?*"#.contains(c) || c.is_control() { '_' } else { c }).collect();
    let n = n.trim().trim_end_matches('.').to_string();
    let n = if n.is_empty() { "document.pdf".to_string() } else { n };
    if n.to_ascii_lowercase().ends_with(".pdf") { n } else { format!("{n}.pdf") }
}

/// Writes next to the destination first, reads it back, then replaces the destination in one step and
/// reads that back too. A failure before the replace leaves the destination exactly as it was.
/// Results: saved | saved_unverified | mismatch | locked | error
fn write_checked(dest: &Path, bytes: &[u8]) -> &'static str {
    let (Some(dir), Some(fname)) = (dest.parent(), dest.file_name()) else { return "error" };
    let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let tmp = dir.join(format!("~{}.{}.pdfdudu-tmp", fname.to_string_lossy(), stamp));
    let wrote = (|| -> std::io::Result<()> {
        let mut f = OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()
    })();
    let fail = |code| { let _ = fs::remove_file(&tmp); code };
    if let Err(e) = wrote { return fail(if e.kind() == std::io::ErrorKind::PermissionDenied { "locked" } else { "error" }); }
    match fs::read(&tmp) { Ok(b) if b == bytes => {}, _ => return fail("error") }
    if let Err(e) = fs::rename(&tmp, dest) {
        // 5 = access denied (read-only, or open elsewhere), 32/33 = in use by another program
        return fail(if matches!(e.raw_os_error(), Some(5) | Some(32) | Some(33)) || e.kind() == std::io::ErrorKind::PermissionDenied { "locked" } else { "error" });
    }
    match fs::read(dest) { Ok(b) if b == bytes => "saved", Ok(_) => "mismatch", Err(_) => "saved_unverified" }
}

#[tauri::command]
async fn save_pdf(app: AppHandle, request: Request<'_>) -> Result<String, String> {
    let InvokeBody::Raw(bytes) = request.body() else { return Ok("error".into()) };
    let bytes = bytes.clone();
    let name = clean_name(&percent_decode(request.headers().get("x-filename").and_then(|v| v.to_str().ok()).unwrap_or("document.pdf")));
    let dest: Option<PathBuf> = {
        #[cfg(feature = "selftest")]
        let forced = std::env::var("PDFDUDU_SELFTEST_SAVE").ok().map(PathBuf::from);
        #[cfg(not(feature = "selftest"))]
        let forced: Option<PathBuf> = None;
        match forced {
            Some(p) => Some(p),
            None => {
                let mut d = app.dialog().file().set_title("Save PDF").set_file_name(&name).add_filter("PDF document", &["pdf"]);
                if let Some(w) = app.get_webview_window("main") { d = d.set_parent(&w); }
                let picked = tauri::async_runtime::spawn_blocking(move || d.blocking_save_file()).await.map_err(|_| "dialog")?;
                picked.and_then(|p| p.into_path().ok())
            }
        }
    };
    let Some(mut dest) = dest else { return Ok("cancelled".into()) };
    if dest.extension().is_none() { dest.set_extension("pdf"); }
    let r = tauri::async_runtime::spawn_blocking(move || write_checked(&dest, &bytes)).await.map_err(|_| "error")?;
    Ok(r.into())
}

#[tauri::command]
async fn ocr_image(state: tauri::State<'_, State>, request: Request<'_>) -> Result<String, String> {
    let InvokeBody::Raw(jpg) = request.body() else { return Err("image".into()) };
    if state.ocr_busy.swap(true, Ordering::SeqCst) { return Err("busy".into()); }
    let jpg = jpg.clone();
    let r = tauri::async_runtime::spawn_blocking(move || ocr::run(&jpg)).await.unwrap_or_else(|_| Err("ocr".into()));
    state.ocr_busy.store(false, Ordering::SeqCst);
    r
}

#[tauri::command]
fn open_releases(app: AppHandle) -> Result<(), String> {
    app.opener().open_url(RELEASES, None::<&str>).map_err(|e| e.to_string())
}

#[tauri::command]
fn set_theme(window: tauri::WebviewWindow, dark: bool) {
    let _ = window.set_theme(Some(if dark { Theme::Dark } else { Theme::Light }));
}

/// Called by the page after the window's close button: closes at once if nothing is unsaved, otherwise asks.
#[tauri::command]
async fn close_window(app: AppHandle, window: tauri::WebviewWindow, dirty: bool) {
    *app.state::<State>().close_asked.lock().unwrap() = None;
    if dirty {
        let d = app.dialog()
            .message("Your changes to this PDF are not saved. A draft is kept, and PDF Dudu will offer to recover it next time.")
            .title("Leave without saving?").kind(MessageDialogKind::Warning).parent(&window)
            .buttons(MessageDialogButtons::OkCancelCustom("Leave".into(), "Stay".into()));
        let leave = tauri::async_runtime::spawn_blocking(move || d.blocking_show()).await.unwrap_or(false);
        if !leave { return; }
    }
    let _ = window.destroy();
}

#[tauri::command]
fn selftest_done(app: AppHandle, report: String) -> Result<(), String> {
    #[cfg(feature = "selftest")]
    if let Ok(out) = std::env::var("PDFDUDU_SELFTEST") {
        fs::write(out, report).map_err(|e| e.to_string())?;
        app.exit(0);
        return Ok(());
    }
    let _ = (app, report);
    Err("not a test build".into())
}

fn version(app: &AppHandle) -> String {
    format!("{} (build {}) for Windows", app.package_info().version, option_env!("BUILD_NUMBER").unwrap_or("local"))
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            offer_files(app, &argv, Some(&cwd));
            if let Some(w) = app.get_webview_window("main") { let _ = w.unminimize(); let _ = w.set_focus(); }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(State::default())
        .invoke_handler(tauri::generate_handler![js_ready, take_open_file, save_pdf, ocr_image, open_releases, set_theme, close_window, selftest_done])
        .setup(|app| {
            let h = app.handle().clone();
            let info = serde_json::json!({ "version": version(&h) });
            #[allow(unused_mut)]
            let mut init = format!("window.__DUDU_DESKTOP__ = Object.freeze({info});");
            #[cfg(feature = "selftest")]
            if std::env::var("PDFDUDU_SELFTEST").is_ok() {
                init.push_str(include_str!("../../selftest.js"));
                std::thread::spawn(|| {   // a stuck test must not hang CI
                    std::thread::sleep(Duration::from_secs(150));
                    if let Ok(out) = std::env::var("PDFDUDU_SELFTEST") { let _ = fs::write(out, r#"{"timeout":true}"#); }
                    std::process::exit(2);
                });
            }
            let w = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("PDF Dudu")
                .inner_size(1180.0, 880.0)
                .min_inner_size(420.0, 560.0)
                .initialization_script(&init)
                .disable_drag_drop_handler()   // the page handles dropped PDFs itself
                .on_navigation(|url| url.host_str() == Some("tauri.localhost") || url.scheme() == "tauri")
                .build()?;
            let wh = h.clone();
            w.on_window_event(move |e| {
                if let WindowEvent::CloseRequested { api, .. } = e {
                    let st = wh.state::<State>();
                    let mut asked = st.close_asked.lock().unwrap();
                    // If the page did not answer the last request within 5 s (stuck), let the window close
                    if asked.map_or(true, |t| t.elapsed() < Duration::from_secs(5)) {
                        api.prevent_close();
                        if asked.is_none() { *asked = Some(Instant::now()); }
                        let _ = wh.emit_to("main", "dudu-close", ());
                    }
                }
            });
            let args: Vec<String> = std::env::args().collect();
            offer_files(&h, &args, None);
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("PDF Dudu could not start");
}
