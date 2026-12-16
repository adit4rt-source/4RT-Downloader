use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DownloadStatus {
    Queued,
    Probing,
    Downloading,
    Pausing,
    Paused,
    Completed,
    Error,
}

impl DownloadStatus {
    pub fn is_active(&self) -> bool {
        matches!(self, Self::Probing | Self::Downloading | Self::Pausing)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BlockState {
    pub id: usize,
    pub start: u64,
    pub end: u64,
    pub cursor: u64,
    pub done: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaOptions {
    #[serde(default = "default_media_mode")]
    pub mode: String, // "auto" | "audio" | "mute"
    #[serde(default = "default_quality")]
    pub quality: String, // "best" | "2160" | "1440" | "1080" | "720" | "480" | "360"
    #[serde(default = "default_video_format")]
    pub video_format: String, // "mp4" | "mkv" | "webm" | "auto"
    #[serde(default = "default_audio_format")]
    pub audio_format: String, // "mp3" | "m4a" | "opus" | "wav" | "flac"
    #[serde(default = "default_audio_bitrate")]
    pub audio_bitrate: String, // "128" | "192" | "320"
    #[serde(default)]
    pub subtitles: bool,
    #[serde(default)]
    pub playlist: bool,
    #[serde(default)]
    pub clip_start: Option<String>,
    #[serde(default)]
    pub clip_end: Option<String>,
    #[serde(default)]
    pub cookies_browser: Option<String>,
}

impl Default for MediaOptions {
    fn default() -> Self {
        Self {
            mode: default_media_mode(),
            quality: default_quality(),
            video_format: default_video_format(),
            audio_format: default_audio_format(),
            audio_bitrate: default_audio_bitrate(),
            subtitles: false,
            playlist: false,
            clip_start: None,
            clip_end: None,
            cookies_browser: None,
        }
    }
}

fn default_media_mode() -> String {
    "auto".to_string()
}
fn default_quality() -> String {
    "best".to_string()
}
fn default_video_format() -> String {
    "mp4".to_string()
}
fn default_audio_format() -> String {
    "mp3".to_string()
}
fn default_audio_bitrate() -> String {
    "192".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DownloadItem {
    pub id: String,
    pub url: String,
    pub final_url: String,
    pub filename: String,
    pub save_dir: String,
    pub save_path: String,
    pub total_bytes: Option<u64>,
    pub downloaded_bytes: u64,
    pub speed_bps: u64,
    pub eta_seconds: Option<u64>,
    pub connections: usize,
    pub active_connections: usize,
    pub supports_ranges: bool,
    pub is_media: bool,
    #[serde(default)]
    pub source_label: String,
    #[serde(default)]
    pub media_options: MediaOptions,
    pub status: DownloadStatus,
    pub error: Option<String>,
    #[serde(default)]
    pub headers: HashMap<String, String>,
    #[serde(default)]
    pub blocks: Vec<BlockState>,
    pub created_at: u64,
    pub completed_at: Option<u64>,
    #[serde(default)]
    pub speed_history: Vec<u64>,

    /// "compressed" | "documents" | "music" | "programs" | "video" | "images" | "other"
    #[serde(default)]
    pub category: String,
    /// The target folder may be re-chosen (category sub-folder) once the real
    /// file name is known. False when the user picked a folder explicitly.
    #[serde(default)]
    pub auto_dir: bool,
    /// The user typed a file name; never replace it with the server's name.
    #[serde(default)]
    pub custom_name: bool,
    /// Monotonic add order; the queue starts downloads oldest-first.
    #[serde(default)]
    pub seq: u64,
    /// Automatic retries already used for the current failure streak.
    #[serde(default)]
    pub retries: u32,
    /// Unix seconds before which the queue will not restart this item (0 = now).
    #[serde(default)]
    pub retry_after: u64,
    /// Milliseconds spent actually downloading (for the average speed).
    #[serde(default)]
    pub active_ms: u64,

    // ── BitTorrent (magnet links and .torrent files) ──
    #[serde(default)]
    pub is_torrent: bool,
    /// 40-character lower-case hex info-hash; the identity of a torrent.
    #[serde(default)]
    pub info_hash: String,
    /// Peers we are connected to right now.
    #[serde(default)]
    pub peers: u32,
    /// …of which are seeders.
    #[serde(default)]
    pub seeds: u32,
    #[serde(default)]
    pub upload_bps: u64,
    #[serde(default)]
    pub uploaded_bytes: u64,
    /// Number of files in the torrent (0 = metadata not known yet).
    #[serde(default)]
    pub file_count: u32,
    /// Indices of the files the user picked; empty = every file.
    #[serde(default)]
    pub torrent_files: Vec<usize>,
    /// Short live status ("Fetching metadata…", "Checking files 40%", "Looking for peers…").
    #[serde(default)]
    pub note: String,

    // ── checksum (filled by "Verify checksum") ──
    /// `"sha256:…"`, `"sha1:…"` or `"md5:…"` of the finished file; empty = not computed.
    #[serde(default)]
    pub checksum: String,
    /// The hash the user pasted, normalised to lower-case hex; empty = none.
    #[serde(default)]
    pub checksum_expected: String,
    /// `Some(true)` the file matches `checksum_expected`, `Some(false)` it does not.
    #[serde(default)]
    pub checksum_ok: Option<bool>,

    /// Unix seconds of the last start attempt ("Last try" column).
    #[serde(default)]
    pub last_try: u64,
    /// Free text from the "New download" window.
    #[serde(default)]
    pub description: String,
}

/// Version of the folder layout. 0 = settings written before 4RT had its own
/// `Downloads\4RT` folder with category sub-folders.
pub const SETTINGS_LAYOUT: u32 = 1;

/// Name of 4RT's own folder inside the system Downloads folder.
pub const APP_FOLDER: &str = "4RT";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub download_dir: String,
    pub max_connections: usize,
    pub max_concurrent_downloads: usize,
    pub speed_limit_kbps: u64,
    pub theme: String,
    pub clipboard_watch: bool,
    pub bridge_port: u16,
    pub ytdlp_quality: String,
    /// Put new downloads into Video/Music/Documents/... sub-folders.
    pub auto_categorize: bool,
    /// Closing the window keeps 4RT running in the tray (browser integration
    /// needs the app to stay alive).
    pub close_to_tray: bool,
    pub notify_on_complete: bool,
    pub launch_at_startup: bool,
    /// How many times a failed download is retried automatically.
    pub auto_retries: u32,
    /// Optional proxy (`http://host:port`, `socks5://host:port`). Empty = system.
    pub proxy: String,

    /// Start the queue at `schedule_start` and pause it at `schedule_stop` (local time, `HH:MM`).
    pub schedule_enabled: bool,
    pub schedule_start: String,
    pub schedule_stop: String,
    /// Days the schedule runs: bit 0 = Monday … bit 6 = Sunday.
    pub schedule_days: u8,

    /// Download windows: "New download" before a browser download starts,
    /// a progress window per download, and "Download complete".
    pub show_start_dialog: bool,
    pub show_progress_window: bool,
    pub show_complete_dialog: bool,

    /// See [`SETTINGS_LAYOUT`]. Missing in old files, so it reads as 0 there.
    #[serde(default)]
    pub layout: u32,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            download_dir: String::new(),
            max_connections: 8,
            max_concurrent_downloads: 3,
            speed_limit_kbps: 0,
            theme: "dark".to_string(),
            clipboard_watch: false,
            bridge_port: 17890,
            ytdlp_quality: "1080".to_string(),
            auto_categorize: true,
            close_to_tray: true,
            notify_on_complete: true,
            launch_at_startup: false,
            auto_retries: 3,
            proxy: String::new(),
            schedule_enabled: false,
            schedule_start: "02:00".to_string(),
            schedule_stop: "07:00".to_string(),
            schedule_days: 0x7f,
            show_start_dialog: true,
            show_progress_window: true,
            show_complete_dialog: true,
            layout: SETTINGS_LAYOUT,
        }
    }
}

impl Settings {
    /// Brings settings from older versions to the current folder layout: when the
    /// download folder is still the plain system Downloads folder, files now go to
    /// `Downloads\4RT`, sorted into Video, Music, Documents… sub-folders (like IDM).
    /// A folder the user chose is kept as it is. Returns true when something changed.
    pub fn migrate_layout(&mut self, system_downloads: &std::path::Path) -> bool {
        if self.layout >= SETTINGS_LAYOUT {
            return false;
        }
        let dir = self.download_dir.trim();
        let is_plain_downloads = dir.is_empty()
            || crate::util::same_path(dir, &system_downloads.to_string_lossy());
        if is_plain_downloads {
            self.download_dir = system_downloads.join(APP_FOLDER).to_string_lossy().into_owned();
            self.auto_categorize = true;
        }
        self.layout = SETTINGS_LAYOUT;
        true
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AddDownloadRequest {
    pub url: String,
    pub filename: Option<String>,
    pub save_dir: Option<String>,
    pub connections: Option<usize>,
    pub headers: Option<HashMap<String, String>>,
    pub force_media: Option<bool>,
    pub media_options: Option<MediaOptions>,
    /// Add to the list without starting ("Download later").
    #[serde(default)]
    pub start_paused: Option<bool>,
    /// A `.torrent` file picked or dropped by the user, base64-encoded. `url` may be empty then.
    #[serde(default)]
    pub torrent_b64: Option<String>,
    /// File indices to download from a torrent (empty / missing = all files).
    #[serde(default)]
    pub torrent_files: Option<Vec<usize>>,
    /// The link is a `.torrent` file even though its address does not say so.
    #[serde(default)]
    pub force_torrent: Option<bool>,
    /// Added by the user one at a time (not a batch): gets the progress window.
    #[serde(default)]
    pub interactive: Option<bool>,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProbeUrlResult {
    pub final_url: String,
    pub filename: String,
    pub total_bytes: Option<u64>,
    pub supports_ranges: bool,
    pub content_type: Option<String>,
    pub is_media: bool,
    pub source_label: String,
    pub category: String,
    /// The server sent a `.torrent` file (add it through the Torrent tab).
    pub is_torrent: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct TorrentFileInfo {
    /// Index inside the torrent (what `torrent_files` refers to).
    pub index: usize,
    /// Path inside the torrent, `/`-separated.
    pub path: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProbeTorrentResult {
    pub info_hash: String,
    pub name: String,
    pub total_bytes: u64,
    pub files: Vec<TorrentFileInfo>,
    pub private: bool,
    /// "magnet" | "file" | "url"
    pub source: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct TorrentFileState {
    pub index: usize,
    pub path: String,
    pub size: u64,
    pub done: u64,
    pub selected: bool,
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct TorrentDetails {
    pub files: Vec<TorrentFileState>,
    pub peers_live: u32,
    pub peers_seeds: u32,
    pub peers_connecting: u32,
    pub peers_queued: u32,
    pub peers_seen: u32,
    pub private: bool,
    /// The torrent is loaded in the engine right now (false while paused after a restart).
    pub live: bool,
}

/// What `pick_torrent_file` returns.
#[derive(Debug, Clone, Serialize)]
pub struct PickedTorrent {
    pub name: String,
    pub b64: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct MediaFormatPreset {
    pub kind: String,    // "video" | "audio"
    pub label: String,   // "MP4 1080p", "MP3 320 kbps"
    pub quality: String, // "1080", "320"
    pub est_bytes: Option<u64>,
    pub available: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProbeMediaResult {
    pub title: String,
    pub uploader: Option<String>,
    pub duration: Option<u64>,
    pub thumbnail: Option<String>,
    pub extractor: Option<String>,
    pub heights: Vec<u32>,
    pub presets: Vec<MediaFormatPreset>,
    pub is_playlist: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct ToolsStatus {
    pub ytdlp: Option<String>,
    pub ffmpeg: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AppSnapshot {
    pub downloads: Vec<DownloadItem>,
    pub settings: Settings,
    pub bridge_port: Option<u16>,
    pub total_speed_bps: u64,
    pub net_down_bps: u64,
    pub net_up_bps: u64,
    pub version: String,
    /// What happens once every download has finished: "none" | "quit" | "sleep" | "shutdown".
    pub after_action: String,
    /// Seconds left before `after_action` runs (0 = no countdown).
    pub after_countdown: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChecksumResult {
    /// "md5" | "sha1" | "sha256"
    pub algo: String,
    pub actual: String,
    /// Normalised hash the file was compared with; empty when none was given.
    pub expected: String,
    pub matches: Option<bool>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_settings_files_still_load_and_get_new_defaults() {
        let old = r#"{
            "download_dir": "C:\\Users\\X\\Downloads",
            "max_connections": 12,
            "max_concurrent_downloads": 2,
            "speed_limit_kbps": 500,
            "theme": "light",
            "clipboard_watch": false,
            "bridge_port": 17890,
            "ytdlp_quality": "720"
        }"#;
        let s: Settings = serde_json::from_str(old).expect("old settings must parse");
        assert_eq!(s.max_connections, 12);
        assert_eq!(s.theme, "light");
        assert!(s.close_to_tray);
        assert_eq!(s.auto_retries, 3);
        assert_eq!(s.layout, 0, "old files must be recognised as the old folder layout");
        assert!(!s.schedule_enabled);
        assert_eq!(s.schedule_days, 0x7f);
    }

    #[test]
    fn old_settings_move_into_the_own_folder_only_when_the_folder_was_never_chosen() {
        let downloads = std::path::Path::new("C:\\Users\\X\\Downloads");
        let mut plain: Settings =
            serde_json::from_str(r#"{"download_dir":"C:\\Users\\X\\Downloads","auto_categorize":false}"#).unwrap();
        assert!(plain.migrate_layout(downloads));
        assert_eq!(plain.download_dir, downloads.join("4RT").to_string_lossy());
        assert!(plain.auto_categorize);
        assert_eq!(plain.layout, SETTINGS_LAYOUT);
        assert!(!plain.migrate_layout(downloads), "runs once");

        let mut chosen: Settings =
            serde_json::from_str(r#"{"download_dir":"D:\\Films","auto_categorize":false}"#).unwrap();
        chosen.migrate_layout(downloads);
        assert_eq!(chosen.download_dir, "D:\\Films");
        assert!(!chosen.auto_categorize);

        let mut fresh = Settings::default();
        assert!(!fresh.migrate_layout(downloads), "new installs already use the new layout");
        assert!(fresh.auto_categorize);
    }

    #[test]
    fn partial_settings_do_not_reset_everything() {
        let s: Settings = serde_json::from_str(r#"{"theme":"light"}"#).unwrap();
        assert_eq!(s.theme, "light");
        assert_eq!(s.max_connections, 8);
    }

    #[test]
    fn old_download_items_still_load() {
        let old = r#"[{
            "id": "abc", "url": "https://x.test/a.zip", "final_url": "https://x.test/a.zip",
            "filename": "a.zip", "save_dir": "C:\\d", "save_path": "C:\\d\\a.zip",
            "total_bytes": 100, "downloaded_bytes": 10, "speed_bps": 0, "eta_seconds": null,
            "connections": 8, "active_connections": 0, "supports_ranges": true, "is_media": false,
            "status": "paused", "error": null, "created_at": 1700000000, "completed_at": null
        }]"#;
        let items: Vec<DownloadItem> = serde_json::from_str(old).expect("old items must parse");
        assert_eq!(items[0].status, DownloadStatus::Paused);
        assert_eq!(items[0].seq, 0);
        assert!(items[0].category.is_empty());
        assert!(!items[0].auto_dir);
    }
}
