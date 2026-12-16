use crate::engine::Engine;
use crate::model::{
    AddDownloadRequest, AppSnapshot, DownloadItem, PickedTorrent, ProbeMediaResult,
    ProbeTorrentResult, ProbeUrlResult, Settings, ToolsStatus, TorrentDetails, ChecksumResult,
};
use crate::popups::PendingView;
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

/// Called by the UI once it has rendered, so the window never flashes blank.
#[tauri::command]
pub fn app_ready(app: AppHandle, launched_hidden: State<'_, crate::LaunchedHidden>) {
    if !launched_hidden.0 {
        if let Some(win) = app.get_webview_window("main") {
            let _ = win.show();
            let _ = win.set_focus();
        }
    }
}

#[tauri::command]
pub fn get_state(engine: State<'_, Arc<Engine>>) -> AppSnapshot {
    engine.snapshot()
}

#[tauri::command]
pub async fn probe_url(
    engine: State<'_, Arc<Engine>>,
    url: String,
    headers: Option<HashMap<String, String>>,
) -> Result<ProbeUrlResult, String> {
    engine.probe_url_meta(&url, headers).await
}

#[tauri::command]
pub async fn probe_media(
    engine: State<'_, Arc<Engine>>,
    url: String,
    cookies_browser: Option<String>,
) -> Result<ProbeMediaResult, String> {
    engine.probe_media_meta(&url, cookies_browser).await
}

/// Name, size and file list of a magnet link / `.torrent` (file or link) before it is added.
#[tauri::command]
pub async fn probe_torrent(
    engine: State<'_, Arc<Engine>>,
    source: String,
    torrent_b64: Option<String>,
    headers: Option<HashMap<String, String>>,
) -> Result<ProbeTorrentResult, String> {
    engine
        .probe_torrent(&source, torrent_b64.as_deref(), headers)
        .await
}

/// Lets the user choose a `.torrent` file; the page gets its name and content (base64).
#[tauri::command]
pub async fn pick_torrent_file(app: AppHandle) -> Result<Option<PickedTorrent>, String> {
    use base64::Engine as _;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .add_filter("Torrent files", &["torrent"])
        .pick_file(move |file| {
            let _ = tx.send(file);
        });
    let Some(picked) = rx.await.ok().flatten() else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(|e| e.to_string())?;
    let size = std::fs::metadata(&path)
        .map_err(|e| format!("Cannot read the file: {e}"))?
        .len();
    if size as usize > crate::torrent::MAX_TORRENT_BYTES {
        return Err("That .torrent file is too large".to_string());
    }
    let data = std::fs::read(&path).map_err(|e| format!("Cannot read the file: {e}"))?;
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file.torrent".to_string());
    Ok(Some(PickedTorrent {
        name,
        b64: base64::engine::general_purpose::STANDARD.encode(data),
    }))
}

/// File list with progress and peer counts of a torrent in the list.
#[tauri::command]
pub fn torrent_details(
    engine: State<'_, Arc<Engine>>,
    id: String,
) -> Result<TorrentDetails, String> {
    engine.torrent_details(&id)
}

#[tauri::command]
pub async fn check_tools(engine: State<'_, Arc<Engine>>) -> Result<ToolsStatus, String> {
    Ok(engine.check_tools().await)
}

// async: it may open a progress window, and creating a window from a sync
// command (which runs on the main thread) deadlocks on Windows.
#[tauri::command]
pub async fn add_download(
    engine: State<'_, Arc<Engine>>,
    request: AddDownloadRequest,
) -> Result<DownloadItem, String> {
    engine.add_download(request)
}

#[tauri::command]
pub fn pause_download(engine: State<'_, Arc<Engine>>, id: String) {
    engine.pause_download(&id);
}

#[tauri::command]
pub fn pause_many(engine: State<'_, Arc<Engine>>, ids: Vec<String>) {
    engine.pause_many(&ids);
}

#[tauri::command]
pub fn pause_all(engine: State<'_, Arc<Engine>>) {
    engine.pause_all();
}

#[tauri::command]
pub fn resume_download(engine: State<'_, Arc<Engine>>, id: String) {
    engine.resume_download(&id);
}

#[tauri::command]
pub fn resume_many(engine: State<'_, Arc<Engine>>, ids: Vec<String>) {
    engine.resume_many(&ids);
}

#[tauri::command]
pub fn resume_all(engine: State<'_, Arc<Engine>>) {
    engine.resume_all();
}

#[tauri::command]
pub fn remove_download(engine: State<'_, Arc<Engine>>, id: String, delete_file: bool) {
    engine.remove_download(&id, delete_file);
}

#[tauri::command]
pub fn remove_many(engine: State<'_, Arc<Engine>>, ids: Vec<String>, delete_files: bool) {
    engine.remove_many(&ids, delete_files);
}

#[tauri::command]
pub fn redownload(engine: State<'_, Arc<Engine>>, id: String) -> Result<(), String> {
    engine.redownload(&id)
}

#[tauri::command]
pub fn clear_completed(engine: State<'_, Arc<Engine>>) {
    engine.clear_completed();
}

#[tauri::command]
pub fn get_settings(engine: State<'_, Arc<Engine>>) -> Settings {
    engine.settings.lock().unwrap().clone()
}

#[tauri::command]
pub fn save_settings(engine: State<'_, Arc<Engine>>, settings: Settings) -> Result<Settings, String> {
    engine.update_settings(settings)
}

#[tauri::command]
pub async fn pick_folder(app: AppHandle) -> Option<String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog().file().pick_folder(move |folder| {
        let _ = tx.send(folder.map(|p| p.to_string()));
    });
    rx.await.ok().flatten()
}

// The UI passes download ids, never raw paths: a compromised page could not use
// these commands to open arbitrary files on disk.

#[tauri::command]
pub fn open_download(
    app: AppHandle,
    engine: State<'_, Arc<Engine>>,
    id: String,
) -> Result<(), String> {
    let (path, completed) = engine.item_path(&id).ok_or("Download not found")?;
    if !completed {
        return Err("The download is not finished yet".to_string());
    }
    if !Path::new(&path).exists() {
        return Err("The file no longer exists on disk".to_string());
    }
    app.opener()
        .open_path(path, None::<&str>)
        .map_err(|e| format!("Failed to open file: {e}"))
}

#[tauri::command]
pub fn reveal_download(
    app: AppHandle,
    engine: State<'_, Arc<Engine>>,
    id: String,
) -> Result<(), String> {
    let (path, completed) = engine.item_path(&id).ok_or("Download not found")?;
    let final_path = Path::new(&path);
    let part = crate::engine::part_path(&path);

    if completed && final_path.exists() {
        app.opener()
            .reveal_item_in_dir(final_path)
            .map_err(|e| format!("Failed to reveal file: {e}"))
    } else if part.exists() {
        app.opener()
            .reveal_item_in_dir(&part)
            .map_err(|e| format!("Failed to reveal file: {e}"))
    } else if let Some(parent) = final_path.parent().filter(|p| p.exists()) {
        app.opener()
            .open_path(parent.to_string_lossy().as_ref(), None::<&str>)
            .map_err(|e| format!("Failed to open folder: {e}"))
    } else {
        Err("The folder no longer exists".to_string())
    }
}

#[tauri::command]
pub fn open_downloads_folder(app: AppHandle, engine: State<'_, Arc<Engine>>) -> Result<(), String> {
    let dir = engine.settings.lock().unwrap().download_dir.clone();
    let _ = std::fs::create_dir_all(&dir);
    app.opener()
        .open_path(dir, None::<&str>)
        .map_err(|e| format!("Failed to open folder: {e}"))
}

#[tauri::command]
pub async fn quit_app(app: AppHandle, engine: State<'_, Arc<Engine>>) -> Result<(), String> {
    let engine = Arc::clone(&engine);
    engine.shutdown().await;
    app.exit(0);
    Ok(())
}

// ───────────────────────────── checksum / after-finish action ─────────────────────────────

#[tauri::command]
pub async fn verify_checksum(
    engine: State<'_, Arc<Engine>>,
    id: String,
    expected: Option<String>,
    algo: Option<String>,
) -> Result<ChecksumResult, String> {
    let engine = Arc::clone(&engine);
    crate::automation::verify(&engine, &id, expected, algo).await
}

#[tauri::command]
pub fn set_after_action(engine: State<'_, Arc<Engine>>, action: String) -> Result<AppSnapshot, String> {
    engine.automation.set_after_action(&action, engine.has_work())?;
    engine.emit_snapshot();
    Ok(engine.snapshot())
}

// ───────────────────────────── download windows ─────────────────────────────

#[tauri::command]
pub fn pending_info(engine: State<'_, Arc<Engine>>, token: String) -> Result<PendingView, String> {
    engine
        .popups
        .view(&engine, &token)
        .ok_or_else(|| "This download was already answered.".to_string())
}

#[tauri::command]
pub async fn probe_pending(engine: State<'_, Arc<Engine>>, token: String) -> Result<ProbeUrlResult, String> {
    let req = engine
        .popups
        .pending_request(&token)
        .ok_or_else(|| "This download was already answered.".to_string())?;
    engine.probe_url_meta(&req.url, req.headers.clone()).await
}

/// "Start download" (`later` = false) or "Download later" (`later` = true).
/// `filename` / `save_dir` are given only when the user changed them.
#[tauri::command]
pub async fn confirm_pending(
    engine: State<'_, Arc<Engine>>,
    token: String,
    filename: Option<String>,
    save_dir: Option<String>,
    description: Option<String>,
    later: bool,
) -> Result<DownloadItem, String> {
    let mut req = engine
        .popups
        .pending_request(&token)
        .ok_or_else(|| "This download was already answered.".to_string())?;
    if let Some(name) = filename.map(|n| n.trim().to_string()).filter(|n| !n.is_empty()) {
        req.filename = Some(name);
    }
    req.save_dir = save_dir.map(|d| d.trim().to_string()).filter(|d| !d.is_empty());
    req.description = description;
    req.start_paused = Some(later);
    req.interactive = Some(true);
    let item = engine.add_download(req)?;
    engine.popups.take(&token);
    Ok(item)
}

#[tauri::command]
pub fn discard_pending(engine: State<'_, Arc<Engine>>, token: String) {
    engine.popups.take(&token);
}

/// Opens (or brings forward) the progress window of a download.
#[tauri::command]
pub async fn show_progress(engine: State<'_, Arc<Engine>>, id: String) -> Result<(), String> {
    let name = engine
        .downloads
        .lock()
        .unwrap()
        .iter()
        .find(|d| d.id == id)
        .map(|d| d.filename.clone())
        .ok_or_else(|| "This download no longer exists.".to_string())?;
    crate::popups::open_progress(&engine, &id, &name);
    Ok(())
}
