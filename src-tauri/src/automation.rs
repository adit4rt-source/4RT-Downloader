//! Things 4RT does on its own: the download schedule, the "when everything is
//! done" action (quit / sleep / shut down), clipboard watching, and checksums.

use crate::engine::Engine;
use crate::model::{ChecksumResult, DownloadStatus, Settings};
use crate::util::{category_for, detect_source, filename_from_url, is_magnet, is_torrent_url};
use serde::Serialize;
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};

// ───────────────────────────── schedule ─────────────────────────────

/// `"07:30"` → minutes after midnight.
pub fn parse_hhmm(s: &str) -> Option<u32> {
    let (h, m) = s.trim().split_once(':')?;
    let (h, m): (u32, u32) = (h.trim().parse().ok()?, m.trim().parse().ok()?);
    (h < 24 && m < 60).then_some(h * 60 + m)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScheduleEvent {
    Start,
    Stop,
}

/// What the schedule asks for at this minute. `weekday`: 0 = Monday … 6 = Sunday.
pub fn schedule_event(s: &Settings, minute_of_day: u32, weekday: u32) -> Option<ScheduleEvent> {
    if !s.schedule_enabled || s.schedule_days & (1 << (weekday % 7)) == 0 {
        return None;
    }
    if parse_hhmm(&s.schedule_start) == Some(minute_of_day) {
        return Some(ScheduleEvent::Start);
    }
    if parse_hhmm(&s.schedule_stop) == Some(minute_of_day) {
        return Some(ScheduleEvent::Stop);
    }
    None
}

/// Local time as (weekday 0 = Monday, minute of the day).
#[cfg(windows)]
pub fn local_now() -> (u32, u32) {
    // SAFETY: GetLocalTime only fills in the returned struct.
    let t = unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
    ((t.wDayOfWeek as u32 + 6) % 7, t.wHour as u32 * 60 + t.wMinute as u32)
}

#[cfg(not(windows))]
pub fn local_now() -> (u32, u32) {
    let secs = crate::util::now_secs();
    let days = secs / 86_400;
    // 1970-01-01 was a Thursday (weekday 3 when Monday = 0).
    (((days + 3) % 7) as u32, ((secs % 86_400) / 60) as u32)
}

// ───────────────────────────── state kept by the engine ─────────────────────────────

pub const AFTER_ACTIONS: &[&str] = &["none", "quit", "sleep", "shutdown"];

pub struct Automation {
    after_action: Mutex<String>,
    deadline: Mutex<Option<Instant>>,
    /// Something was downloading or waiting since the action was chosen.
    had_work: AtomicBool,
    /// Last (weekday, minute) the schedule looked at, so each minute fires once.
    last_minute: Mutex<Option<(u32, u32)>>,
}

impl Default for Automation {
    fn default() -> Self {
        Self {
            after_action: Mutex::new("none".to_string()),
            deadline: Mutex::new(None),
            had_work: AtomicBool::new(false),
            last_minute: Mutex::new(None),
        }
    }
}

fn countdown_secs() -> u64 {
    std::env::var("FOURRT_AFTER_DELAY_SECS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(30)
}

impl Automation {
    pub fn after_action(&self) -> String {
        self.after_action.lock().unwrap().clone()
    }

    pub fn countdown_left(&self) -> u64 {
        self.deadline
            .lock()
            .unwrap()
            .map(|d| d.saturating_duration_since(Instant::now()).as_secs_f64().ceil() as u64)
            .map(|s| s.max(1))
            .unwrap_or(0)
    }

    pub fn set_after_action(&self, action: &str, has_work: bool) -> Result<(), String> {
        if !AFTER_ACTIONS.contains(&action) {
            return Err(format!("Unknown action: {action}"));
        }
        *self.after_action.lock().unwrap() = action.to_string();
        *self.deadline.lock().unwrap() = None;
        self.had_work.store(has_work, Ordering::SeqCst);
        Ok(())
    }

    /// A download was added or resumed: once the list is empty again, the chosen
    /// action runs (even when the download finished between two ticks).
    pub fn note_work(&self) {
        if self.after_action() != "none" {
            self.had_work.store(true, Ordering::SeqCst);
        }
    }

    /// The schedule settings changed: look at the current minute again.
    pub fn reset_schedule(&self) {
        *self.last_minute.lock().unwrap() = None;
    }
}

/// Called by the engine's ticker (twice a second).
pub fn tick(engine: &Arc<Engine>, has_work: bool) {
    let auto = &engine.automation;

    // The schedule.
    let settings = engine.settings.lock().unwrap().clone();
    if settings.schedule_enabled {
        let now = local_now();
        let fresh = {
            let mut last = auto.last_minute.lock().unwrap();
            let fresh = *last != Some(now);
            *last = Some(now);
            fresh
        };
        if fresh {
            match schedule_event(&settings, now.1, now.0) {
                Some(ScheduleEvent::Start) => {
                    engine.resume_all();
                    let _ = engine.app.emit("4rt:schedule", "start");
                }
                Some(ScheduleEvent::Stop) => {
                    engine.pause_all();
                    let _ = engine.app.emit("4rt:schedule", "stop");
                }
                None => {}
            }
        }
    }

    // The "when everything is done" action.
    let action = auto.after_action();
    if action == "none" {
        return;
    }
    if has_work {
        auto.had_work.store(true, Ordering::SeqCst);
        if auto.deadline.lock().unwrap().take().is_some() {
            engine.emit_snapshot(); // new work arrived: the countdown stops
        }
        return;
    }
    if !auto.had_work.load(Ordering::SeqCst) {
        return; // chosen while nothing was running: wait for something to finish
    }
    let due = {
        let mut deadline = auto.deadline.lock().unwrap();
        match *deadline {
            None => {
                *deadline = Some(Instant::now() + Duration::from_secs(countdown_secs()));
                drop(deadline);
                engine.emit_snapshot();
                let _ = engine.app.emit("4rt:after-countdown", &action);
                engine.notify("All downloads finished", &format!("4RT will {} in {} seconds. Open 4RT to cancel.", verb(&action), countdown_secs()));
                false
            }
            Some(d) => Instant::now() >= d,
        }
    };
    if due {
        let _ = auto.set_after_action("none", false);
        engine.emit_snapshot();
        run_after_action(Arc::clone(engine), action);
    }
}

fn verb(action: &str) -> &'static str {
    match action {
        "quit" => "close",
        "sleep" => "put the computer to sleep",
        "shutdown" => "shut down the computer",
        _ => "do nothing",
    }
}

/// `FOURRT_DRY_POWER=1` (tests): sleep / shut down only write `power-dry-run.txt`.
fn dry_power() -> bool {
    std::env::var("FOURRT_DRY_POWER").map(|v| v == "1").unwrap_or(false)
}

fn run_after_action(engine: Arc<Engine>, action: String) {
    tauri::async_runtime::spawn(async move {
        match action.as_str() {
            "quit" => {
                engine.shutdown().await;
                engine.app.exit(0);
            }
            "sleep" | "shutdown" if dry_power() => {
                let _ = std::fs::write(engine.data_dir.join("power-dry-run.txt"), &action);
            }
            "sleep" => {
                engine.persist_downloads();
                engine.persist_settings();
                power::sleep();
            }
            "shutdown" => {
                engine.shutdown().await;
                power::shutdown();
                engine.app.exit(0);
            }
            _ => {}
        }
    });
}

#[cfg(windows)]
mod power {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    pub fn sleep() {
        // SAFETY: plain Win32 call without pointers. (false, false, false) = sleep, not hibernate.
        unsafe {
            let _ = windows::Win32::System::Power::SetSuspendState(false, false, false);
        }
    }

    pub fn shutdown() {
        let _ = std::process::Command::new("shutdown")
            .args(["/s", "/t", "0"])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn();
    }
}

#[cfg(not(windows))]
mod power {
    pub fn sleep() {
        let _ = std::process::Command::new("systemctl").arg("suspend").spawn();
    }
    pub fn shutdown() {
        let _ = std::process::Command::new("systemctl").arg("poweroff").spawn();
    }
}

// ───────────────────────────── clipboard ─────────────────────────────

const CLIP_EXTRA_EXTENSIONS: &[&str] = &["pdf", "epub", "mobi", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "torrent"];

/// The links in copied text that are worth offering as a download: magnet links,
/// `.torrent` files, files with a download-type extension (archives, programs,
/// video, music, PDFs…) and pages of supported video / music / file-host sites.
pub fn clipboard_links(text: &str) -> Vec<String> {
    if text.len() > 100_000 {
        return Vec::new();
    }
    let mut out: Vec<String> = Vec::new();
    for raw in text.split_whitespace() {
        let token = raw
            .trim_start_matches(['"', '\'', '<', '(', '['])
            .trim_end_matches(['"', '\'', '>', ')', ']', ',', ';', '.', '!', '?']);
        let wanted = if is_magnet(token) {
            token.to_ascii_lowercase().contains("xt=urn:")
        } else if let Ok(u) = url::Url::parse(token) {
            if !matches!(u.scheme(), "http" | "https") || u.host_str().is_none() {
                false
            } else if is_torrent_url(token) {
                true
            } else {
                let name = filename_from_url(token);
                let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
                let by_type = matches!(category_for(&name, false, false), "compressed" | "programs" | "video" | "music")
                    || CLIP_EXTRA_EXTENSIONS.contains(&ext.as_str());
                let (label, media) = detect_source(token);
                let has_path = u.path().trim_matches('/').len() > 1 || u.query().is_some();
                by_type || ((media || label != "HTTP") && has_path)
            }
        } else {
            false
        };
        if wanted && !out.iter().any(|o| o == token) {
            out.push(token.to_string());
            if out.len() >= 50 {
                break;
            }
        }
    }
    out
}

#[derive(Serialize, Clone)]
struct ClipboardPayload {
    urls: Vec<String>,
}

/// Polls the clipboard while "Watch the clipboard" is on. What is already on the
/// clipboard when watching starts is ignored; links already in the list are skipped.
pub fn start_clipboard_watch(engine: Arc<Engine>) {
    std::thread::spawn(move || {
        let mut clip: Option<arboard::Clipboard> = None;
        let mut last: Option<String> = None;
        loop {
            std::thread::sleep(Duration::from_millis(700));
            if engine.quitting.load(Ordering::Relaxed) {
                break;
            }
            if !engine.settings.lock().unwrap().clipboard_watch {
                last = None;
                clip = None;
                continue;
            }
            if clip.is_none() {
                clip = arboard::Clipboard::new().ok();
            }
            let Some(c) = clip.as_mut() else { continue };
            let text = c.get_text().unwrap_or_default();
            let Some(prev) = last.replace(text.clone()) else {
                continue; // first look after switching on
            };
            if prev == text {
                continue;
            }
            let known: Vec<String> = engine.downloads.lock().unwrap().iter().map(|d| d.url.clone()).collect();
            let urls: Vec<String> = clipboard_links(&text).into_iter().filter(|u| !known.contains(u)).collect();
            if urls.is_empty() {
                continue;
            }
            let visible = engine
                .app
                .get_webview_window("main")
                .map(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false))
                .unwrap_or(false);
            if !visible {
                let body = if urls.len() == 1 { urls[0].clone() } else { format!("{} links", urls.len()) };
                engine.notify("Link copied — open 4RT to download it", &body);
            }
            let _ = engine.app.emit("4rt:clipboard", ClipboardPayload { urls });
        }
    });
}

// ───────────────────────────── checksums ─────────────────────────────

/// Cleans a pasted hash: `"SHA256: AB CD…"`, `"abcd…  file.iso"` → `"abcd…"`.
/// Returns `None` when it is not 32 / 40 / 64 hex digits (MD5 / SHA-1 / SHA-256).
pub fn normalize_hash(input: &str) -> Option<String> {
    let mut s = input.trim().to_ascii_lowercase();
    for prefix in ["sha-256", "sha256", "sha-1", "sha1", "md5"] {
        if let Some(rest) = s.strip_prefix(prefix) {
            s = rest.trim_start_matches([':', '=', ' ', '\t']).to_string();
            break;
        }
    }
    // "hash  filename" (sha256sum output) or a hash split by spaces / colons.
    let hex: String = s.split_whitespace().next().unwrap_or("").to_string();
    let joined: String = s.chars().filter(|c| !c.is_whitespace() && *c != ':').collect();
    for cand in [hex, joined] {
        if matches!(cand.len(), 32 | 40 | 64) && cand.chars().all(|c| c.is_ascii_hexdigit()) {
            return Some(cand);
        }
    }
    None
}

pub fn algo_for(hex: &str) -> &'static str {
    match hex.len() {
        32 => "md5",
        40 => "sha1",
        _ => "sha256",
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Hashes a file (blocking; run it off the async runtime).
pub fn hash_file(path: &Path, algo: &str) -> std::io::Result<String> {
    use sha2::Digest;
    let mut file = std::fs::File::open(path)?;
    let mut buf = vec![0u8; 1 << 20];
    macro_rules! run {
        ($hasher:expr) => {{
            let mut h = $hasher;
            loop {
                let n = file.read(&mut buf)?;
                if n == 0 {
                    break;
                }
                h.update(&buf[..n]);
            }
            hex(&h.finalize())
        }};
    }
    Ok(match algo {
        "md5" => run!(<md5::Md5 as md5::Digest>::new()),
        "sha1" => run!(<sha1::Sha1 as sha1::Digest>::new()),
        _ => run!(sha2::Sha256::new()),
    })
}

/// "Verify checksum" on a finished download. With `expected` the algorithm follows
/// its length; without it `algo` (default SHA-256) is computed and shown.
pub async fn verify(engine: &Arc<Engine>, id: &str, expected: Option<String>, algo: Option<String>) -> Result<ChecksumResult, String> {
    let (path, is_torrent) = {
        let list = engine.downloads.lock().unwrap();
        let item = list.iter().find(|d| d.id == id).ok_or("This download no longer exists.")?;
        if item.status != DownloadStatus::Completed {
            return Err("The download has not finished yet.".to_string());
        }
        (item.save_path.clone(), item.is_torrent)
    };
    if is_torrent || !Path::new(&path).is_file() {
        return Err(if is_torrent {
            "Torrents are already checked piece by piece while they download.".to_string()
        } else {
            "The file is no longer there.".to_string()
        });
    }
    let expected = match expected.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(normalize_hash(raw).ok_or("That is not an MD5, SHA-1 or SHA-256 hash (32, 40 or 64 hex characters).")?),
        None => None,
    };
    let algo = match &expected {
        Some(e) => algo_for(e).to_string(),
        None => match algo.as_deref() {
            Some("md5") => "md5".to_string(),
            Some("sha1") => "sha1".to_string(),
            _ => "sha256".to_string(),
        },
    };
    let actual = {
        let (p, a) = (path.clone(), algo.clone());
        tokio::task::spawn_blocking(move || hash_file(Path::new(&p), &a))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| format!("Could not read the file: {e}"))?
    };
    let matches = expected.as_ref().map(|e| *e == actual);
    {
        let mut list = engine.downloads.lock().unwrap();
        if let Some(item) = list.iter_mut().find(|d| d.id == id) {
            item.checksum = format!("{algo}:{actual}");
            item.checksum_expected = expected.clone().unwrap_or_default();
            item.checksum_ok = matches;
        }
    }
    engine.persist_downloads();
    engine.emit_snapshot();
    Ok(ChecksumResult { algo, actual, expected: expected.unwrap_or_default(), matches })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schedule_fires_on_the_chosen_minutes_and_days_only() {
        let mut s = Settings::default();
        assert_eq!(schedule_event(&s, 120, 0), None, "off by default");
        s.schedule_enabled = true;
        s.schedule_start = "02:00".into();
        s.schedule_stop = "7:05".into();
        assert_eq!(schedule_event(&s, 120, 0), Some(ScheduleEvent::Start));
        assert_eq!(schedule_event(&s, 425, 6), Some(ScheduleEvent::Stop));
        assert_eq!(schedule_event(&s, 121, 0), None);
        s.schedule_days = 0b001_1111; // Monday–Friday
        assert_eq!(schedule_event(&s, 120, 5), None, "Saturday is off");
        assert_eq!(schedule_event(&s, 120, 4), Some(ScheduleEvent::Start));
        s.schedule_stop = "nonsense".into();
        assert_eq!(schedule_event(&s, 425, 0), None);
        assert_eq!(parse_hhmm("24:00"), None);
        assert_eq!(parse_hhmm("23:59"), Some(1439));
    }

    #[test]
    fn clipboard_offers_downloads_but_not_ordinary_pages() {
        let text = "see https://example.com/files/setup.exe, and (https://cdn.example.com/a/b/movie.mkv)\n\
                    magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=x\n\
                    https://www.youtube.com/watch?v=abc https://soundcloud.com/artist/track\n\
                    https://example.com/blog/post.html https://www.youtube.com/ https://example.com/pic.jpg\n\
                    https://example.com/files/setup.exe";
        let links = clipboard_links(text);
        assert_eq!(
            links,
            vec![
                "https://example.com/files/setup.exe",
                "https://cdn.example.com/a/b/movie.mkv",
                "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=x",
                "https://www.youtube.com/watch?v=abc",
                "https://soundcloud.com/artist/track",
            ]
        );
        assert!(clipboard_links("just some words").is_empty());
        assert!(clipboard_links("ftp://x.test/a.zip javascript:alert(1)").is_empty());
    }

    #[test]
    fn pasted_hashes_are_cleaned_up() {
        let sha = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        assert_eq!(normalize_hash(&sha.to_uppercase()).as_deref(), Some(sha));
        assert_eq!(normalize_hash(&format!("SHA256: {sha}")).as_deref(), Some(sha));
        assert_eq!(normalize_hash(&format!("{sha}  ubuntu.iso")).as_deref(), Some(sha));
        assert_eq!(normalize_hash("d41d8cd9 8f00b204 e9800998 ecf8427e").as_deref(), Some("d41d8cd98f00b204e9800998ecf8427e"));
        assert_eq!(normalize_hash("not a hash"), None);
        assert_eq!(normalize_hash("abc123"), None);
        assert_eq!(algo_for("d41d8cd98f00b204e9800998ecf8427e"), "md5");
    }

    #[test]
    fn files_hash_to_the_known_values() {
        let dir = std::env::temp_dir().join(format!("4rt-hash-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("abc.txt");
        std::fs::write(&p, b"abc").unwrap();
        assert_eq!(hash_file(&p, "md5").unwrap(), "900150983cd24fb0d6963f7d28e17f72");
        assert_eq!(hash_file(&p, "sha1").unwrap(), "a9993e364706816aba3e25717850c26c9cd0d89d");
        assert_eq!(hash_file(&p, "sha256").unwrap(), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
