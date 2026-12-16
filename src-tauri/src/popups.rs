//! The small download windows: "New download" before a browser download starts, a progress
//! window for each download the user started, and "Download complete". They have no native frame:
//! popup.html draws 4RT's own title bar (drag area, minimize, close) and sizes the window to its card.
//! They all load `popup.html`; `window.__4RT_POPUP = {kind, id}` says what to show.

use crate::engine::{target_dir, Engine};
use crate::model::{AddDownloadRequest, DownloadItem};
use crate::util::{category_for, detect_source, filename_from_url};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

#[derive(Default)]
pub struct Popups {
    /// Browser downloads waiting for "Start download" / "Download later" / "Cancel".
    pending: Mutex<HashMap<String, AddDownloadRequest>>,
    /// Downloads the user started one by one: they get a progress window and,
    /// at the end, the "Download complete" window.
    watched: Mutex<HashSet<String>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PendingView {
    pub url: String,
    pub filename: String,
    pub category: String,
    /// Where the file goes if nothing is changed.
    pub save_dir: String,
    /// The default download folder (category folders live inside it).
    pub base_dir: String,
    pub auto_categorize: bool,
    pub source_label: String,
}

const MAX_PENDING: usize = 20;

/// First guess for the window sizes (logical pixels, title bar included) in the default theme:
/// "New download" and the progress / complete cards. popup.js corrects the height after layout.
const START_SIZE: (f64, f64) = (480.0, 248.0);
const CARD_SIZE: (f64, f64) = (480.0, 224.0);

fn open_window(engine: &Engine, label: &str, kind: &str, id: &str, title: &str, size: (f64, f64), on_top: bool) {
    let app = &engine.app;
    if let Some(win) = app.get_webview_window(label) {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus(); // asked for by the user (double-click, same link again)
        return;
    }
    let (light, (r, g, b)) = crate::themes::window_look(&engine.settings.lock().unwrap().theme);
    let init = format!(
        "window.__4RT_POPUP = {{ kind: {}, id: {} }};",
        serde_json::to_string(kind).unwrap_or_default(),
        serde_json::to_string(id).unwrap_or_default()
    );
    let built = WebviewWindowBuilder::new(app, label, WebviewUrl::App("popup.html".into()))
        .title(title)
        // No native frame: popup.html has its own title bar, like the main window. The sizes below
        // are only a first guess for the default theme; popup.js sets the exact height once the page
        // is laid out (another theme, an error line, the details panel).
        .decorations(false)
        .inner_size(size.0, size.1)
        .min_inner_size(360.0, 160.0)
        .resizable(true)
        .maximizable(false)
        .center()
        // Comes to the front by itself; popup.js keeps the main buttons disabled for a moment so
        // an Enter meant for another program does not start a download.
        .focused(true)
        .always_on_top(on_top)
        .theme(Some(if light { tauri::Theme::Light } else { tauri::Theme::Dark }))
        .background_color(tauri::window::Color(r, g, b, 255))
        .initialization_script(&init)
        .build();
    if let Err(e) = built {
        eprintln!("[4RT] could not open the {kind} window: {e}");
    }
}

pub fn progress_label(id: &str) -> String {
    format!("progress-{id}")
}

impl Popups {
    pub fn view(&self, engine: &Engine, token: &str) -> Option<PendingView> {
        let req = self.pending.lock().unwrap().get(token).cloned()?;
        let settings = engine.settings.lock().unwrap().clone();
        let filename = req
            .filename
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| filename_from_url(&req.url));
        let category = category_for(&filename, false, false).to_string();
        let save_dir = if settings.auto_categorize {
            target_dir(&settings.download_dir, &category)
        } else {
            settings.download_dir.clone().into()
        };
        Some(PendingView {
            url: req.url.clone(),
            filename,
            category,
            save_dir: save_dir.to_string_lossy().into_owned(),
            base_dir: settings.download_dir,
            auto_categorize: settings.auto_categorize,
            source_label: detect_source(&req.url).0.to_string(),
        })
    }

    pub fn pending_request(&self, token: &str) -> Option<AddDownloadRequest> {
        self.pending.lock().unwrap().get(token).cloned()
    }

    pub fn take(&self, token: &str) -> Option<AddDownloadRequest> {
        self.pending.lock().unwrap().remove(token)
    }
}

/// A download from the browser: show "New download" instead of adding it at once.
/// Fails the same way `add_download` would (bad link, already in the list).
pub fn ask_before_start(engine: &Engine, req: AddDownloadRequest) -> Result<String, String> {
    engine.check_new_link(&req.url)?;
    let token = uuid::Uuid::new_v4().simple().to_string();
    {
        let mut pending = engine.popups.pending.lock().unwrap();
        // The same link clicked twice: bring its open dialog forward instead of a second one.
        let same = pending.iter().find(|(_, p)| p.url.trim() == req.url.trim()).map(|(t, _)| t.clone());
        if let Some(existing) = same {
            drop(pending);
            open_window(engine, &format!("start-{existing}"), "start", &existing, "New download", START_SIZE, true);
            return Ok(existing);
        }
        if pending.len() >= MAX_PENDING {
            return Err("Too many downloads are waiting for an answer in 4RT.".to_string());
        }
        pending.insert(token.clone(), req);
    }
    open_window(engine, &format!("start-{token}"), "start", &token, "New download", START_SIZE, true);
    Ok(token)
}

/// The user started a download (not a batch or a queue): remember it and show its progress.
pub fn watch(engine: &Engine, item: &DownloadItem) {
    let settings = engine.settings.lock().unwrap().clone();
    if !settings.show_progress_window && !settings.show_complete_dialog {
        return;
    }
    engine.popups.watched.lock().unwrap().insert(item.id.clone());
    if settings.show_progress_window {
        open_progress(engine, &item.id, &item.filename);
    }
}

pub fn open_progress(engine: &Engine, id: &str, filename: &str) {
    open_window(engine, &progress_label(id), "progress", id, filename, CARD_SIZE, false);
}

/// A download finished (ok = completed, otherwise failed).
pub fn on_finished(engine: &Engine, item: &DownloadItem, ok: bool) {
    let label = progress_label(&item.id);
    if !ok {
        // The progress window (if open) shows the error itself.
        return;
    }
    if !engine.popups.watched.lock().unwrap().remove(&item.id) {
        return;
    }
    let show = engine.settings.lock().unwrap().show_complete_dialog;
    match engine.app.get_webview_window(&label) {
        // The page switches to its "Download complete" view by itself.
        Some(win) if show => {
            let _ = win.show();
            let _ = win.unminimize();
            let _ = win.set_focus();
        }
        Some(win) => {
            let _ = win.close();
        }
        None if show => open_window(engine, &label, "progress", &item.id, "Download complete", CARD_SIZE, false),
        None => {}
    }
}

/// Removed downloads close their window.
pub fn forget(engine: &Engine, ids: &[String]) {
    let mut watched = engine.popups.watched.lock().unwrap();
    for id in ids {
        watched.remove(id);
        if let Some(win) = engine.app.get_webview_window(&progress_label(id)) {
            let _ = win.close();
        }
    }
}

#[cfg(test)]
mod tests {
    const HTML: &str = include_str!("../../ui/popup.html");
    const JS: &str = include_str!("../../ui/js/popup.js");
    const CAPS: &str = include_str!("../capabilities/popups.json");
    const SELF: &str = include_str!("popups.rs");

    /// popup.js finds its elements by id. An id that popup.html lost would only show up as a crash
    /// inside a small window nobody is looking at, so every `$("id")` is checked here.
    #[test]
    fn popup_js_only_uses_ids_that_popup_html_has() {
        let mut missing = Vec::new();
        let mut rest = JS;
        while let Some(i) = rest.find("$(\"") {
            rest = &rest[i + 3..];
            let Some(j) = rest.find('"') else { break };
            let id = &rest[..j];
            if !id.is_empty() && !HTML.contains(&format!("id=\"{id}\"")) {
                missing.push(id.to_string());
            }
        }
        missing.sort();
        missing.dedup();
        assert!(missing.is_empty(), "popup.js looks up ids that popup.html does not have: {missing:?}");
    }

    /// The windows have no native frame, so the page needs its own title bar, and every window call
    /// it makes needs its permission: a missing one is swallowed by `.catch(() => {})` and the window
    /// just stops fitting its card, minimizing or being dragged.
    #[test]
    fn frameless_windows_have_what_they_need() {
        assert!(SELF.contains(concat!(".decorations", "(false)")), "the download windows are meant to be frameless");
        for needle in ["class=\"titlebar pop-head\"", "data-tauri-drag-region", "id=\"pop-close\"", "id=\"pop-min\""] {
            assert!(HTML.contains(needle), "popup.html lost a piece of its title bar: {needle}");
        }
        for (used, permission) in [
            ("win.minimize(", "core:window:allow-minimize"),
            ("win.setSize(", "core:window:allow-set-size"),
            ("win.setTitle(", "core:window:allow-set-title"),
            ("win.setFocus(", "core:window:allow-set-focus"),
            ("win.close(", "core:window:allow-close"),
        ] {
            assert!(JS.contains(used), "popup.js no longer calls {used}: update this test");
            assert!(CAPS.contains(permission), "popup.js calls {used} but capabilities/popups.json lacks {permission}");
        }
        assert!(CAPS.contains("core:window:allow-start-dragging"), "the title bar cannot be dragged without core:window:allow-start-dragging");
    }

    /// Cancel, Escape and the title bar's x on "New download" all click `#st-cancel`. The window has no
    /// native close button to fall back on, so that handler has to exist even when the request is
    /// already gone and `pending_info` fails: it must be attached before `pending_info` is awaited.
    #[test]
    fn cancel_still_works_when_the_request_is_gone() {
        let cancel = JS.find("$(\"st-cancel\").addEventListener").expect("popup.js never handles Cancel");
        let info = JS.find("invoke(\"pending_info\"").expect("popup.js no longer asks for the pending download");
        assert!(cancel < info, "attach the Cancel handler before awaiting pending_info, or a dead request leaves a window nobody can close");
    }
}
