use crate::limiter::RateLimiter;
use crate::model::{
    AddDownloadRequest, AppSnapshot, DownloadItem, DownloadStatus, MediaFormatPreset,
    ProbeMediaResult, ProbeUrlResult, Settings, ToolsStatus,
};
use crate::segments::{build_blocks, Claim, Lease, SegState, MAX_CONNECTIONS};
use crate::store;
use crate::torrent::TorrentHub;
use crate::util::{
    category_folder, category_for, detect_source, ext_for_mime, extract_filename_from_cd,
    filename_from_url, format_speed, has_extension, is_retryable_error, is_torrent_source,
    is_torrent_url, normalize_url, now_secs, parse_content_range, same_path, strip_credentials,
    unique_path_with, AUDIO_FIRST, ORIGINAL_QUALITY,
};
use futures_util::StreamExt;
use reqwest::header::{
    HeaderMap, HeaderName, HeaderValue, ACCEPT, ACCEPT_ENCODING, ACCEPT_RANGES,
    CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE, RANGE, USER_AGENT,
};
use std::collections::{BTreeSet, HashMap};
use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;
use url::Url;
use uuid::Uuid;

mod diskio;
mod torrent_task;

/// Data is buffered per connection and written in big sequential pieces.
const WRITE_BUF: usize = 256 * 1024;
/// ...but never kept longer than this, so progress stays smooth on slow links.
const FLUSH_EVERY: Duration = Duration::from_millis(250);
/// Finishing a download (the last checks and the rename) tells the user once it takes longer than this.
const FINISHING_NOTE_AFTER: Duration = Duration::from_millis(400);
/// Consecutive failures (without any progress) before a block gives up.
const MAX_BLOCK_FAILS: u32 = 8;
/// An idle connection looks this often for a stuck one to take over.
const IDLE_RECHECK: Duration = Duration::from_millis(200);
/// A running connection checks this often whether its block was taken over.
const LEASE_CHECK: Duration = Duration::from_millis(250);
/// Partial downloads live in `<name>.4rt` and are renamed when complete.
const PART_SUFFIX: &str = ".4rt";
const MAX_URL_LEN: usize = 8192;
const DEFAULT_UA: &str =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

pub fn part_path(save_path: &str) -> PathBuf {
    PathBuf::from(format!("{save_path}{PART_SUFFIX}"))
}

#[cfg(windows)]
fn read_nic_totals() -> Option<(u64, u64)> {
    use windows::Win32::NetworkManagement::IpHelper::{FreeMibTable, GetIfTable2, MIB_IF_TABLE2};
    use windows::Win32::NetworkManagement::Ndis::IfOperStatusUp;

    let mut table_ptr: *mut MIB_IF_TABLE2 = std::ptr::null_mut();
    let status = unsafe { GetIfTable2(&mut table_ptr) };
    if status.is_err() || table_ptr.is_null() {
        return None;
    }

    let mut rx: u64 = 0;
    let mut tx: u64 = 0;
    let mut found_phys = false;
    unsafe {
        let table = &*table_ptr;
        let rows = std::slice::from_raw_parts(table.Table.as_ptr(), table.NumEntries as usize);
        for row in rows {
            if row.OperStatus == IfOperStatusUp && (row.Type == 6 || row.Type == 71) {
                found_phys = true;
                rx = rx.saturating_add(row.InOctets);
                tx = tx.saturating_add(row.OutOctets);
            }
        }
        if !found_phys {
            for row in rows {
                if row.OperStatus == IfOperStatusUp && row.Type != 24 {
                    rx = rx.saturating_add(row.InOctets);
                    tx = tx.saturating_add(row.OutOctets);
                }
            }
        }
        FreeMibTable(table_ptr as *const std::ffi::c_void);
    }
    Some((rx, tx))
}

#[cfg(not(windows))]
fn read_nic_totals() -> Option<(u64, u64)> {
    None
}

/// Headers sent with every request. `Accept-Encoding: identity` keeps byte
/// ranges meaningful; headers that would break segmentation are never forwarded.
fn build_headers(extra: &HashMap<String, String>) -> HeaderMap {
    let mut map = HeaderMap::new();
    map.insert(USER_AGENT, HeaderValue::from_static(DEFAULT_UA));
    map.insert(ACCEPT, HeaderValue::from_static("*/*"));
    map.insert(ACCEPT_ENCODING, HeaderValue::from_static("identity"));
    for (k, v) in extra {
        let lname = k.trim().to_ascii_lowercase();
        if matches!(
            lname.as_str(),
            "range" | "if-range" | "host" | "content-length" | "connection" | "transfer-encoding"
                | "accept-encoding"
        ) {
            continue;
        }
        if let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(lname.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            map.insert(name, val);
        }
    }
    map
}

fn build_client(proxy: &str) -> Result<reqwest::Client, String> {
    // HTTP/1.1 only: with HTTP/2 every "connection" would be a stream of one
    // shared TCP connection, which defeats multi-connection acceleration and
    // is limited by the small default stream window on high-latency links.
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(45))
        .redirect(reqwest::redirect::Policy::limited(10))
        .http1_only()
        .tcp_nodelay(true)
        .pool_idle_timeout(Duration::from_secs(30));
    let proxy = proxy.trim();
    if !proxy.is_empty() {
        builder = builder.proxy(reqwest::Proxy::all(proxy).map_err(|e| format!("Invalid proxy: {e}"))?);
    }
    builder.build().map_err(|e| format!("HTTP client error: {e}"))
}

fn validate_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_URL_LEN {
        return Err("Invalid URL".to_string());
    }
    let parsed = Url::parse(trimmed).map_err(|_| "Invalid URL".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("Only HTTP and HTTPS URLs are supported".to_string());
    }
    if parsed.host_str().is_none() {
        return Err("Invalid URL".to_string());
    }
    Ok(trimmed.to_string())
}

fn disk_error_message(e: &std::io::Error) -> String {
    match e.raw_os_error() {
        Some(112) | Some(39) | Some(28) => "Disk write error: not enough free disk space".to_string(),
        _ => format!("Disk write error: {e}"),
    }
}

fn looks_like_script_ext(name: &str) -> bool {
    let ext = name
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    matches!(
        ext.as_str(),
        "php" | "asp" | "aspx" | "jsp" | "cgi" | "do" | "action" | "html" | "htm" | "shtml"
    )
}

/// Everything learned from the first request to a URL.
struct ProbeInfo {
    final_url: String,
    supports_ranges: bool,
    total_bytes: Option<u64>,
    cd_filename: Option<String>,
    content_type: Option<String>,
}

/// Decides the file name once the server has answered.
fn resolve_filename(current: &str, custom: bool, info: &ProbeInfo) -> String {
    if custom {
        return current.to_string();
    }
    if let Some(cd) = &info.cd_filename {
        return cd.clone();
    }
    let mut name = current.to_string();
    let from_final = filename_from_url(&info.final_url);
    let final_is_real = has_extension(&from_final) && !looks_like_script_ext(&from_final);

    if !has_extension(&name) || looks_like_script_ext(&name) {
        if final_is_real {
            name = from_final;
        } else if let Some(ext) = info.content_type.as_deref().and_then(ext_for_mime) {
            if !has_extension(&name) {
                name = format!("{name}.{ext}");
            }
        }
    }
    name
}

pub(crate) fn target_dir(base: &str, category: &str) -> PathBuf {
    match category_folder(category) {
        Some(folder) => Path::new(base).join(folder),
        None => PathBuf::from(base),
    }
}

/// A path is "taken" when something exists there, a partial download of that
/// name exists, or another unfinished download already reserved it.
fn path_taken(list: &[DownloadItem], p: &Path, exclude_id: Option<&str>) -> bool {
    let ps = p.to_string_lossy();
    if p.exists() || part_path(&ps).exists() {
        return true;
    }
    list.iter().any(|d| {
        Some(d.id.as_str()) != exclude_id
            && d.status != DownloadStatus::Completed
            && !d.is_media
            && same_path(&d.save_path, &ps)
    })
}

/// Free text from the "New download" window: trimmed, at most 500 characters.
fn clean_description(raw: Option<&str>) -> String {
    raw.unwrap_or_default().trim().chars().take(500).collect()
}

fn refresh_category(item: &mut DownloadItem) {
    let audio_only = item.is_media && item.media_options.mode == "audio";
    item.category = category_for(&item.filename, item.is_media, audio_only).to_string();
}

#[cfg(windows)]
async fn kill_process_tree(child: &mut tokio::process::Child) {
    if let Some(pid) = child.id() {
        let mut k = Command::new("taskkill");
        k.args(["/PID", &pid.to_string(), "/T", "/F"]);
        k.stdout(std::process::Stdio::null());
        k.stderr(std::process::Stdio::null());
        k.creation_flags(0x08000000);
        let _ = k.status().await;
    }
    let _ = child.kill().await;
}

#[cfg(not(windows))]
async fn kill_process_tree(child: &mut tokio::process::Child) {
    let _ = child.kill().await;
}

async fn read_tool_version(bin: &str, arg: &str) -> Option<String> {
    let mut cmd = Command::new(bin);
    cmd.arg(arg);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let out = cmd.output().await.ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    text.lines().next().map(|l| l.trim().to_string())
}

fn estimate_format_bytes(f: &serde_json::Value, duration: Option<u64>) -> Option<u64> {
    if let Some(exact) = f.get("filesize").and_then(|v| v.as_u64()) {
        return Some(exact);
    }
    if let Some(approx) = f.get("filesize_approx").and_then(|v| v.as_u64()) {
        return Some(approx);
    }
    if let (Some(tbr), Some(dur)) = (f.get("tbr").and_then(|v| v.as_f64()), duration) {
        if tbr > 0.0 && dur > 0 {
            return Some(((tbr * 1000.0 * dur as f64) / 8.0) as u64);
        }
    }
    None
}

#[cfg(windows)]
fn write_at_offset(file: &File, offset: u64, buf: &[u8]) -> std::io::Result<()> {
    use std::os::windows::fs::FileExt;
    let mut written = 0;
    while written < buf.len() {
        let n = file.seek_write(&buf[written..], offset + written as u64)?;
        if n == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::WriteZero,
                "seek_write returned 0 bytes",
            ));
        }
        written += n;
    }
    Ok(())
}

#[cfg(unix)]
fn write_at_offset(file: &File, offset: u64, buf: &[u8]) -> std::io::Result<()> {
    use std::os::unix::fs::FileExt;
    let mut written = 0;
    while written < buf.len() {
        let n = file.write_at(&buf[written..], offset + written as u64)?;
        if n == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::WriteZero,
                "write_at returned 0 bytes",
            ));
        }
        written += n;
    }
    Ok(())
}

/// Writes on the blocking pool so a slow disk can never stall the async
/// runtime; the buffer is handed back for reuse.
async fn write_blocking(
    file: &Arc<File>,
    offset: u64,
    data: Vec<u8>,
    len: usize,
) -> Result<Vec<u8>, String> {
    let f = Arc::clone(file);
    let (data, res) = tokio::task::spawn_blocking(move || {
        let r = write_at_offset(&f, offset, &data[..len]);
        (data, r)
    })
    .await
    .map_err(|e| format!("Disk write task failed: {e}"))?;
    res.map_err(|e| disk_error_message(&e))?;
    Ok(data)
}

/// The part of `Engine::finalize_file` that touches the disk: checks the size and moves
/// `<name>.4rt` to its final name. `Ok(None)` = nothing left to do (it was finished before);
/// `Ok(Some((path, name)))` = moved to `path`, and `name` is set when the wanted name was taken and
/// another one was picked. It blocks (see the caller), so it must not run on an async worker.
fn finalize_on_disk(
    save_path: &str,
    total: Option<u64>,
    filename: &str,
) -> Result<Option<(PathBuf, Option<String>)>, String> {
    let part = part_path(save_path);
    if !part.exists() {
        if Path::new(save_path).exists() {
            return Ok(None); // already finalized
        }
        return Err("The downloaded file is missing".to_string());
    }

    let len = std::fs::metadata(&part)
        .map(|m| m.len())
        .map_err(|e| format!("Cannot read the downloaded file: {e}"))?;
    if let Some(t) = total {
        if len != t {
            return Err(format!("Size mismatch: expected {t} bytes but got {len}"));
        }
    }

    let mut target = PathBuf::from(save_path);
    let mut renamed_to: Option<String> = None;
    if target.exists() {
        // Something appeared under our name while we were downloading.
        if let Some(dir) = target.parent() {
            let (name, p) = unique_path_with(dir, filename, |p| p.exists());
            target = p;
            renamed_to = Some(name);
        }
    }

    // Antivirus scanners often hold a freshly written file for a moment.
    let mut last_err = None;
    for attempt in 0..8u64 {
        match std::fs::rename(&part, &target) {
            Ok(()) => {
                last_err = None;
                break;
            }
            Err(e) => {
                last_err = Some(e);
                std::thread::sleep(Duration::from_millis(250 * (attempt + 1)));
            }
        }
    }
    if let Some(e) = last_err {
        return Err(format!("Could not finalize the file: {e}"));
    }
    Ok(Some((target, renamed_to)))
}

enum BlockError {
    /// Worth retrying: network hiccups, 5xx, early close...
    Retry(String),
    /// Retrying cannot help: 403/404, changed file, disk errors...
    Fatal(String),
}

/// Shared state of one running segmented download.
struct SegCtx {
    id: String,
    url: String,
    headers: HeaderMap,
    total: u64,
    file: Arc<File>,
    seg: Mutex<SegState>,
    /// Child of the user's cancellation token: a failing worker cancels its
    /// siblings through it without making the failure look like a user pause.
    token: CancellationToken,
    first_error: Mutex<Option<String>>,
    /// The probe's still open answer (`bytes=0-`): the first block reads from it
    /// instead of sending a new request.
    head: Mutex<Option<reqwest::Response>>,
}

pub struct Engine {
    pub app: AppHandle,
    pub data_dir: PathBuf,
    pub downloads: Arc<Mutex<Vec<DownloadItem>>>,
    pub settings: Arc<Mutex<Settings>>,
    pub tokens: Arc<Mutex<HashMap<String, CancellationToken>>>,
    pub bridge_port: Arc<Mutex<Option<u16>>>,
    pub dirty: Arc<AtomicBool>,
    pub net_down_bps: Arc<AtomicU64>,
    pub net_up_bps: Arc<AtomicU64>,
    pub quitting: AtomicBool,
    probe_cache: Mutex<HashMap<String, (Instant, ProbeMediaResult)>>,
    client: Mutex<reqwest::Client>,
    limiter: RateLimiter,
    /// BitTorrent engine (starts on first use).
    pub torrents: Arc<TorrentHub>,
    persist_lock: Mutex<()>,
    /// Set by the final save of `shutdown`: no write may start after it, or
    /// the exit could cut it in half.
    persist_closed: AtomicBool,
    next_seq: AtomicU64,
    shell_sig: Mutex<String>,
    /// Schedule, "when everything is done" action.
    pub automation: crate::automation::Automation,
    /// The download windows (start / progress / complete).
    pub popups: crate::popups::Popups,
    /// Wakes the queue as soon as something changes, instead of at the next tick.
    kick: tokio::sync::Notify,
}

impl Engine {
    /// `system_downloads` is the user's Downloads folder; 4RT keeps its files in
    /// its own `4RT` folder inside it.
    pub fn new(app: AppHandle, data_dir: PathBuf, system_downloads: PathBuf) -> Arc<Self> {
        let _ = std::fs::create_dir_all(&data_dir);
        let default_download_dir = system_downloads.join(crate::model::APP_FOLDER);

        let settings_path = data_dir.join("settings.json");
        let mut settings = match store::load_json::<Settings>(&settings_path) {
            Some((s, from_backup)) => {
                if !from_backup {
                    store::backup_copy(&settings_path);
                }
                s
            }
            None => Settings::default(),
        };
        let migrated = settings.migrate_layout(&system_downloads);
        if settings.download_dir.trim().is_empty() {
            settings.download_dir = default_download_dir.to_string_lossy().into_owned();
        }
        let _ = std::fs::create_dir_all(&settings.download_dir);
        if migrated {
            let _ = store::write_json(&settings_path, &settings, true);
        }
        settings.max_connections = settings.max_connections.clamp(1, MAX_CONNECTIONS);
        settings.max_concurrent_downloads = settings.max_concurrent_downloads.clamp(1, 10);
        settings.bridge_port = settings.bridge_port.max(1024);

        let downloads_path = data_dir.join("downloads.json");
        let mut downloads: Vec<DownloadItem> = match store::load_json::<Vec<DownloadItem>>(&downloads_path)
        {
            Some((list, from_backup)) => {
                if !from_backup {
                    store::backup_copy(&downloads_path);
                }
                list
            }
            None => Vec::new(),
        };

        // Items created by older versions have no queue order: oldest = smallest.
        let max_seq = downloads.iter().map(|d| d.seq).max().unwrap_or(0);
        let mut next_seq = max_seq + 1;
        for item in downloads.iter_mut().rev() {
            if item.seq == 0 {
                item.seq = next_seq;
                next_seq += 1;
            }
        }

        for item in &mut downloads {
            // A note is a live status: whatever it said when the app closed is over.
            item.note.clear();
            if item.source_label.is_empty() {
                item.source_label = detect_source(&item.url).0.to_string();
            }
            if item.category.is_empty() {
                refresh_category(item);
            }
            if matches!(
                item.status,
                DownloadStatus::Queued
                    | DownloadStatus::Probing
                    | DownloadStatus::Downloading
                    | DownloadStatus::Pausing
            ) {
                item.status = DownloadStatus::Paused;
                item.speed_bps = 0;
                item.eta_seconds = None;
                item.active_connections = 0;
                item.retries = 0;
                item.retry_after = 0;
            }
            if item.is_torrent && item.status != DownloadStatus::Completed {
                item.upload_bps = 0;
                item.peers = 0;
                item.seeds = 0;
                item.note.clear();
            }
            // Versions before the `.4rt` scheme wrote partial data straight into
            // the final file name: move it so resuming keeps working.
            if !item.is_media
                && item.status != DownloadStatus::Completed
                && item.supports_ranges
                && !item.blocks.is_empty()
            {
                let part = part_path(&item.save_path);
                if !part.exists() && Path::new(&item.save_path).is_file() {
                    let _ = std::fs::rename(&item.save_path, &part);
                }
            }
        }

        let limiter = RateLimiter::new();
        limiter.set_limit_kbps(settings.speed_limit_kbps);

        let client = build_client(&settings.proxy)
            .or_else(|_| build_client(""))
            .expect("http client build");

        let torrents = Arc::new(TorrentHub::new(&data_dir));

        let engine = Arc::new(Self {
            app,
            data_dir,
            downloads: Arc::new(Mutex::new(downloads)),
            settings: Arc::new(Mutex::new(settings)),
            tokens: Arc::new(Mutex::new(HashMap::new())),
            bridge_port: Arc::new(Mutex::new(None)),
            dirty: Arc::new(AtomicBool::new(false)),
            net_down_bps: Arc::new(AtomicU64::new(0)),
            net_up_bps: Arc::new(AtomicU64::new(0)),
            quitting: AtomicBool::new(false),
            automation: Default::default(),
            popups: Default::default(),
            probe_cache: Mutex::new(HashMap::new()),
            client: Mutex::new(client),
            limiter,
            torrents,
            persist_lock: Mutex::new(()),
            persist_closed: AtomicBool::new(false),
            next_seq: AtomicU64::new(next_seq),
            shell_sig: Mutex::new(String::new()),
            kick: tokio::sync::Notify::new(),
        });

        engine.persist_downloads();
        engine.persist_settings();
        engine
    }

    fn client(&self) -> reqwest::Client {
        self.client.lock().unwrap().clone()
    }

    // ───────────────────────── state & persistence ─────────────────────────

    pub fn snapshot(&self) -> AppSnapshot {
        let downloads = self.downloads.lock().unwrap().clone();
        let settings = self.settings.lock().unwrap().clone();
        let bridge_port = *self.bridge_port.lock().unwrap();
        let total_speed_bps = downloads
            .iter()
            .filter(|d| d.status == DownloadStatus::Downloading)
            .map(|d| d.speed_bps)
            .sum();

        AppSnapshot {
            downloads,
            settings,
            bridge_port,
            total_speed_bps,
            net_down_bps: self.net_down_bps.load(Ordering::Relaxed),
            net_up_bps: self.net_up_bps.load(Ordering::Relaxed),
            version: env!("CARGO_PKG_VERSION").to_string(),
            after_action: self.automation.after_action(),
            after_countdown: self.automation.countdown_left(),
        }
    }

    pub fn emit_snapshot(&self) {
        let snap = self.snapshot();
        let _ = self.app.emit("4rt:state", &snap);
    }

    pub fn persist_downloads(&self) {
        let _guard = self.persist_lock.lock().unwrap();
        if self.persist_closed.load(Ordering::SeqCst) {
            return;
        }
        let list = self.downloads.lock().unwrap().clone();
        let _ = store::write_json(&self.data_dir.join("downloads.json"), &list, false);
    }

    pub fn persist_settings(&self) {
        let _guard = self.persist_lock.lock().unwrap();
        if self.persist_closed.load(Ordering::SeqCst) {
            return;
        }
        let settings = self.settings.lock().unwrap().clone();
        let _ = store::write_json(&self.data_dir.join("settings.json"), &settings, true);
    }

    /// Persist + notify the UI after any list mutation.
    fn changed(&self) {
        self.dirty.store(true, Ordering::SeqCst);
        self.persist_downloads();
        self.emit_snapshot();
        // Something was added, resumed or finished: the queue may start the next one now.
        self.kick.notify_one();
    }

    /// Starts queued downloads while there are free slots, oldest first.
    fn start_queued(self: &Arc<Self>) {
        if self.quitting.load(Ordering::Relaxed) {
            return;
        }
        let max_concurrent = self.settings.lock().unwrap().max_concurrent_downloads.max(1);
        // A task that was just spawned is not "Probing" yet, but it holds a token.
        let busy: std::collections::HashSet<String> =
            self.tokens.lock().unwrap().keys().cloned().collect();
        let now = now_secs();
        let to_start: Vec<String> = {
            let list = self.downloads.lock().unwrap();
            let running = list
                .iter()
                .filter(|d| d.status.is_active() || busy.contains(&d.id))
                .count();
            let slots = max_concurrent.saturating_sub(running);
            let mut cands: Vec<(u64, String)> = list
                .iter()
                .filter(|d| {
                    d.status == DownloadStatus::Queued && d.retry_after <= now && !busy.contains(&d.id)
                })
                .map(|d| (d.seq, d.id.clone()))
                .collect();
            cands.sort();
            cands.into_iter().take(slots).map(|(_, id)| id).collect()
        };
        for id in to_start {
            self.spawn_download(id);
        }
    }

    // ───────────────────────────── ticker ─────────────────────────────

    pub fn start_ticker(self: &Arc<Self>) {
        // The queue reacts at once to an added / resumed / finished download.
        let waker = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            loop {
                waker.kick.notified().await;
                waker.start_queued();
            }
        });

        let engine = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let mut prev_bytes: HashMap<String, u64> = HashMap::new();
            let mut smooth: HashMap<String, f64> = HashMap::new();
            let mut prev_nic: Option<(u64, u64)> = read_nic_totals();
            let mut tick_count: u64 = 0;

            loop {
                tokio::time::sleep(Duration::from_millis(500)).await;
                tick_count += 1;

                if let Some((rx, tx)) = read_nic_totals() {
                    if let Some((prx, ptx)) = prev_nic {
                        engine
                            .net_down_bps
                            .store(rx.saturating_sub(prx) * 2, Ordering::Relaxed);
                        engine
                            .net_up_bps
                            .store(tx.saturating_sub(ptx) * 2, Ordering::Relaxed);
                    }
                    prev_nic = Some((rx, tx));
                }

                let now = now_secs();
                let mut has_active = false;
                let mut n_downloading = 0usize;
                let mut n_waiting = 0usize;
                let mut sum_speed = 0u64;
                let mut sum_done = 0u64;
                let mut sum_total = 0u64;
                let mut unknown_total = false;

                {
                    let mut list = engine.downloads.lock().unwrap();
                    for item in list.iter_mut() {
                        if item.status == DownloadStatus::Downloading {
                            has_active = true;
                            n_downloading += 1;
                            item.active_ms += 500;

                            let prev = prev_bytes.insert(item.id.clone(), item.downloaded_bytes);
                            let delta = prev
                                .map(|p| item.downloaded_bytes.saturating_sub(p))
                                .unwrap_or(0);
                            let bps = if item.is_torrent || (item.is_media && delta == 0) {
                                // The torrent engine / yt-dlp report their own (smoothed) speed.
                                item.speed_bps
                            } else {
                                // Exponential moving average: steady numbers instead of jitter.
                                let inst = (delta * 2) as f64;
                                let e = smooth.entry(item.id.clone()).or_insert(inst);
                                *e = 0.35 * inst + 0.65 * *e;
                                *e as u64
                            };
                            item.speed_bps = bps;
                            if !item.is_media && !item.is_torrent {
                                item.eta_seconds = match (item.total_bytes, bps) {
                                    (Some(total), s) if s > 0 && total >= item.downloaded_bytes => {
                                        Some((total - item.downloaded_bytes) / s)
                                    }
                                    _ => None,
                                };
                            }
                            item.speed_history.push(bps);
                            if item.speed_history.len() > 40 {
                                let excess = item.speed_history.len() - 40;
                                item.speed_history.drain(0..excess);
                            }

                            sum_speed += bps;
                            match item.total_bytes {
                                Some(t) if t > 0 => {
                                    sum_total += t;
                                    sum_done += item.downloaded_bytes.min(t);
                                }
                                _ => unknown_total = true,
                            }
                        } else {
                            prev_bytes.remove(&item.id);
                            smooth.remove(&item.id);
                            if item.status == DownloadStatus::Probing {
                                has_active = true;
                                n_downloading += 1;
                                unknown_total = true;
                            }
                            if item.status == DownloadStatus::Queued {
                                n_waiting += 1;
                                if item.retry_after > now {
                                    has_active = true; // keep the "retrying in Ns" label ticking
                                }
                            }
                        }
                    }
                }

                // Also catches retries whose wait is over (nothing else wakes the queue for them).
                engine.start_queued();

                if has_active || engine.dirty.swap(false, Ordering::SeqCst) || tick_count % 2 == 0 {
                    engine.emit_snapshot();
                    if has_active && tick_count % 4 == 0 {
                        engine.persist_downloads();
                    }
                }

                let pct = if n_downloading > 0 && !unknown_total && sum_total > 0 {
                    Some((sum_done * 100 / sum_total).min(100))
                } else {
                    None
                };
                engine.update_shell(n_downloading, n_waiting, sum_speed, pct);

                let has_work = engine.has_work();
                crate::automation::tick(&engine, has_work);
            }
        });
    }

    /// Taskbar progress + tray tooltip (only touched when something changed).
    fn update_shell(&self, n_downloading: usize, n_waiting: usize, speed: u64, pct: Option<u64>) {
        let tip = if n_downloading > 0 {
            format!("4RT — {n_downloading} downloading · {}", format_speed(speed))
        } else if n_waiting > 0 {
            format!("4RT — {n_waiting} waiting")
        } else {
            "4RT Download Manager".to_string()
        };
        let sig = format!("{n_downloading}|{n_waiting}|{}|{pct:?}", tip);
        {
            let mut last = self.shell_sig.lock().unwrap();
            if *last == sig {
                return;
            }
            *last = sig;
        }

        if let Some(win) = self.app.get_webview_window("main") {
            use tauri::window::{ProgressBarState, ProgressBarStatus};
            let state = if n_downloading == 0 {
                ProgressBarState {
                    status: Some(ProgressBarStatus::None),
                    progress: None,
                }
            } else if let Some(p) = pct {
                ProgressBarState {
                    status: Some(ProgressBarStatus::Normal),
                    progress: Some(p),
                }
            } else {
                ProgressBarState {
                    status: Some(ProgressBarStatus::Indeterminate),
                    progress: None,
                }
            };
            let _ = win.set_progress_bar(state);
        }
        if let Some(tray) = self.app.tray_by_id("main") {
            let _ = tray.set_tooltip(Some(tip));
        }
    }

    pub async fn check_tools(&self) -> ToolsStatus {
        let (ytdlp, ffmpeg) = tokio::join!(
            read_tool_version("yt-dlp", "--version"),
            read_tool_version("ffmpeg", "-version")
        );
        ToolsStatus { ytdlp, ffmpeg }
    }

    // ───────────────────────────── probing ─────────────────────────────

    async fn probe_request(
        &self,
        url: &str,
        extra: &HashMap<String, String>,
    ) -> Result<ProbeInfo, String> {
        let resp = self.probe_send(url, extra, "bytes=0-0").await?;
        Ok(Self::probe_info(&resp))
    }

    /// Like `probe_request`, but asks for the whole file (`bytes=0-`) and hands
    /// the answer back: the download reads its first block from it instead of
    /// asking the server a second time, one round trip less (IDM does the same).
    /// Unusual answers fall back to `probe_request`, so they behave as before.
    async fn probe_and_open(
        &self,
        url: &str,
        extra: &HashMap<String, String>,
    ) -> Result<(ProbeInfo, Option<reqwest::Response>), String> {
        let resp = self.probe_send(url, extra, "bytes=0-").await?;
        let info = Self::probe_info(&resp);
        match resp.status().as_u16() {
            206 => {
                let from_zero = resp
                    .headers()
                    .get(CONTENT_RANGE)
                    .and_then(|v| v.to_str().ok())
                    .and_then(parse_content_range)
                    .is_some_and(|(start, _, _)| start == 0);
                if from_zero && info.total_bytes.is_some() {
                    return Ok((info, Some(resp)));
                }
            }
            200 => {
                // The whole file. A server that announces ranges is asked the classic
                // way, so it still gets several connections.
                let announces_ranges = resp
                    .headers()
                    .get(ACCEPT_RANGES)
                    .and_then(|v| v.to_str().ok())
                    .is_some_and(|v| v.trim().eq_ignore_ascii_case("bytes"));
                if !announces_ranges {
                    return Ok((info, Some(resp)));
                }
            }
            _ => {}
        }
        drop(resp);
        Ok((self.probe_request(url, extra).await?, None))
    }

    /// Asks for the file from byte 0 with the given Range; servers that refuse a
    /// Range header are asked again without one.
    async fn probe_send(
        &self,
        url: &str,
        extra: &HashMap<String, String>,
        range: &'static str,
    ) -> Result<reqwest::Response, String> {
        let client = self.client();
        let headers = build_headers(extra);

        let mut resp = client
            .get(url)
            .headers(headers.clone())
            .header(RANGE, range)
            .send()
            .await
            .map_err(|e| format!("Network error: {e}"))?;
        let mut status = resp.status().as_u16();

        if status != 206 && !(200..300).contains(&status) {
            // Some servers refuse Range requests outright: ask again without it.
            if matches!(status, 400 | 403 | 405 | 406 | 412 | 416 | 501) {
                resp = client
                    .get(url)
                    .headers(headers)
                    .send()
                    .await
                    .map_err(|e| format!("Network error: {e}"))?;
                status = resp.status().as_u16();
                if !(200..300).contains(&status) {
                    return Err(format!("HTTP {status}"));
                }
            } else {
                return Err(format!("HTTP {status}"));
            }
        }
        Ok(resp)
    }

    /// What a probe answer says about the file.
    fn probe_info(resp: &reqwest::Response) -> ProbeInfo {
        let supports_ranges = resp.status().as_u16() == 206;
        let hdrs = resp.headers();
        let content_type = hdrs
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.split(';').next().unwrap_or(s).trim().to_ascii_lowercase());
        let cd_filename = hdrs
            .get(CONTENT_DISPOSITION)
            .and_then(|v| v.to_str().ok())
            .and_then(extract_filename_from_cd);
        let total_bytes = if supports_ranges {
            hdrs.get(CONTENT_RANGE)
                .and_then(|v| v.to_str().ok())
                .and_then(parse_content_range)
                .and_then(|(_, _, total)| total)
        } else {
            hdrs.get(CONTENT_LENGTH)
                .and_then(|v| v.to_str().ok())
                .and_then(|s| s.parse::<u64>().ok())
        };
        let final_url = resp.url().to_string();

        ProbeInfo {
            final_url,
            supports_ranges,
            total_bytes,
            cd_filename,
            content_type,
        }
    }

    pub async fn probe_url_meta(
        &self,
        url_str: &str,
        extra_headers: Option<HashMap<String, String>>,
    ) -> Result<ProbeUrlResult, String> {
        let url = normalize_url(&validate_url(url_str)?);
        let (source_label, is_media) = detect_source(&url);
        let info = self
            .probe_request(&url, &extra_headers.unwrap_or_default())
            .await?;
        let filename = resolve_filename(&filename_from_url(&url), false, &info);
        let category = category_for(&filename, is_media, false).to_string();
        let is_torrent = is_torrent_url(&url)
            || info.content_type.as_deref() == Some("application/x-bittorrent");

        Ok(ProbeUrlResult {
            final_url: info.final_url,
            filename,
            total_bytes: info.total_bytes,
            supports_ranges: info.supports_ranges,
            content_type: info.content_type,
            is_media,
            source_label: source_label.to_string(),
            category,
            is_torrent,
        })
    }

    pub async fn probe_media_meta(
        &self,
        url_str: &str,
        cookies_browser: Option<String>,
    ) -> Result<ProbeMediaResult, String> {
        let url = validate_url(url_str)?;
        let cache_key = format!("{}|{}", url, cookies_browser.as_deref().unwrap_or(""));
        {
            let cache = self.probe_cache.lock().unwrap();
            if let Some((ts, cached)) = cache.get(&cache_key) {
                if ts.elapsed() < Duration::from_secs(300) {
                    return Ok(cached.clone());
                }
            }
        }

        let proxy = self.settings.lock().unwrap().proxy.clone();
        let mut cmd = Command::new("yt-dlp");
        cmd.args([
            "--dump-single-json",
            "--no-playlist",
            "--no-warnings",
            "--no-colors",
            "--js-runtimes",
            "node",
        ]);
        if !proxy.trim().is_empty() {
            cmd.args(["--proxy", proxy.trim()]);
        }
        if let Some(browser) = cookies_browser
            .as_deref()
            .filter(|s| !s.is_empty() && *s != "none")
        {
            cmd.args(["--cookies-from-browser", browser]);
        }
        cmd.arg("--").arg(&url);
        cmd.kill_on_drop(true);
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);

        let out = tokio::time::timeout(Duration::from_secs(120), cmd.output())
            .await
            .map_err(|_| "yt-dlp took too long to inspect this link".to_string())?
            .map_err(|e| format!("Failed to run yt-dlp (is it installed and on PATH?): {e}"))?;

        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if err.is_empty() {
                "yt-dlp inspection failed".to_string()
            } else {
                err
            });
        }

        let val: serde_json::Value =
            serde_json::from_slice(&out.stdout).map_err(|e| format!("Invalid yt-dlp JSON: {e}"))?;

        let title = val
            .get("title")
            .and_then(|v| v.as_str())
            .unwrap_or("Media download")
            .to_string();
        let uploader = val
            .get("uploader")
            .or_else(|| val.get("channel"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let duration = val.get("duration").and_then(|v| v.as_f64()).map(|d| d as u64);
        let thumbnail = val
            .get("thumbnail")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let extractor = val
            .get("extractor_key")
            .or_else(|| val.get("extractor"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        let is_playlist = val.get("_type").and_then(|v| v.as_str()) == Some("playlist");

        let mut heights_set = BTreeSet::new();
        let formats = val.get("formats").and_then(|v| v.as_array());
        let mut best_audio_bytes: Option<u64> = None;

        if let Some(arr) = formats {
            for f in arr {
                let vcodec = f.get("vcodec").and_then(|v| v.as_str()).unwrap_or("none");
                let acodec = f.get("acodec").and_then(|v| v.as_str()).unwrap_or("none");
                let tier = match (
                    f.get("width").and_then(|v| v.as_u64()),
                    f.get("height").and_then(|v| v.as_u64()),
                ) {
                    (Some(w), Some(h)) if w > 0 && h > 0 => w.min(h),
                    (_, Some(h)) => h,
                    _ => 0,
                };
                if vcodec != "none" && tier >= 144 {
                    heights_set.insert(tier as u32);
                }
                if vcodec == "none" && acodec != "none" {
                    if let Some(b) = estimate_format_bytes(f, duration) {
                        best_audio_bytes = Some(best_audio_bytes.map_or(b, |cur| cur.max(b)));
                    }
                }
            }
        }

        let heights: Vec<u32> = heights_set.iter().copied().rev().collect();
        let mut presets: Vec<MediaFormatPreset> = Vec::new();
        let video_targets = [
            (360u32, "MP4 360p"),
            (720u32, "MP4 720p"),
            (1080u32, "MP4 1080p"),
            (1440u32, "MP4 2K (1440p)"),
            (2160u32, "MP4 4K (2160p)"),
        ];

        for (target_h, label) in video_targets {
            let available = heights_set
                .iter()
                .any(|&h| h >= target_h.saturating_sub(20) && h <= target_h + 20)
                || (target_h == 2160 && heights_set.iter().any(|&h| h >= 2100));

            let mut best_video: Option<u64> = None;
            let mut has_muxed_audio = false;
            if let Some(arr) = formats {
                for f in arr {
                    let vcodec = f.get("vcodec").and_then(|v| v.as_str()).unwrap_or("none");
                    if vcodec == "none" {
                        continue;
                    }
                    let h = match (
                        f.get("width").and_then(|v| v.as_u64()),
                        f.get("height").and_then(|v| v.as_u64()),
                    ) {
                        (Some(w), Some(hh)) if w > 0 && hh > 0 => w.min(hh) as u32,
                        (_, Some(hh)) => hh as u32,
                        _ => 0,
                    };
                    if h == 0 || h > target_h + 20 || h < target_h.saturating_sub(40) {
                        continue;
                    }
                    if let Some(b) = estimate_format_bytes(f, duration) {
                        let acodec = f.get("acodec").and_then(|v| v.as_str()).unwrap_or("none");
                        let ext = f.get("ext").and_then(|v| v.as_str()).unwrap_or("");
                        let proto = f.get("protocol").and_then(|v| v.as_str()).unwrap_or("");
                        let is_direct_mp4 = ext == "mp4" && proto == "https";
                        if is_direct_mp4 || best_video.is_none() {
                            best_video = Some(b);
                            has_muxed_audio = acodec != "none";
                        }
                    }
                }
            }

            let est_bytes = best_video.map(|vb| {
                if has_muxed_audio {
                    vb
                } else {
                    vb + best_audio_bytes.unwrap_or(0)
                }
            });

            presets.push(MediaFormatPreset {
                kind: "video".to_string(),
                label: label.to_string(),
                quality: target_h.to_string(),
                est_bytes,
                available,
            });
        }

        for kbps in [128u64, 192, 320] {
            let est_bytes = duration.map(|d| (d * kbps * 1000) / 8);
            presets.push(MediaFormatPreset {
                kind: "audio".to_string(),
                label: format!("MP3 {kbps} kbps"),
                quality: kbps.to_string(),
                est_bytes,
                available: true,
            });
        }

        let res = ProbeMediaResult {
            title,
            uploader,
            duration,
            thumbnail,
            extractor,
            heights,
            presets,
            is_playlist,
        };
        let mut cache = self.probe_cache.lock().unwrap();
        if cache.len() >= 64 {
            cache.retain(|_, (ts, _)| ts.elapsed() < Duration::from_secs(300));
            if cache.len() >= 64 {
                cache.clear();
            }
        }
        cache.insert(cache_key, (Instant::now(), res.clone()));
        Ok(res)
    }

    // ───────────────────────────── list operations ─────────────────────────────

    /// Something is downloading or waiting in the queue.
    pub fn has_work(&self) -> bool {
        self.downloads
            .lock()
            .unwrap()
            .iter()
            .any(|d| d.status.is_active() || d.status == DownloadStatus::Queued)
    }

    /// The checks `add_download` makes before anything is added: a usable link that is
    /// not already waiting in the list. Used before showing "New download".
    pub fn check_new_link(&self, raw: &str) -> Result<(), String> {
        let url = normalize_url(&validate_url(raw)?);
        let list = self.downloads.lock().unwrap();
        if let Some(dup) = list
            .iter()
            .find(|d| d.url == url && d.status != DownloadStatus::Completed && !d.is_media)
        {
            return Err(format!("Already in your list: {}", dup.filename));
        }
        Ok(())
    }

    pub fn add_download(&self, req: AddDownloadRequest) -> Result<DownloadItem, String> {
        let interactive = req.interactive.unwrap_or(false) && !req.start_paused.unwrap_or(false);
        let description = clean_description(req.description.as_deref());
        let mut result = self.add_download_inner(req);
        if let Ok(item) = &mut result {
            if item.status != DownloadStatus::Paused {
                self.automation.note_work();
            }
            // Direct and media items get it when they are created; torrents are built elsewhere.
            if !description.is_empty() && item.description.is_empty() {
                if let Some(d) = self.downloads.lock().unwrap().iter_mut().find(|d| d.id == item.id) {
                    d.description = description.clone();
                }
                item.description = description;
                self.changed();
            }
            if interactive {
                crate::popups::watch(self, item);
            }
        }
        result
    }

    fn add_download_inner(&self, req: AddDownloadRequest) -> Result<DownloadItem, String> {
        let settings = self.settings.lock().unwrap().clone();
        let description = clean_description(req.description.as_deref());

        let has_torrent_file = req
            .torrent_b64
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        if has_torrent_file || is_torrent_source(&req.url) || req.force_torrent == Some(true) {
            return self.add_torrent_download(req, &settings);
        }

        // Share links of well-known hosts (Dropbox, GitHub, Google Drive) become direct links.
        let url = normalize_url(&validate_url(&req.url)?);

        let (source_label, auto_media) = detect_source(&url);
        let is_media = req.force_media.unwrap_or(auto_media);

        let mut media_options = req.media_options.unwrap_or_default();
        if media_options.mode.is_empty() {
            media_options.mode = "auto".to_string();
        }
        if is_media && AUDIO_FIRST.contains(&source_label) && media_options.mode != "audio" {
            // Nothing to see on these services: asking for a video container would only fail.
            media_options.mode = "audio".to_string();
        }
        if media_options.video_format.is_empty() {
            media_options.video_format = "mp4".to_string();
        }
        if media_options.audio_format.is_empty() {
            media_options.audio_format = "mp3".to_string();
        }
        if media_options.audio_bitrate.is_empty() {
            media_options.audio_bitrate = "192".to_string();
        }
        if media_options.quality.is_empty() {
            media_options.quality = if ORIGINAL_QUALITY.contains(&source_label) {
                "best".to_string()
            } else {
                settings.ytdlp_quality.clone()
            };
        }
        let audio_only = is_media && media_options.mode == "audio";

        let custom_name = req
            .filename
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        let raw_name = req
            .filename
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| {
                if is_media {
                    format!("{source_label} media")
                } else {
                    filename_from_url(&url)
                }
            });
        let category = category_for(&raw_name, is_media, audio_only);

        let custom_dir = req
            .save_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let auto_dir = custom_dir.is_none() && settings.auto_categorize;
        let base_dir = custom_dir.unwrap_or_else(|| settings.download_dir.clone());
        let dir = if auto_dir {
            target_dir(&base_dir, category)
        } else {
            PathBuf::from(&base_dir)
        };
        std::fs::create_dir_all(&dir).map_err(|e| format!("Invalid save folder: {e}"))?;

        let connections = req
            .connections
            .unwrap_or(settings.max_connections)
            .clamp(1, MAX_CONNECTIONS);

        let mut list = self.downloads.lock().unwrap();

        if let Some(dup) = list.iter().find(|d| {
            d.url == url
                && d.status != DownloadStatus::Completed
                && d.is_media == is_media
                && (!is_media
                    || (d.media_options.mode == media_options.mode
                        && d.media_options.quality == media_options.quality
                        && d.media_options.audio_format == media_options.audio_format))
        }) {
            return Err(format!("Already in your list: {}", dup.filename));
        }

        let (filename, save_path) = unique_path_with(&dir, &raw_name, |p| path_taken(&list, p, None));

        let mut item = DownloadItem {
            id: Uuid::new_v4().to_string(),
            url: url.clone(),
            final_url: url,
            filename,
            save_dir: dir.to_string_lossy().into_owned(),
            save_path: save_path.to_string_lossy().into_owned(),
            total_bytes: None,
            downloaded_bytes: 0,
            speed_bps: 0,
            eta_seconds: None,
            connections,
            active_connections: 0,
            supports_ranges: false,
            is_media,
            source_label: source_label.to_string(),
            media_options,
            status: if req.start_paused.unwrap_or(false) {
                DownloadStatus::Paused
            } else {
                DownloadStatus::Queued
            },
            error: None,
            headers: req.headers.unwrap_or_default(),
            blocks: Vec::new(),
            created_at: now_secs(),
            completed_at: None,
            speed_history: Vec::new(),
            category: String::new(),
            auto_dir,
            custom_name,
            seq: self.next_seq.fetch_add(1, Ordering::SeqCst),
            retries: 0,
            retry_after: 0,
            active_ms: 0,
            is_torrent: false,
            info_hash: String::new(),
            peers: 0,
            seeds: 0,
            upload_bps: 0,
            uploaded_bytes: 0,
            file_count: 0,
            torrent_files: Vec::new(),
            note: String::new(),
            checksum: String::new(),
            checksum_expected: String::new(),
            checksum_ok: None,
            last_try: 0,
            description,
        };
        refresh_category(&mut item);

        list.insert(0, item.clone());
        drop(list);

        self.changed();
        Ok(item)
    }

    fn cancel_token(&self, id: &str) -> bool {
        if let Some(token) = self.tokens.lock().unwrap().get(id) {
            token.cancel();
            true
        } else {
            false
        }
    }

    pub fn pause_download(&self, id: &str) {
        self.pause_many(&[id.to_string()]);
    }

    pub fn pause_many(&self, ids: &[String]) {
        let running: Vec<bool> = ids.iter().map(|id| self.cancel_token(id)).collect();
        {
            let mut list = self.downloads.lock().unwrap();
            for (id, has_task) in ids.iter().zip(running) {
                if let Some(item) = list.iter_mut().find(|d| &d.id == id) {
                    match item.status {
                        DownloadStatus::Queued => item.status = DownloadStatus::Paused,
                        ref s if s.is_active() => {
                            // The task will flip it to Paused when it winds down;
                            // without a task nothing would, so do it right away.
                            item.status = if has_task {
                                DownloadStatus::Pausing
                            } else {
                                DownloadStatus::Paused
                            };
                        }
                        _ => {}
                    }
                    item.speed_bps = 0;
                    item.eta_seconds = None;
                    item.retry_after = 0;
                }
            }
        }
        self.changed();
    }

    pub fn pause_all(&self) {
        let ids: Vec<String> = self
            .downloads
            .lock()
            .unwrap()
            .iter()
            .filter(|d| d.status.is_active() || d.status == DownloadStatus::Queued)
            .map(|d| d.id.clone())
            .collect();
        if !ids.is_empty() {
            self.pause_many(&ids);
        }
    }

    pub fn resume_download(&self, id: &str) {
        self.resume_many(&[id.to_string()]);
    }

    pub fn resume_many(&self, ids: &[String]) {
        let mut any = false;
        {
            let mut list = self.downloads.lock().unwrap();
            for item in list.iter_mut().filter(|d| ids.contains(&d.id)) {
                if matches!(item.status, DownloadStatus::Paused | DownloadStatus::Error) {
                    item.status = DownloadStatus::Queued;
                    item.error = None;
                    item.retries = 0;
                    item.retry_after = 0;
                    any = true;
                }
            }
        }
        if any {
            self.automation.note_work();
            self.changed();
        }
    }

    pub fn resume_all(&self) {
        let ids: Vec<String> = self
            .downloads
            .lock()
            .unwrap()
            .iter()
            .filter(|d| matches!(d.status, DownloadStatus::Paused | DownloadStatus::Error))
            .map(|d| d.id.clone())
            .collect();
        self.resume_many(&ids);
    }

    pub fn remove_download(&self, id: &str, delete_file: bool) {
        self.remove_many(&[id.to_string()], delete_file);
    }

    pub fn remove_many(&self, ids: &[String], delete_file: bool) {
        crate::popups::forget(self, ids);
        for id in ids {
            self.cancel_token(id);
        }
        let removed: Vec<DownloadItem> = {
            let mut list = self.downloads.lock().unwrap();
            let (gone, keep): (Vec<_>, Vec<_>) =
                list.drain(..).partition(|d| ids.contains(&d.id));
            *list = keep;
            gone
        };

        // Torrents leave the torrent engine (and optionally their data) in the background.
        let (torrents, removed): (Vec<DownloadItem>, Vec<DownloadItem>) =
            removed.into_iter().partition(|d| d.is_torrent);
        self.cleanup_torrents(torrents, delete_file);

        // Files may still be open while a task winds down (Windows refuses to
        // delete them), so wait for the tasks off the UI path, then clean up.
        let tokens = Arc::clone(&self.tokens);
        let jobs: Vec<(String, Vec<PathBuf>)> = removed
            .iter()
            .map(|d| {
                let mut files = Vec::new();
                if d.status == DownloadStatus::Completed {
                    if delete_file {
                        files.push(PathBuf::from(&d.save_path));
                    }
                } else if !d.is_media {
                    files.push(part_path(&d.save_path)); // useless without its list entry
                }
                (d.id.clone(), files)
            })
            .filter(|(_, files)| !files.is_empty())
            .collect();
        if !jobs.is_empty() {
            std::thread::spawn(move || {
                for _ in 0..100 {
                    let busy = jobs.iter().any(|(id, _)| tokens.lock().unwrap().contains_key(id));
                    if !busy {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
                for (_, files) in jobs {
                    for f in files {
                        let _ = std::fs::remove_file(f);
                    }
                }
            });
        }

        self.changed();
    }

    pub fn clear_completed(&self) {
        {
            let mut list = self.downloads.lock().unwrap();
            list.retain(|d| d.status != DownloadStatus::Completed);
        }
        self.changed();
    }

    /// Start over from byte 0. Only for items that are not currently running.
    pub fn redownload(&self, id: &str) -> Result<(), String> {
        let (old_final, old_part) = {
            let mut list = self.downloads.lock().unwrap();
            let Some(item) = list.iter_mut().find(|d| d.id == id) else {
                return Err("Download not found".to_string());
            };
            if item.status.is_active() {
                return Err("Pause the download first".to_string());
            }
            if item.is_torrent {
                // The data is wiped in the background, then the torrent is queued again.
                let wipe = item.clone();
                item.status = DownloadStatus::Paused;
                item.error = None;
                item.downloaded_bytes = 0;
                item.uploaded_bytes = 0;
                item.speed_bps = 0;
                item.eta_seconds = None;
                item.speed_history.clear();
                item.completed_at = None;
                item.retries = 0;
                item.retry_after = 0;
                item.active_ms = 0;
                item.note = "Preparing…".to_string();
                drop(list);
                self.redownload_torrent(wipe);
                self.changed();
                return Ok(());
            }
            let old_final = PathBuf::from(&item.save_path);
            let old_part = part_path(&item.save_path);
            let was_completed = item.status == DownloadStatus::Completed;

            item.status = DownloadStatus::Queued;
            item.error = None;
            item.total_bytes = None;
            item.downloaded_bytes = 0;
            item.supports_ranges = false;
            item.blocks.clear();
            item.speed_bps = 0;
            item.eta_seconds = None;
            item.speed_history.clear();
            item.completed_at = None;
            item.retries = 0;
            item.retry_after = 0;
            item.active_ms = 0;
            item.seq = self.next_seq.fetch_add(1, Ordering::SeqCst);
            (if was_completed && !item.is_media { Some(old_final) } else { None }, old_part)
        };
        let _ = std::fs::remove_file(old_part);
        if let Some(f) = old_final {
            let _ = std::fs::remove_file(f);
        }
        self.changed();
        Ok(())
    }

    /// `(path, completed)` of an item, for open / reveal.
    pub fn item_path(&self, id: &str) -> Option<(String, bool)> {
        self.downloads
            .lock()
            .unwrap()
            .iter()
            .find(|d| d.id == id)
            .map(|d| (d.save_path.clone(), d.status == DownloadStatus::Completed))
    }

    pub fn update_settings(&self, next: Settings) -> Result<Settings, String> {
        let prev = self.settings.lock().unwrap().clone();
        let mut s = next;

        let dir = s.download_dir.trim().to_string();
        s.download_dir = if dir.is_empty() { prev.download_dir.clone() } else { dir };
        s.max_connections = s.max_connections.clamp(1, MAX_CONNECTIONS);
        s.max_concurrent_downloads = s.max_concurrent_downloads.clamp(1, 10);
        s.speed_limit_kbps = s.speed_limit_kbps.min(10_000_000);
        s.theme = crate::themes::normalize(&s.theme);
        s.bridge_port = s.bridge_port.max(1024);
        s.auto_retries = s.auto_retries.min(20);
        s.proxy = s.proxy.trim().to_string();
        s.layout = prev.layout.max(s.layout).min(crate::model::SETTINGS_LAYOUT);
        for (value, fallback) in [(&mut s.schedule_start, "02:00"), (&mut s.schedule_stop, "07:00")] {
            *value = match crate::automation::parse_hhmm(value) {
                Some(m) => format!("{:02}:{:02}", m / 60, m % 60),
                None if s.schedule_enabled => return Err(format!("\"{}\" is not a time like 02:00.", value.trim())),
                None => fallback.to_string(),
            };
        }
        s.schedule_days &= 0x7f;
        if s.schedule_enabled && s.schedule_days == 0 {
            return Err("Pick at least one day for the schedule.".to_string());
        }
        if (&s.schedule_enabled, &s.schedule_start, &s.schedule_stop, s.schedule_days)
            != (&prev.schedule_enabled, &prev.schedule_start, &prev.schedule_stop, prev.schedule_days)
        {
            self.automation.reset_schedule();
        }

        let proxy_changed = s.proxy != prev.proxy;
        if proxy_changed {
            let new_client = build_client(&s.proxy)?;
            *self.client.lock().unwrap() = new_client;
        }
        self.limiter.set_limit_kbps(s.speed_limit_kbps);
        self.torrents.apply_limits(&s);

        if s.launch_at_startup != prev.launch_at_startup {
            use tauri_plugin_autostart::ManagerExt;
            let manager = self.app.autolaunch();
            let _ = if s.launch_at_startup {
                manager.enable()
            } else {
                manager.disable()
            };
        }

        *self.settings.lock().unwrap() = s.clone();
        self.persist_settings();
        self.emit_snapshot();
        Ok(s)
    }

    /// Pause everything, give the tasks a moment to flush their data, persist.
    pub async fn shutdown(self: &Arc<Self>) {
        self.quitting.store(true, Ordering::SeqCst);
        self.pause_all();
        for _ in 0..80 {
            if self.tokens.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        // The final save. Writes that started earlier finish first (same lock);
        // later ones are skipped, so the exit never cuts a save in half.
        {
            let _guard = self.persist_lock.lock().unwrap();
            if !self.persist_closed.load(Ordering::SeqCst) {
                let list = self.downloads.lock().unwrap().clone();
                let _ = store::write_json(&self.data_dir.join("downloads.json"), &list, false);
                let settings = self.settings.lock().unwrap().clone();
                let _ = store::write_json(&self.data_dir.join("settings.json"), &settings, true);
                self.persist_closed.store(true, Ordering::SeqCst);
            }
        }
        self.torrents.stop().await;
    }

    // ───────────────────────────── task lifecycle ─────────────────────────────

    fn spawn_download(self: &Arc<Self>, id: String) {
        let token = CancellationToken::new();
        {
            let mut tokens = self.tokens.lock().unwrap();
            if tokens.contains_key(&id) {
                return;
            }
            tokens.insert(id.clone(), token.clone());
        }

        let engine = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let mut result = engine.run_task(&id, token.clone()).await;
            // `token` is only cancelled by the user (pause / remove): failures
            // inside the task use a child token, so they are never mistaken for it.
            let user_cancelled = token.is_cancelled();

            if result.is_ok() && !user_cancelled {
                result = engine.finalize_file(&id).await;
            }
            engine.tokens.lock().unwrap().remove(&id);

            let max_retries = engine.settings.lock().unwrap().auto_retries;
            let mut completed_item = None;
            let mut failed_item = None;
            {
                let mut list = engine.downloads.lock().unwrap();
                if let Some(item) = list.iter_mut().find(|d| d.id == id) {
                    item.active_connections = 0;
                    item.speed_bps = 0;
                    item.eta_seconds = None;
                    item.upload_bps = 0;
                    item.peers = 0;
                    item.seeds = 0;
                    item.note.clear();

                    if user_cancelled {
                        if item.status != DownloadStatus::Completed {
                            item.status = DownloadStatus::Paused;
                        }
                    } else {
                        match result {
                            Ok(()) => {
                                item.status = DownloadStatus::Completed;
                                item.completed_at = Some(now_secs());
                                if let Some(total) = item.total_bytes {
                                    item.downloaded_bytes = total;
                                }
                                item.error = None;
                                item.retries = 0;
                                item.retry_after = 0;
                                item.blocks.clear();
                                item.speed_history.clear();
                                // The login of the browser is only needed to download; do not keep it on disk.
                                strip_credentials(&mut item.headers);
                                refresh_category(item);
                                completed_item = Some(item.clone());
                            }
                            Err(err) => {
                                if is_retryable_error(&err) && item.retries < max_retries {
                                    item.retries += 1;
                                    let delay = (5u64 << (item.retries - 1).min(5)).min(120);
                                    item.status = DownloadStatus::Queued;
                                    item.retry_after = now_secs() + delay;
                                    item.error = Some(err);
                                } else {
                                    item.status = DownloadStatus::Error;
                                    item.error = Some(err);
                                    failed_item = Some(item.clone());
                                }
                            }
                        }
                    }
                }
            }

            engine.changed();

            let notify = engine.settings.lock().unwrap().notify_on_complete;
            if let Some(done) = completed_item {
                let _ = engine.app.emit("4rt:done", &done);
                crate::popups::on_finished(&engine, &done, true);
                if notify {
                    engine.notify("Download complete", &done.filename);
                }
            }
            if let Some(failed) = failed_item {
                let _ = engine.app.emit("4rt:failed", &failed);
                crate::popups::on_finished(&engine, &failed, false);
                if notify {
                    let reason = failed.error.clone().unwrap_or_default();
                    engine.notify(&format!("Download failed: {}", failed.filename), &reason);
                }
            }
        });
    }

    /// Native toast, shown only while the window is hidden or in the background
    /// (otherwise the UI already shows its own toast).
    pub(crate) fn notify(&self, title: &str, body: &str) {
        use tauri_plugin_notification::NotificationExt;
        let foreground = self
            .app
            .get_webview_window("main")
            .map(|w| w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false))
            .unwrap_or(false);
        if foreground {
            return;
        }
        let _ = self
            .app
            .notification()
            .builder()
            .title(title)
            .body(body)
            .show();
    }

    async fn run_task(
        self: &Arc<Self>,
        id: &str,
        token: CancellationToken,
    ) -> Result<(), String> {
        let snapshot_item = {
            let mut list = self.downloads.lock().unwrap();
            let Some(item) = list.iter_mut().find(|d| d.id == id) else {
                return Err("Task removed".to_string());
            };
            item.status = DownloadStatus::Probing;
            item.last_try = now_secs();
            item.error = None;
            item.clone()
        };
        self.emit_snapshot();

        if snapshot_item.is_torrent {
            return self.run_torrent(id, &snapshot_item, token).await;
        }
        if snapshot_item.is_media {
            return self.run_ytdlp(id, &snapshot_item, token).await;
        }

        let resumable = snapshot_item.supports_ranges
            && !snapshot_item.blocks.is_empty()
            && part_path(&snapshot_item.save_path).exists();

        // The probe's answer, still open: the download starts with its body.
        let mut head = None;
        if resumable {
            self.revalidate_resume(id, &snapshot_item, &token).await?;
        } else {
            head = self.probe_and_prepare(id, &snapshot_item, &token).await?;
        }
        if token.is_cancelled() {
            return Ok(());
        }

        let item_after_probe = {
            let mut list = self.downloads.lock().unwrap();
            let Some(item) = list.iter_mut().find(|d| d.id == id) else {
                return Err("Task removed".to_string());
            };
            item.status = DownloadStatus::Downloading;
            item.clone()
        };
        self.emit_snapshot();

        if item_after_probe.supports_ranges && !item_after_probe.blocks.is_empty() {
            self.run_segmented(id, &item_after_probe, token, head).await
        } else {
            self.run_single_stream(id, &item_after_probe, token, head).await
        }
    }

    /// Resuming: re-resolve redirects (signed links expire) and make sure the
    /// file on the server is still the one we have been downloading.
    async fn revalidate_resume(
        &self,
        id: &str,
        item: &DownloadItem,
        token: &CancellationToken,
    ) -> Result<(), String> {
        let info = tokio::select! {
            _ = token.cancelled() => return Ok(()),
            res = self.probe_request(&item.url, &item.headers) => res?,
        };

        if !info.supports_ranges {
            return Err(
                "The server no longer supports resuming. Use Redownload to start over.".to_string(),
            );
        }
        if let (Some(old), Some(new)) = (item.total_bytes, info.total_bytes) {
            if old != new {
                return Err(
                    "The file changed on the server (size differs). Use Redownload.".to_string(),
                );
            }
        }

        let mut list = self.downloads.lock().unwrap();
        if let Some(entry) = list.iter_mut().find(|d| d.id == id) {
            entry.final_url = info.final_url;
        }
        Ok(())
    }

    async fn probe_and_prepare(
        &self,
        id: &str,
        item: &DownloadItem,
        token: &CancellationToken,
    ) -> Result<Option<reqwest::Response>, String> {
        let (info, head) = tokio::select! {
            _ = token.cancelled() => return Ok(None),
            res = self.probe_and_open(&item.url, &item.headers) => res?,
        };

        let blocks = match (info.supports_ranges, info.total_bytes) {
            (true, Some(total)) if total > 0 => build_blocks(total, item.connections),
            _ => Vec::new(),
        };
        let settings = self.settings.lock().unwrap().clone();

        let mut list = self.downloads.lock().unwrap();
        let Some(pos) = list.iter().position(|d| d.id == id) else {
            return Err("Task removed".to_string());
        };

        // Real file name (Content-Disposition / redirect target / MIME type)…
        let name = resolve_filename(&list[pos].filename, list[pos].custom_name, &info);
        let current_path = list[pos].save_path.clone();
        let category = category_for(&name, false, false);
        let dir = if list[pos].auto_dir {
            target_dir(&settings.download_dir, category)
        } else {
            PathBuf::from(&list[pos].save_dir)
        };
        std::fs::create_dir_all(&dir).map_err(|e| format!("Invalid save folder: {e}"))?;

        // …and a path nobody else uses. Our own current path is always acceptable.
        let (unique_name, unique_full) = unique_path_with(&dir, &name, |p| {
            if same_path(&p.to_string_lossy(), &current_path) {
                return false;
            }
            path_taken(&list, p, Some(id))
        });

        let entry = &mut list[pos];
        entry.final_url = info.final_url.clone();
        entry.filename = unique_name;
        entry.save_dir = dir.to_string_lossy().into_owned();
        entry.save_path = unique_full.to_string_lossy().into_owned();
        entry.supports_ranges = info.supports_ranges && !blocks.is_empty();
        entry.total_bytes = info.total_bytes;
        entry.downloaded_bytes = 0;
        entry.blocks = blocks;
        refresh_category(entry);

        if entry.supports_ranges {
            if let Some(total) = info.total_bytes {
                let part = part_path(&entry.save_path);
                let file = OpenOptions::new()
                    .create(true)
                    .write(true)
                    .read(true)
                    .truncate(true)
                    .open(&part)
                    .map_err(|e| format!("File open failed: {e}"))?;
                diskio::prepare(&file, &dir, total)?;
            }
        }
        // The open answer only fits its own mode: a ranged one feeds the first
        // segment, a whole-file one the single connection.
        let ranged = list[pos].supports_ranges;
        Ok(head.filter(|r| (r.status().as_u16() == 206) == ranged))
    }

    /// Sets the short live status shown with a download ("Finishing the file…").
    fn set_note(&self, id: &str, note: &str) {
        {
            let mut list = self.downloads.lock().unwrap();
            match list.iter_mut().find(|d| d.id == id) {
                Some(d) => d.note = note.to_string(),
                None => return,
            }
        }
        self.emit_snapshot();
    }

    /// Verifies the finished data and moves `<name>.4rt` to its final name.
    async fn finalize_file(&self, id: &str) -> Result<(), String> {
        let (is_media, save_path, total, filename) = {
            let list = self.downloads.lock().unwrap();
            match list.iter().find(|d| d.id == id) {
                // Media (yt-dlp) and torrents write their final files themselves.
                Some(d) => (
                    d.is_media || d.is_torrent,
                    d.save_path.clone(),
                    d.total_bytes,
                    d.filename.clone(),
                ),
                None => return Ok(()),
            }
        };
        if is_media {
            return Ok(());
        }

        // These file system calls can wait for the disk: when the data came in faster than the
        // disk can take it, Windows keeps the file busy until the data it still holds in memory
        // is written (seconds, on a slow disk). So they run off the async workers, and a note
        // tells the user what the wait is for.
        let mut work =
            tokio::task::spawn_blocking(move || finalize_on_disk(&save_path, total, &filename));
        let finished = match tokio::time::timeout(FINISHING_NOTE_AFTER, &mut work).await {
            Ok(done) => done,
            Err(_) => {
                self.set_note(id, "Finishing the file…");
                work.await
            }
        };
        let moved = finished.map_err(|e| format!("Finishing the file failed: {e}"))??;

        if let Some((target, Some(name))) = moved {
            let mut list = self.downloads.lock().unwrap();
            if let Some(d) = list.iter_mut().find(|d| d.id == id) {
                d.filename = name;
                d.save_path = target.to_string_lossy().into_owned();
            }
        }
        Ok(())
    }

    // ───────────────────────────── segmented download ─────────────────────────────

    async fn run_segmented(
        self: &Arc<Self>,
        id: &str,
        item: &DownloadItem,
        token: CancellationToken,
        head: Option<reqwest::Response>,
    ) -> Result<(), String> {
        let total = item
            .total_bytes
            .ok_or_else(|| "Unknown file size".to_string())?;
        let part = part_path(&item.save_path);
        let file = OpenOptions::new()
            .create(true)
            .write(true)
            .read(true)
            .open(&part)
            .map_err(|e| format!("Open target file failed: {e}"))?;

        let seg = SegState::new(item.blocks.clone());
        if seg.is_complete() {
            return Ok(());
        }

        let ctx = Arc::new(SegCtx {
            id: id.to_string(),
            url: item.final_url.clone(),
            headers: build_headers(&item.headers),
            total,
            file: Arc::new(file),
            seg: Mutex::new(seg),
            token: token.child_token(),
            first_error: Mutex::new(None),
            head: Mutex::new(head),
        });

        let workers = item.connections.clamp(1, MAX_CONNECTIONS);
        let mut set = tokio::task::JoinSet::new();
        for _ in 0..workers {
            let engine = Arc::clone(self);
            let ctx = Arc::clone(&ctx);
            set.spawn(async move { engine.segment_worker(ctx).await });
        }

        let mut tick = tokio::time::interval(Duration::from_millis(250));
        loop {
            tokio::select! {
                res = set.join_next() => {
                    if res.is_none() {
                        break;
                    }
                }
                _ = tick.tick() => self.publish_progress(&ctx),
            }
        }
        self.publish_progress(&ctx);

        if token.is_cancelled() {
            return Ok(());
        }
        if let Some(err) = ctx.first_error.lock().unwrap().take() {
            return Err(err);
        }
        if !ctx.seg.lock().unwrap().is_complete() {
            return Err("Download incomplete: some segments are missing".to_string());
        }
        Ok(())
    }

    /// Copies the lock-free per-task state into the shared list (UI + disk).
    fn publish_progress(&self, ctx: &SegCtx) {
        let (blocks, downloaded, active) = {
            let s = ctx.seg.lock().unwrap();
            (s.blocks.clone(), s.downloaded(), s.active_count())
        };
        let mut list = self.downloads.lock().unwrap();
        if let Some(d) = list.iter_mut().find(|x| x.id == ctx.id) {
            d.blocks = blocks;
            d.downloaded_bytes = downloaded;
            d.active_connections = active;
        }
    }

    async fn segment_worker(&self, ctx: Arc<SegCtx>) {
        loop {
            if ctx.token.is_cancelled() {
                break;
            }
            let claim = ctx.seg.lock().unwrap().claim(Instant::now());
            let lease = match claim {
                Claim::Got(lease) => lease,
                Claim::Done => break,
                // The others are still busy: look again soon, one of them may get stuck.
                Claim::Wait => {
                    tokio::select! {
                        _ = ctx.token.cancelled() => break,
                        _ = tokio::time::sleep(IDLE_RECHECK) => continue,
                    }
                }
            };

            let res = self.fetch_block(&ctx, lease).await;
            let complete = {
                let mut seg = ctx.seg.lock().unwrap();
                seg.release(lease, Instant::now());
                seg.is_complete()
            };
            if complete && res.is_ok() {
                // The last byte is in: stop the connections that wait for work or
                // were taken over, instead of letting them notice by themselves.
                ctx.token.cancel();
                break;
            }

            if let Err(err) = res {
                {
                    let mut slot = ctx.first_error.lock().unwrap();
                    if slot.is_none() {
                        *slot = Some(err);
                    }
                }
                ctx.token.cancel();
                break;
            }
        }
    }

    /// Downloads one block, retrying with backoff. The failure counter resets
    /// whenever an attempt made progress, so long flaky transfers still finish.
    async fn fetch_block(&self, ctx: &SegCtx, lease: Lease) -> Result<(), String> {
        let idx = lease.idx;
        let mut fails: u32 = 0;
        loop {
            if ctx.token.is_cancelled() {
                return Ok(());
            }
            let before = {
                let seg = ctx.seg.lock().unwrap();
                if !seg.owns(lease) {
                    return Ok(()); // another connection took the rest over
                }
                match seg.range(idx) {
                    Some((cursor, end)) if cursor <= end => cursor,
                    _ => return Ok(()),
                }
            };

            match self.download_range(ctx, lease).await {
                Ok(()) => return Ok(()),
                Err(BlockError::Fatal(msg)) => return Err(msg),
                Err(BlockError::Retry(msg)) => {
                    let after = ctx
                        .seg
                        .lock()
                        .unwrap()
                        .range(idx)
                        .map(|(c, _)| c)
                        .unwrap_or(before);
                    if after > before {
                        fails = 0;
                    }
                    fails += 1;
                    if fails > MAX_BLOCK_FAILS {
                        return Err(msg);
                    }
                    let delay = Duration::from_millis((500u64 << (fails - 1).min(5)).min(15_000));
                    tokio::select! {
                        _ = ctx.token.cancelled() => return Ok(()),
                        _ = tokio::time::sleep(delay) => {}
                    }
                }
            }
        }
    }

    async fn download_range(&self, ctx: &SegCtx, lease: Lease) -> Result<(), BlockError> {
        let idx = lease.idx;
        let (cursor, end) = ctx
            .seg
            .lock()
            .unwrap()
            .range(idx)
            .ok_or_else(|| BlockError::Fatal("Invalid block".to_string()))?;
        if cursor > end {
            return Ok(());
        }

        // Notices when another connection took this block over (this one was stuck
        // or far too slow): then this connection is simply dropped.
        let mut watch = tokio::time::interval(LEASE_CHECK);
        watch.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let taken_over = || !ctx.seg.lock().unwrap().owns(lease);

        // The first block of a fresh download continues the probe's answer.
        let head = if cursor == 0 { ctx.head.lock().unwrap().take() } else { None };
        let resp = match head {
            Some(resp) => resp,
            None => {
                let request = self
                    .client()
                    .get(&ctx.url)
                    .headers(ctx.headers.clone())
                    .header(RANGE, format!("bytes={cursor}-{end}"));
                let send = request.send();
                tokio::pin!(send);
                loop {
                    tokio::select! {
                        _ = ctx.token.cancelled() => return Ok(()),
                        _ = watch.tick() => {
                            if taken_over() {
                                return Ok(());
                            }
                        }
                        res = &mut send => {
                            break res.map_err(|e| BlockError::Retry(format!("Chunk request failed: {e}")))?;
                        }
                    }
                }
            }
        };

        match resp.status().as_u16() {
            206 => {
                let range = resp
                    .headers()
                    .get(CONTENT_RANGE)
                    .and_then(|v| v.to_str().ok())
                    .and_then(parse_content_range);
                if let Some((start, _, total)) = range {
                    if start != cursor {
                        return Err(BlockError::Retry(format!(
                            "Server returned the wrong range (wanted byte {cursor}, got {start})"
                        )));
                    }
                    if let Some(t) = total {
                        if t != ctx.total {
                            return Err(BlockError::Fatal(
                                "The file changed on the server (size differs). Use Redownload."
                                    .to_string(),
                            ));
                        }
                    }
                }
            }
            200 => {
                // A plain 200 is only usable for the very first block; anywhere
                // else the body would be written at the wrong offset.
                if cursor != 0 {
                    return Err(BlockError::Fatal(
                        "The server ignored the Range request, so this file can't be downloaded in parts"
                            .to_string(),
                    ));
                }
            }
            code @ (401 | 403 | 404 | 410 | 416) => {
                return Err(BlockError::Fatal(format!("HTTP {code} on block {}", idx + 1)));
            }
            code => {
                return Err(BlockError::Retry(format!("HTTP {code} on block {}", idx + 1)));
            }
        }

        let mut stream = resp.bytes_stream();
        let mut buf: Vec<u8> = Vec::with_capacity(WRITE_BUF + 64 * 1024);
        let mut buf_start = cursor;
        let mut last_flush = Instant::now();
        let mut finished = false;

        loop {
            let next = tokio::select! {
                _ = ctx.token.cancelled() => {
                    let _ = self.flush_block(ctx, lease, &mut buf, &mut buf_start).await;
                    return Ok(());
                }
                _ = watch.tick() => {
                    if taken_over() {
                        return Ok(());
                    }
                    continue;
                }
                chunk = stream.next() => chunk,
            };

            match next {
                None => break,
                Some(Err(e)) => {
                    // Keep what already arrived so the retry resumes from there.
                    let _ = self.flush_block(ctx, lease, &mut buf, &mut buf_start).await;
                    return Err(BlockError::Retry(format!("Stream read failed: {e}")));
                }
                Some(Ok(chunk)) => {
                    if chunk.is_empty() {
                        continue;
                    }
                    buf.extend_from_slice(&chunk);

                    let wait = self.limiter.reserve(chunk.len());
                    if !wait.is_zero() {
                        tokio::select! {
                            _ = ctx.token.cancelled() => {
                                let _ = self.flush_block(ctx, lease, &mut buf, &mut buf_start).await;
                                return Ok(());
                            }
                            _ = tokio::time::sleep(wait) => {}
                        }
                    }

                    if buf.len() >= WRITE_BUF || last_flush.elapsed() >= FLUSH_EVERY {
                        if self.flush_block(ctx, lease, &mut buf, &mut buf_start).await? {
                            finished = true;
                            break;
                        }
                        last_flush = Instant::now();
                    }
                }
            }
        }

        if !finished && self.flush_block(ctx, lease, &mut buf, &mut buf_start).await? {
            finished = true;
        }
        if finished {
            return Ok(());
        }

        // The body ended but the block is not complete (server closed early).
        let seg = ctx.seg.lock().unwrap();
        match seg.range(idx) {
            Some((c, e)) if c <= e && seg.owns(lease) => Err(BlockError::Retry(
                "Connection closed before the block was complete".to_string(),
            )),
            _ => Ok(()),
        }
    }

    /// Writes the buffered bytes (trimmed to the block's *current* end, which
    /// may have shrunk after a split) and advances the block's cursor.
    /// Returns `true` when the block is finished.
    async fn flush_block(
        &self,
        ctx: &SegCtx,
        lease: Lease,
        buf: &mut Vec<u8>,
        buf_start: &mut u64,
    ) -> Result<bool, BlockError> {
        let end_now = {
            let seg = ctx.seg.lock().unwrap();
            if !seg.owns(lease) {
                // Taken over: the new connection writes this part.
                buf.clear();
                return Ok(true);
            }
            seg.range(lease.idx).map(|(_, e)| e).unwrap_or(0)
        };

        let writable = if buf.is_empty() || *buf_start > end_now {
            0
        } else {
            ((end_now - *buf_start) + 1).min(buf.len() as u64) as usize
        };

        if writable > 0 {
            let data = std::mem::take(buf);
            *buf = write_blocking(&ctx.file, *buf_start, data, writable)
                .await
                .map_err(BlockError::Fatal)?;
            *buf_start += writable as u64;
            ctx.seg.lock().unwrap().advance(lease, *buf_start, Instant::now());
        }
        buf.clear();
        Ok(*buf_start > end_now)
    }

    // ───────────────────────────── single connection ─────────────────────────────

    async fn run_single_stream(
        &self,
        id: &str,
        item: &DownloadItem,
        token: CancellationToken,
        head: Option<reqwest::Response>,
    ) -> Result<(), String> {
        // The probe already received the whole file's answer: read on from it.
        let resp = match head {
            Some(resp) => resp,
            None => {
                let headers = build_headers(&item.headers);
                let request = self.client().get(&item.final_url).headers(headers);
                tokio::select! {
                    _ = token.cancelled() => return Ok(()),
                    res = request.send() => res.map_err(|e| format!("Request failed: {e}"))?,
                }
            }
        };

        if !resp.status().is_success() {
            return Err(format!("HTTP {}", resp.status().as_u16()));
        }

        let total = resp.content_length().or(item.total_bytes);
        let part = part_path(&item.save_path);
        let file = Arc::new(
            OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .open(&part)
                .map_err(|e| format!("File create failed: {e}"))?,
        );

        {
            let mut list = self.downloads.lock().unwrap();
            if let Some(d) = list.iter_mut().find(|x| x.id == id) {
                d.total_bytes = total;
                d.downloaded_bytes = 0;
                d.active_connections = 1;
            }
        }

        let mut stream = resp.bytes_stream();
        let mut written = 0u64;
        let mut buf: Vec<u8> = Vec::with_capacity(WRITE_BUF + 64 * 1024);
        let mut last_flush = Instant::now();

        macro_rules! flush {
            () => {{
                if !buf.is_empty() {
                    let len = buf.len();
                    let data = std::mem::take(&mut buf);
                    buf = write_blocking(&file, written, data, len).await?;
                    buf.clear();
                    written += len as u64;
                    let mut list = self.downloads.lock().unwrap();
                    if let Some(d) = list.iter_mut().find(|x| x.id == id) {
                        d.downloaded_bytes = written;
                        d.active_connections = 1;
                    }
                }
            }};
        }

        loop {
            let next = tokio::select! {
                _ = token.cancelled() => {
                    flush!();
                    return Ok(());
                }
                chunk = stream.next() => chunk,
            };
            match next {
                None => break,
                Some(Err(e)) => {
                    flush!();
                    return Err(format!("Stream read failed: {e}"));
                }
                Some(Ok(chunk)) => {
                    buf.extend_from_slice(&chunk);
                    let wait = self.limiter.reserve(chunk.len());
                    if !wait.is_zero() {
                        tokio::select! {
                            _ = token.cancelled() => {
                                flush!();
                                return Ok(());
                            }
                            _ = tokio::time::sleep(wait) => {}
                        }
                    }
                    if buf.len() >= WRITE_BUF || last_flush.elapsed() >= FLUSH_EVERY {
                        flush!();
                        last_flush = Instant::now();
                    }
                }
            }
        }
        flush!();

        if let Some(t) = total {
            if written != t {
                return Err(format!(
                    "Connection closed early: received {written} of {t} bytes"
                ));
            }
        }

        let mut list = self.downloads.lock().unwrap();
        if let Some(d) = list.iter_mut().find(|x| x.id == id) {
            if d.total_bytes.is_none() {
                d.total_bytes = Some(written);
            }
        }
        Ok(())
    }

    // ───────────────────────────── yt-dlp ─────────────────────────────

    async fn run_ytdlp(
        &self,
        id: &str,
        item: &DownloadItem,
        token: CancellationToken,
    ) -> Result<(), String> {
        let opts = &item.media_options;
        let q = opts.quality.as_str();
        let height_num = q.trim_end_matches('p').parse::<u32>().ok();
        let (limit_kbps, proxy) = {
            let s = self.settings.lock().unwrap();
            (s.speed_limit_kbps, s.proxy.clone())
        };

        let conns_str = item.connections.clamp(1, 16).to_string();
        // No `--http-chunk-size` here. With it, yt-dlp asks for a range past the end of every HLS/DASH
        // fragment ("Conflicting range"), retries ten times and then skips the fragment: the download
        // crawls at a few MB and the video comes out with holes. (Measured on a vidio.com stream: 8 MB
        // in 24 s with the option, 213 MB in 21 s without.) YouTube is cut into chunks by yt-dlp itself.
        let mut args: Vec<String> = vec![
            "--no-simulate".to_string(),
            "--progress".to_string(),
            "--newline".to_string(),
            "--no-colors".to_string(),
            "--encoding".to_string(),
            "utf-8".to_string(),
            "--js-runtimes".to_string(),
            "node".to_string(),
            "--concurrent-fragments".to_string(),
            conns_str,
            if opts.playlist {
                "--yes-playlist".to_string()
            } else {
                "--no-playlist".to_string()
            },
        ];

        if limit_kbps > 0 {
            args.push("--limit-rate".to_string());
            args.push(format!("{limit_kbps}K"));
        }
        if !proxy.trim().is_empty() {
            args.push("--proxy".to_string());
            args.push(proxy.trim().to_string());
        }

        match opts.mode.as_str() {
            "audio" => {
                args.push("-f".to_string());
                args.push("bestaudio/best".to_string());
                args.push("-x".to_string());
                args.push("--audio-format".to_string());
                let af = if opts.audio_format.is_empty() {
                    "mp3"
                } else {
                    opts.audio_format.as_str()
                };
                args.push(af.to_string());
                if af == "mp3" || af == "m4a" || af == "opus" {
                    let bitrate = match opts.audio_bitrate.as_str() {
                        "128" => "128K",
                        "320" => "320K",
                        _ => "192K",
                    };
                    args.push("--audio-quality".to_string());
                    args.push(bitrate.to_string());
                }
            }
            "mute" => {
                args.push("-f".to_string());
                let fmt = match height_num {
                    Some(h) => format!(
                        "bestvideo[height<={h}][ext=mp4]/bestvideo[height<={h}]/best[height<={h}]"
                    ),
                    None => "bestvideo[ext=mp4]/bestvideo/best".to_string(),
                };
                args.push(fmt);
            }
            _ => {
                let container = if opts.video_format.is_empty() {
                    "mp4"
                } else {
                    opts.video_format.as_str()
                };
                args.push("-f".to_string());
                let fmt = match (height_num, container) {
                    (Some(h), "mp4") => format!(
                        "bv*[height<={h}][vcodec^=avc1]+ba[acodec^=mp4a]/bv*[height<={h}][ext=mp4]+ba[ext=m4a]/bv*[height<={h}]+ba/b[height<={h}]/b"
                    ),
                    (Some(h), _) => format!("bv*[height<={h}]+ba/b[height<={h}]/b"),
                    (None, "mp4") => {
                        "bv*[vcodec^=avc1]+ba[acodec^=mp4a]/bv*[ext=mp4]+ba[ext=m4a]/bv*+ba/b"
                            .to_string()
                    }
                    (None, _) => "bv*+ba/b".to_string(),
                };
                args.push(fmt);

                if matches!(container, "mp4" | "mkv" | "webm") {
                    args.push("--merge-output-format".to_string());
                    args.push(container.to_string());
                    if container == "mp4" {
                        args.push("--remux-video".to_string());
                        args.push("mp4".to_string());
                    }
                }
            }
        }

        if opts.subtitles && opts.mode != "audio" {
            args.extend([
                "--write-subs".to_string(),
                "--write-auto-subs".to_string(),
                "--embed-subs".to_string(),
            ]);
        }

        if let Some(browser) = opts
            .cookies_browser
            .as_deref()
            .filter(|s| !s.is_empty() && *s != "none")
        {
            args.push("--cookies-from-browser".to_string());
            args.push(browser.to_string());
        }

        let start = opts.clip_start.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let end = opts.clip_end.as_deref().map(str::trim).filter(|s| !s.is_empty());
        if start.is_some() || end.is_some() {
            let section = format!("*{}-{}", start.unwrap_or("0"), end.unwrap_or("inf"));
            args.push("--download-sections".to_string());
            args.push(section);
        }

        let output_tpl = Path::new(&item.save_dir)
            .join("%(title).140B [%(id)s].%(ext)s")
            .to_string_lossy()
            .into_owned();

        args.extend([
            "--progress-template".to_string(),
            "download:4rt_prog:%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s|%(progress.speed)s|%(progress.eta)s|%(progress.fragment_index)s|%(progress.fragment_count)s|%(progress.filename)s".to_string(),
            "--print".to_string(),
            "pre_process:4rt_title:%(title)s".to_string(),
            "--print".to_string(),
            "after_move:4rt_file:%(filepath)s|%(width)s|%(height)s".to_string(),
            "-o".to_string(),
            output_tpl,
            "--".to_string(),
            item.url.clone(),
        ]);

        let mut cmd = Command::new("yt-dlp");
        cmd.args(&args);
        cmd.env("PYTHONIOENCODING", "utf-8");
        cmd.env("PYTHONUNBUFFERED", "1");
        cmd.stdout(std::process::Stdio::piped());
        cmd.stderr(std::process::Stdio::piped());
        cmd.kill_on_drop(true);
        #[cfg(windows)]
        cmd.creation_flags(0x08000000);

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to start yt-dlp (ensure yt-dlp.exe is on PATH): {e}"))?;

        {
            let mut list = self.downloads.lock().unwrap();
            if let Some(d) = list.iter_mut().find(|x| x.id == id) {
                d.status = DownloadStatus::Downloading;
                d.active_connections = 1;
            }
        }
        self.emit_snapshot();

        let stdout = child.stdout.take().ok_or("yt-dlp stdout unavailable")?;
        let stderr = child.stderr.take();
        let mut reader = BufReader::new(stdout).lines();

        // Keep the most useful error line (yt-dlp prefixes real errors with "ERROR").
        let stderr_tail = Arc::new(Mutex::new(String::new()));
        let stderr_task = stderr.map(|err_stream| {
            let tail = Arc::clone(&stderr_tail);
            tokio::spawn(async move {
                let mut r = BufReader::new(err_stream).lines();
                while let Ok(Some(line)) = r.next_line().await {
                    let t = line.trim();
                    if t.is_empty() {
                        continue;
                    }
                    let mut g = tail.lock().unwrap();
                    if t.starts_with("ERROR") || !g.starts_with("ERROR") {
                        *g = t.to_string();
                    }
                }
            })
        });

        let mut media_progress = MediaProgress::default();
        let mut last_emit = Instant::now();
        // The size shown so far is from an earlier run (and, before the fix, could be absurd): it is
        // worked out again from this run's first lines, so until then the item says "Receiving…".
        {
            let mut list = self.downloads.lock().unwrap();
            if let Some(d) = list.iter_mut().find(|x| x.id == id) {
                d.total_bytes = None;
                d.eta_seconds = None;
            }
        }

        loop {
            tokio::select! {
                _ = token.cancelled() => {
                    kill_process_tree(&mut child).await;
                    return Ok(());
                }
                line_res = reader.next_line() => {
                    match line_res {
                        Ok(Some(line)) => {
                            if let Some(title) = line.strip_prefix("4rt_title:") {
                                let clean = title.trim();
                                if !clean.is_empty() {
                                    let mut list = self.downloads.lock().unwrap();
                                    if let Some(d) = list.iter_mut().find(|x| x.id == id) {
                                        d.filename = clean.to_string();
                                    }
                                    drop(list);
                                    self.emit_snapshot();
                                }
                            } else if let Some(payload) = line.strip_prefix("4rt_prog:") {
                                // The file name is last: it may contain a `|` itself.
                                let parts: Vec<&str> = payload.splitn(8, '|').collect();
                                if parts.len() >= 5 {
                                    let num = |s: &str| s.trim().parse::<f64>().ok().filter(|v| v.is_finite() && *v >= 0.0).map(|v| v as u64);
                                    let frag = match (parts.get(5).and_then(|s| num(s)), parts.get(6).and_then(|s| num(s))) {
                                        (Some(i), Some(c)) if c > 0 => Some((i, c)),
                                        _ => None,
                                    };
                                    let (dl, tot) = media_progress.update(
                                        num(parts[0]),
                                        num(parts[1]),
                                        num(parts[2]),
                                        frag,
                                        parts.get(7).map(|s| s.trim()),
                                    );
                                    let spd = parts[3].trim().parse::<f64>().ok().map(|v| v as u64);
                                    let eta = parts[4].trim().parse::<f64>().ok().map(|v| v as u64);

                                    let mut list = self.downloads.lock().unwrap();
                                    if let Some(d) = list.iter_mut().find(|x| x.id == id) {
                                        if let Some(b) = dl {
                                            d.downloaded_bytes = b;
                                        }
                                        if let Some(t) = tot {
                                            d.total_bytes = Some(t);
                                        }
                                        if let Some(s) = spd {
                                            d.speed_bps = s;
                                        }
                                        if let Some(e) = eta {
                                            d.eta_seconds = Some(e);
                                        }
                                    }
                                    drop(list);
                                    if last_emit.elapsed() >= Duration::from_millis(250) {
                                        last_emit = Instant::now();
                                        self.emit_snapshot();
                                    }
                                }
                            } else if let Some(file_payload) = line.strip_prefix("4rt_file:") {
                                let mut parts = file_payload.split('|');
                                let filepath = parts.next().unwrap_or("").trim();
                                let w_val = parts.next().and_then(|s| s.trim().parse::<u32>().ok());
                                let h_val = parts.next().and_then(|s| s.trim().parse::<u32>().ok());
                                let p = PathBuf::from(filepath);
                                let mut list = self.downloads.lock().unwrap();
                                if let Some(d) = list.iter_mut().find(|x| x.id == id) {
                                    d.save_path = p.to_string_lossy().into_owned();
                                    if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
                                        d.filename = name.to_string();
                                    }
                                    if d.media_options.mode != "audio" {
                                        let actual_tier = match (w_val, h_val) {
                                            (Some(w), Some(h)) if w > 0 && h > 0 => Some(w.min(h)),
                                            (_, Some(h)) if h > 0 => Some(h),
                                            _ => None,
                                        };
                                        if let Some(t) = actual_tier {
                                            let normalized = if t >= 2100 {
                                                "2160".to_string()
                                            } else if t >= 1400 {
                                                "1440".to_string()
                                            } else if t >= 1040 {
                                                "1080".to_string()
                                            } else if t >= 700 {
                                                "720".to_string()
                                            } else if t >= 460 {
                                                "480".to_string()
                                            } else {
                                                t.to_string()
                                            };
                                            d.media_options.quality = normalized;
                                        }
                                    }
                                    if let Ok(meta) = std::fs::metadata(&p) {
                                        d.total_bytes = Some(meta.len());
                                        d.downloaded_bytes = meta.len();
                                    }
                                    refresh_category(d);
                                }
                            }
                        }
                        Ok(None) => break,
                        Err(e) => return Err(format!("yt-dlp output read error: {e}")),
                    }
                }
            }
        }

        let status = child
            .wait()
            .await
            .map_err(|e| format!("yt-dlp wait failed: {e}"))?;
        if !status.success() {
            // The reader may still be draining the last lines: wait for it so the
            // real reason (not an empty message) is what the user sees.
            if let Some(task) = stderr_task {
                let _ = tokio::time::timeout(Duration::from_secs(2), task).await;
            }
            let err_msg = stderr_tail.lock().unwrap().clone();
            let err_msg = err_msg.trim_start_matches("ERROR:").trim().to_string();
            return Err(if err_msg.is_empty() {
                format!("yt-dlp exited with code {:?}", status.code())
            } else {
                err_msg
            });
        }

        let mut list = self.downloads.lock().unwrap();
        if let Some(d) = list.iter_mut().find(|x| x.id == id) {
            if let Ok(meta) = std::fs::metadata(&d.save_path) {
                if meta.len() > 0 {
                    d.total_bytes = Some(meta.len());
                    d.downloaded_bytes = meta.len();
                    return Ok(());
                }
            }
            if d.downloaded_bytes == 0 {
                return Err("No downloadable media found at this URL".to_string());
            }
        }
        Ok(())
    }
}

/// Turns yt-dlp's progress lines into one running count for the whole item. yt-dlp downloads the video
/// and the audio one after the other, each counting from zero, and for fragmented streams (HLS, DASH)
/// it only has an *estimate* of the size: wild at the start (a few KB in, it may say 900 MB), and
/// inflated whenever fragments are slow or retried (it counts the half-received ones). So for those
/// streams the size is worked out here, from the fragments that are complete.
#[derive(Default)]
struct MediaProgress {
    /// Bytes of the streams that are finished.
    offset: u64,
    /// The most bytes the current stream has reported.
    peak: u64,
    file: Option<String>,
    /// Fragments finished in the current stream, and the byte count when the last one finished.
    frag_index: u64,
    complete: u64,
}

impl MediaProgress {
    /// Estimates are ignored until this much of the stream has arrived.
    const MIN_FOR_ESTIMATE: u64 = 256 * 1024;
    /// A size worked out from fewer finished fragments than this would be a guess: the byte count
    /// also holds the fragments still on their way (8 at a time by default), which inflates it.
    const MIN_FRAGMENTS: u64 = 8;

    /// `(downloaded, total)` of the whole item after one line. `file` is the stream's file name when
    /// yt-dlp gives it: a new name is a new stream. A drop of the counter *inside* one file is only a
    /// fragment being tried again (slow or flaky servers do that all the time), never a new stream.
    fn update(
        &mut self,
        dl: Option<u64>,
        exact: Option<u64>,
        estimate: Option<u64>,
        frag: Option<(u64, u64)>,
        file: Option<&str>,
    ) -> (Option<u64>, Option<u64>) {
        let file = file.filter(|f| !f.is_empty() && *f != "NA");
        let new_stream = match (file, self.file.as_deref(), dl) {
            (Some(f), Some(prev), _) => f != prev,
            // No names (very old yt-dlp): only a fall to under half of what the stream had counts.
            (None, _, Some(d)) => self.peak > 1024 * 1024 && d < self.peak / 2,
            _ => false,
        };
        if new_stream {
            self.offset = self.offset.saturating_add(self.peak);
            self.peak = 0;
            self.frag_index = 0;
            self.complete = 0;
        }
        if let Some(f) = file {
            self.file = Some(f.to_string());
        }
        if let Some(d) = dl {
            self.peak = self.peak.max(d);
        }
        let done = dl.map(|d| self.offset.saturating_add(d));
        if let (Some((index, _)), Some(d)) = (frag, dl) {
            if index > self.frag_index {
                self.frag_index = index;
                self.complete = d;
            }
        }
        let guess = match frag {
            Some((_, count)) if self.frag_index >= Self::MIN_FRAGMENTS => Some(self.complete.saturating_mul(count) / self.frag_index),
            Some(_) => None,
            None => estimate.filter(|_| self.peak >= Self::MIN_FOR_ESTIMATE),
        };
        let size = exact.or(guess);
        let total = match size {
            // a size can never be smaller than what has been received
            Some(t) => Some(self.offset.saturating_add(t.max(dl.unwrap_or(0)))),
            // the next stream has no size yet: the total at least covers what is already there
            None if self.offset > 0 => done,
            None => None,
        };
        (done, total)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_fragment_that_is_tried_again_does_not_grow_the_total() {
        // The bug: a slow server made yt-dlp retry fragments; every dip of the counter was taken for a
        // new stream and the (inflated) estimate was added each time, until the size was 1.7 TB.
        let mut p = MediaProgress::default();
        let est = Some(1_600_000_000);
        let mut last = (None, None);
        for round in 0..200u64 {
            for dl in [round * 2_000_000 + 1_000_000, round * 2_000_000 + 1_900_000] {
                p.update(Some(dl), None, est, None, Some("clip.mp4"));
            }
            // the fragment fails halfway and starts again: the counter falls back by about 1 MB
            last = p.update(Some(round * 2_000_000 + 900_000), None, est, None, Some("clip.mp4"));
        }
        let (done, total) = (last.0.unwrap(), last.1.unwrap());
        assert!(total <= 1_600_000_000 && total >= done, "total {total} done {done}");
        assert!(done < 500_000_000, "done {done}");
    }

    #[test]
    fn video_then_audio_adds_up_by_what_was_really_downloaded() {
        let mut p = MediaProgress::default();
        p.update(Some(300_000), None, Some(80_000_000), None, Some("v.f137.mp4"));
        let (done, total) = p.update(Some(70_000_000), Some(70_000_000), None, None, Some("v.f137.mp4"));
        assert_eq!((done, total), (Some(70_000_000), Some(70_000_000)));
        // the audio starts from zero in a new file: the video's real size is kept, not its old estimate
        let (done, total) = p.update(Some(10_000), None, Some(9_000_000), None, Some("v.f140.m4a"));
        assert_eq!(done, Some(70_010_000));
        assert_eq!(total, Some(70_010_000), "an estimate this early is not used yet, and the total never trails the download");
        let (done, total) = p.update(Some(2_000_000), None, Some(9_000_000), None, Some("v.f140.m4a"));
        assert_eq!((done, total), (Some(72_000_000), Some(79_000_000)));
    }

    #[test]
    fn the_estimate_is_not_believed_before_something_has_arrived() {
        let mut p = MediaProgress::default();
        // 2 KB in, yt-dlp says "883 MB": nothing is shown as the total yet
        assert_eq!(p.update(Some(2405), None, Some(883_077_619), None, Some("a.mp4")), (Some(2405), None));
        // an exact size is always used
        assert_eq!(p.update(Some(2405), Some(5000), Some(883_077_619), None, Some("a.mp4")), (Some(2405), Some(5000)));
        // once data is flowing the estimate is shown, and never less than what is already there
        assert_eq!(p.update(Some(3_000_000), None, Some(2_000_000), None, Some("a.mp4")).1, Some(3_000_000));
    }

    #[test]
    fn a_fragmented_stream_gets_its_size_from_the_fragments_that_are_complete() {
        // From a real run on a slow server: 751 fragments, about 2 MB each. yt-dlp's own estimate said
        // 7 800 MB with 8 MB downloaded (it counted the half-received fragments).
        let mut p = MediaProgress::default();
        let est = Some(7_845_000_000);
        for index in 1..MediaProgress::MIN_FRAGMENTS {
            let (done, total) = p.update(Some(index * 2_100_000), None, est, Some((index, 751)), Some("v.mp4"));
            assert_eq!(done, Some(index * 2_100_000));
            assert_eq!(total, None, "{index} fragments are not enough to say anything");
        }
        let n = MediaProgress::MIN_FRAGMENTS;
        let (_, total) = p.update(Some(n * 2_100_000), None, est, Some((n, 751)), Some("v.mp4"));
        let total = total.unwrap();
        assert!((1_500_000_000..1_700_000_000).contains(&total), "{total}");
        // more of the next fragment arrives, or one is retried: the size does not move
        assert_eq!(p.update(Some(n * 2_100_000 + 1_500_000), None, est, Some((n, 751)), Some("v.mp4")).1, Some(total));
        assert_eq!(p.update(Some(n * 2_100_000 - 700_000), None, est, Some((n, 751)), Some("v.mp4")).1, Some(total));
    }

    #[test]
    fn without_file_names_only_a_real_restart_counts_as_a_new_stream() {
        let mut p = MediaProgress::default();
        p.update(Some(40_000_000), None, Some(41_000_000), None, None);
        // a retry costs one fragment (2 MB): same stream
        let (done, _) = p.update(Some(38_000_000), None, Some(41_000_000), None, None);
        assert_eq!(done, Some(38_000_000));
        // a restart from zero is the next stream
        let (done, _) = p.update(Some(1_000), None, None, None, None);
        assert_eq!(done, Some(40_001_000));
    }

    fn info(final_url: &str, cd: Option<&str>, ct: Option<&str>) -> ProbeInfo {
        ProbeInfo {
            final_url: final_url.to_string(),
            supports_ranges: true,
            total_bytes: Some(10),
            cd_filename: cd.map(str::to_string),
            content_type: ct.map(str::to_string),
        }
    }

    fn finish_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("4rt-finish-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn finishing_moves_the_part_file_to_its_name() {
        let dir = finish_dir("moves");
        let save = dir.join("a.bin");
        let save_str = save.to_str().unwrap();
        std::fs::write(part_path(save_str), b"12345").unwrap();
        let moved = finalize_on_disk(save_str, Some(5), "a.bin").unwrap();
        assert_eq!(moved, Some((save.clone(), None)));
        assert_eq!(std::fs::read(&save).unwrap(), b"12345");
        assert!(!part_path(save_str).exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn finishing_picks_another_name_when_ours_was_taken() {
        let dir = finish_dir("taken");
        let save = dir.join("a.bin");
        let save_str = save.to_str().unwrap();
        std::fs::write(&save, b"someone else").unwrap();
        std::fs::write(part_path(save_str), b"12345").unwrap();
        let (target, name) = finalize_on_disk(save_str, Some(5), "a.bin").unwrap().unwrap();
        assert_eq!(name.as_deref(), Some("a (1).bin"));
        assert_eq!(std::fs::read(&target).unwrap(), b"12345");
        assert_eq!(std::fs::read(&save).unwrap(), b"someone else");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn finishing_refuses_a_file_of_the_wrong_size_and_keeps_it() {
        let dir = finish_dir("size");
        let save = dir.join("a.bin");
        let save_str = save.to_str().unwrap();
        std::fs::write(part_path(save_str), b"12345").unwrap();
        let err = finalize_on_disk(save_str, Some(9), "a.bin").unwrap_err();
        assert!(err.contains("Size mismatch"), "{err}");
        assert!(part_path(save_str).exists());
        assert!(!save.exists());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn finishing_tells_a_finished_file_from_a_missing_one() {
        let dir = finish_dir("missing");
        let save = dir.join("a.bin");
        let save_str = save.to_str().unwrap();
        let err = finalize_on_disk(save_str, Some(5), "a.bin").unwrap_err();
        assert!(err.contains("missing"), "{err}");
        std::fs::write(&save, b"12345").unwrap();
        assert_eq!(finalize_on_disk(save_str, Some(5), "a.bin").unwrap(), None);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn user_chosen_name_is_never_replaced() {
        let i = info("https://x.test/real.zip", Some("server.zip"), None);
        assert_eq!(resolve_filename("mine.zip", true, &i), "mine.zip");
    }

    #[test]
    fn content_disposition_beats_the_url_name() {
        let i = info("https://x.test/dl?id=4", Some("report.pdf"), Some("application/pdf"));
        assert_eq!(resolve_filename("dl", false, &i), "report.pdf");
    }

    #[test]
    fn redirect_target_name_is_used_when_the_original_has_no_extension() {
        let i = info("https://cdn.test/files/archive.zip?sig=1", None, None);
        assert_eq!(resolve_filename("download", false, &i), "archive.zip");
    }

    #[test]
    fn script_urls_take_the_name_from_the_final_url() {
        let i = info("https://cdn.test/files/setup.exe", None, None);
        assert_eq!(resolve_filename("get.php", false, &i), "setup.exe");
    }

    #[test]
    fn mime_type_supplies_a_missing_extension() {
        let i = info("https://x.test/dl", None, Some("application/zip"));
        assert_eq!(resolve_filename("dl", false, &i), "dl.zip");
    }

    #[test]
    fn existing_extensions_are_left_alone() {
        let i = info("https://x.test/a.bin", None, Some("application/zip"));
        assert_eq!(resolve_filename("movie.mkv", false, &i), "movie.mkv");
    }

    #[test]
    fn forwarded_headers_cannot_break_segmentation() {
        let mut extra = HashMap::new();
        extra.insert("Range".to_string(), "bytes=5-".to_string());
        extra.insert("Host".to_string(), "evil.test".to_string());
        extra.insert("Accept-Encoding".to_string(), "gzip".to_string());
        extra.insert("Referer".to_string(), "https://site.test/".to_string());
        extra.insert("Cookie".to_string(), "a=b".to_string());
        let h = build_headers(&extra);
        assert!(h.get("range").is_none());
        assert!(h.get("host").is_none());
        assert_eq!(h.get("accept-encoding").unwrap(), "identity");
        assert_eq!(h.get("referer").unwrap(), "https://site.test/");
        assert_eq!(h.get("cookie").unwrap(), "a=b");
    }

    #[test]
    fn url_validation() {
        assert!(validate_url("https://example.com/a.zip").is_ok());
        assert!(validate_url("  http://example.com  ").is_ok());
        assert!(validate_url("ftp://example.com/a").is_err());
        assert!(validate_url("file:///C:/Windows/win.ini").is_err());
        assert!(validate_url("javascript:alert(1)").is_err());
        assert!(validate_url("").is_err());
        assert!(validate_url(&format!("https://x.test/{}", "a".repeat(9000))).is_err());
    }

    #[test]
    fn part_files_sit_next_to_the_target() {
        assert_eq!(
            part_path("C:\\dl\\movie.mkv"),
            PathBuf::from("C:\\dl\\movie.mkv.4rt")
        );
    }

    #[test]
    fn category_folders_follow_the_setting() {
        assert_eq!(target_dir("C:\\dl", "video"), Path::new("C:\\dl").join("Video"));
        assert_eq!(target_dir("C:\\dl", "other"), PathBuf::from("C:\\dl"));
    }

    fn item(id: &str, path: &str, status: DownloadStatus) -> DownloadItem {
        DownloadItem {
            id: id.to_string(),
            url: format!("https://x.test/{id}"),
            final_url: String::new(),
            filename: String::new(),
            save_dir: String::new(),
            save_path: path.to_string(),
            total_bytes: None,
            downloaded_bytes: 0,
            speed_bps: 0,
            eta_seconds: None,
            connections: 1,
            active_connections: 0,
            supports_ranges: false,
            is_media: false,
            source_label: String::new(),
            media_options: Default::default(),
            status,
            error: None,
            headers: HashMap::new(),
            blocks: vec![],
            created_at: 0,
            completed_at: None,
            speed_history: vec![],
            category: String::new(),
            auto_dir: false,
            custom_name: false,
            seq: 0,
            retries: 0,
            retry_after: 0,
            active_ms: 0,
            is_torrent: false,
            info_hash: String::new(),
            peers: 0,
            seeds: 0,
            upload_bps: 0,
            uploaded_bytes: 0,
            file_count: 0,
            torrent_files: Vec::new(),
            note: String::new(),
            checksum: String::new(),
            checksum_expected: String::new(),
            checksum_ok: None,
            last_try: 0,
            description: String::new(),
        }
    }

    #[test]
    fn unfinished_downloads_reserve_their_file_name() {
        let list = vec![
            item("a", "Z:\\nowhere\\file.zip", DownloadStatus::Queued),
            item("b", "Z:\\nowhere\\done.zip", DownloadStatus::Completed),
        ];
        // Same name as a queued download: taken (two adds must not share a file).
        assert!(path_taken(&list, Path::new("Z:\\nowhere\\file.zip"), None));
        // ...unless we are that very download.
        assert!(!path_taken(&list, Path::new("Z:\\nowhere\\file.zip"), Some("a")));
        // Completed entries do not reserve names: only the real file on disk counts.
        assert!(!path_taken(&list, Path::new("Z:\\nowhere\\done.zip"), None));
        assert!(!path_taken(&list, Path::new("Z:\\nowhere\\other.zip"), None));
    }
}
