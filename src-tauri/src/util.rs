//! Pure helper functions used by the engine (file names, categories, header
//! parsing, source detection). Everything here is side-effect free so it can be
//! unit tested without a running Tauri app.

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use url::Url;
use uuid::Uuid;

pub fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

// ───────────────────────────── file names ─────────────────────────────

const WINDOWS_RESERVED: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

const MAX_NAME_CHARS: usize = 180;

/// Makes an arbitrary string safe to use as a single Windows file name:
/// strips path separators / illegal characters, avoids reserved device names
/// and keeps the length reasonable (extension preserved).
pub fn sanitize_filename(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => '_',
            c if c.is_control() => '_',
            c => c,
        })
        .collect();
    let mut name = cleaned
        .trim_matches(|c| c == '.' || c == ' ')
        .to_string();
    if name.is_empty() {
        return "download.bin".to_string();
    }

    let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    if WINDOWS_RESERVED.contains(&stem.as_str()) {
        name = format!("_{name}");
    }
    truncate_keep_ext(&name, MAX_NAME_CHARS)
}

fn truncate_keep_ext(name: &str, max_chars: usize) -> String {
    if name.chars().count() <= max_chars {
        return name.to_string();
    }
    match name.rsplit_once('.') {
        Some((stem, ext)) if !ext.is_empty() && ext.chars().count() <= 12 => {
            let keep = max_chars.saturating_sub(ext.chars().count() + 1).max(1);
            let short: String = stem.chars().take(keep).collect();
            format!("{short}.{ext}")
        }
        _ => name.chars().take(max_chars).collect(),
    }
}

/// True when the name looks like it already carries a file extension.
pub fn has_extension(name: &str) -> bool {
    match name.rsplit_once('.') {
        Some((stem, ext)) => {
            !stem.is_empty()
                && !ext.is_empty()
                && ext.len() <= 10
                && ext.chars().all(|c| c.is_ascii_alphanumeric())
        }
        None => false,
    }
}

/// Picks a file name inside `dir` that is not `taken`. `taken` lets the caller
/// treat reserved names (other queued downloads, partial files) as occupied.
pub fn unique_path_with<F>(dir: &Path, filename: &str, taken: F) -> (String, PathBuf)
where
    F: Fn(&Path) -> bool,
{
    let safe = sanitize_filename(filename);
    let candidate = dir.join(&safe);
    if !taken(&candidate) {
        return (safe, candidate);
    }

    let path = Path::new(&safe);
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("download");
    let ext = path.extension().and_then(|e| e.to_str());

    for idx in 1..10_000 {
        let next_name = match ext {
            Some(e) if !e.is_empty() => format!("{stem} ({idx}).{e}"),
            _ => format!("{stem} ({idx})"),
        };
        let next_path = dir.join(&next_name);
        if !taken(&next_path) {
            return (next_name, next_path);
        }
    }

    let fallback = format!("{}_{}", Uuid::new_v4().simple(), safe);
    (fallback.clone(), dir.join(fallback))
}

/// Case-insensitive path comparison on Windows, exact elsewhere.
pub fn same_path(a: &str, b: &str) -> bool {
    if cfg!(windows) {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

pub fn percent_decode_bytes(input: &str) -> Vec<u8> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    out
}

pub fn percent_decode(input: &str) -> String {
    String::from_utf8_lossy(&percent_decode_bytes(input)).into_owned()
}

/// Splits a `Content-Disposition` header into `(lowercase key, value)` pairs.
/// Quote-aware, so `filename="a;b.zip"` survives.
fn split_header_params(header: &str) -> Vec<(String, String)> {
    let mut parts: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut escaped = false;
    for c in header.chars() {
        if escaped {
            cur.push(c);
            escaped = false;
            continue;
        }
        match c {
            '\\' if in_quotes => {
                escaped = true;
            }
            '"' => {
                in_quotes = !in_quotes;
                cur.push(c);
            }
            ';' if !in_quotes => {
                parts.push(std::mem::take(&mut cur));
            }
            _ => cur.push(c),
        }
    }
    parts.push(cur);

    parts
        .into_iter()
        .filter_map(|p| {
            let (k, v) = p.split_once('=')?;
            let mut v = v.trim().to_string();
            if v.len() >= 2 && v.starts_with('"') && v.ends_with('"') {
                v = v[1..v.len() - 1].to_string();
            }
            Some((k.trim().to_ascii_lowercase(), v))
        })
        .collect()
}

pub fn extract_filename_from_cd(cd: &str) -> Option<String> {
    let params = split_header_params(cd);

    // RFC 5987: filename*=UTF-8''%E4%B8%AD.zip
    for (k, v) in &params {
        if k == "filename*" {
            let mut it = v.splitn(3, '\'');
            let charset = it.next().unwrap_or("").to_ascii_lowercase();
            let _lang = it.next();
            let encoded = it.next().unwrap_or(v.as_str());
            let raw = percent_decode_bytes(encoded);
            let decoded = if charset == "iso-8859-1" || charset == "latin1" {
                raw.iter().map(|&b| b as char).collect::<String>()
            } else {
                String::from_utf8_lossy(&raw).into_owned()
            };
            if !decoded.trim().is_empty() {
                return Some(sanitize_filename(&decoded));
            }
        }
    }

    for (k, v) in &params {
        if k == "filename" {
            let mut val = v.trim().to_string();
            if val.contains('%') {
                if let Ok(decoded) = String::from_utf8(percent_decode_bytes(&val)) {
                    val = decoded;
                }
            }
            if !val.trim().is_empty() {
                return Some(sanitize_filename(&val));
            }
        }
    }
    None
}

pub fn filename_from_url(url_str: &str) -> String {
    if let Ok(parsed) = Url::parse(url_str) {
        if let Some(segments) = parsed.path_segments() {
            if let Some(last) = segments.rev().find(|s| !s.is_empty()) {
                return sanitize_filename(&percent_decode(last));
            }
        }
    }
    "download.bin".to_string()
}

/// Extension for common MIME types, used when a server hides the real name.
pub fn ext_for_mime(mime: &str) -> Option<&'static str> {
    let m = mime.split(';').next().unwrap_or(mime).trim().to_ascii_lowercase();
    Some(match m.as_str() {
        "application/zip" | "application/x-zip-compressed" => "zip",
        "application/x-rar-compressed" | "application/vnd.rar" => "rar",
        "application/x-7z-compressed" => "7z",
        "application/gzip" | "application/x-gzip" => "gz",
        "application/x-tar" => "tar",
        "application/pdf" => "pdf",
        "application/msword" => "doc",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => "docx",
        "application/vnd.ms-excel" => "xls",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" => "xlsx",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation" => "pptx",
        "application/x-msdownload" | "application/vnd.microsoft.portable-executable" => "exe",
        "application/vnd.android.package-archive" => "apk",
        "application/x-iso9660-image" => "iso",
        "video/mp4" => "mp4",
        "video/webm" => "webm",
        "video/x-matroska" => "mkv",
        "video/quicktime" => "mov",
        "audio/mpeg" => "mp3",
        "audio/mp4" | "audio/x-m4a" => "m4a",
        "audio/ogg" => "ogg",
        "audio/flac" | "audio/x-flac" => "flac",
        "audio/wav" | "audio/x-wav" => "wav",
        "image/jpeg" => "jpg",
        "image/png" => "png",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/svg+xml" => "svg",
        "text/plain" => "txt",
        _ => return None,
    })
}

// ───────────────────────────── categories ─────────────────────────────

/// Library categories (IDM style). `other` files stay in the root folder.
pub fn category_for(filename: &str, is_media: bool, audio_only: bool) -> &'static str {
    if is_media && !has_extension(filename) {
        return if audio_only { "music" } else { "video" };
    }
    let ext = filename
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "zip" | "rar" | "7z" | "tar" | "gz" | "tgz" | "bz2" | "xz" | "zst" | "cab" | "lz" | "lzma"
        | "z" | "arj" => "compressed",
        "pdf" | "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx" | "txt" | "rtf" | "odt" | "ods"
        | "odp" | "csv" | "epub" | "mobi" | "azw3" | "md" | "json" | "xml" | "djvu" => "documents",
        "mp3" | "flac" | "wav" | "aac" | "m4a" | "ogg" | "opus" | "wma" | "mid" | "midi" | "aiff"
        | "ape" => "music",
        "mp4" | "mkv" | "avi" | "mov" | "wmv" | "flv" | "webm" | "m4v" | "mpg" | "mpeg" | "3gp"
        | "ts" | "m3u8" | "vob" | "ogv" => "video",
        "exe" | "msi" | "msix" | "appx" | "dmg" | "pkg" | "deb" | "rpm" | "apk" | "ipa" | "jar"
        | "bat" | "cmd" | "sh" | "iso" | "img" | "ps1" | "appimage" => "programs",
        "jpg" | "jpeg" | "png" | "gif" | "bmp" | "webp" | "svg" | "ico" | "tif" | "tiff" | "heic"
        | "avif" | "psd" | "raw" => "images",
        _ => {
            if is_media {
                if audio_only {
                    "music"
                } else {
                    "video"
                }
            } else {
                "other"
            }
        }
    }
}

/// Sub-folder used when "sort downloads into category folders" is on.
pub fn category_folder(category: &str) -> Option<&'static str> {
    match category {
        "compressed" => Some("Compressed"),
        "documents" => Some("Documents"),
        "music" => Some("Music"),
        "programs" => Some("Programs"),
        "video" => Some("Video"),
        "images" => Some("Images"),
        _ => None,
    }
}

// ───────────────────────────── HTTP helpers ─────────────────────────────

/// Parses `bytes 100-199/1000` → `(100, 199, Some(1000))`. A `*` total gives `None`.
pub fn parse_content_range(value: &str) -> Option<(u64, u64, Option<u64>)> {
    let rest = value.trim().strip_prefix("bytes")?.trim();
    let (range, total) = rest.split_once('/')?;
    let (a, b) = range.trim().split_once('-')?;
    Some((
        a.trim().parse().ok()?,
        b.trim().parse().ok()?,
        total.trim().parse().ok(),
    ))
}

/// Errors that are worth retrying automatically (network hiccups, 5xx, ...).
pub fn is_retryable_error(msg: &str) -> bool {
    let m = msg.to_ascii_lowercase();
    if m.contains("http 401")
        || m.contains("http 403")
        || m.contains("http 404")
        || m.contains("http 410")
        || m.contains("disk")
        || m.contains("changed on the server")
        || m.contains("invalid url")
        || m.contains("size mismatch")
    {
        return false;
    }
    m.contains("network error")
        || m.contains("request failed")
        || m.contains("stream")
        || m.contains("connection")
        || m.contains("timed out")
        || m.contains("timeout")
        || m.contains("incomplete")
        || m.contains("http 5")
        || m.contains("http 429")
        || m.contains("http 408")
}

/// Request headers that carry the user's login. They are only needed to start or resume a
/// download, so a finished download does not keep them in the saved list.
pub fn strip_credentials(headers: &mut std::collections::HashMap<String, String>) {
    headers.retain(|name, _| {
        !matches!(
            name.to_ascii_lowercase().as_str(),
            "cookie" | "authorization" | "proxy-authorization"
        )
    });
}

/// Sites that yt-dlp can download from. The UI (`ui/js/util.js`) and the browser extension
/// (`extension/sites.js`) keep the same tables; a test below fails when they drift apart.
/// `(label, hosts)` — a host matches itself and every sub-domain.
pub const MEDIA_SOURCES: &[(&str, &[&str])] = &[
    ("YouTube", &["youtube.com", "youtu.be", "youtube-nocookie.com"]),
    ("TikTok", &["tiktok.com"]),
    ("Instagram", &["instagram.com"]),
    ("X", &["x.com", "twitter.com"]),
    ("Facebook", &["facebook.com", "fb.watch"]),
    ("Reddit", &["reddit.com", "v.redd.it", "redd.it"]),
    ("Twitch", &["twitch.tv"]),
    ("Bilibili", &["bilibili.com", "b23.tv", "bilibili.tv"]),
    ("SoundCloud", &["soundcloud.com", "snd.sc"]),
    ("Vimeo", &["vimeo.com"]),
    ("Pinterest", &["pinterest.com", "pin.it"]),
    ("Threads", &["threads.net", "threads.com"]),
    ("Dailymotion", &["dailymotion.com", "dai.ly"]),
    ("Bluesky", &["bsky.app"]),
    ("Tumblr", &["tumblr.com"]),
    ("Snapchat", &["snapchat.com"]),
    ("Streamable", &["streamable.com"]),
    ("Loom", &["loom.com"]),
    ("Rutube", &["rutube.ru"]),
    ("VK", &["vk.com", "vk.ru", "vkvideo.ru"]),
    ("OK.ru", &["ok.ru"]),
    ("Newgrounds", &["newgrounds.com"]),
    ("Xiaohongshu", &["xiaohongshu.com", "xhslink.com"]),
    ("Odysee", &["odysee.com"]),
    ("Rumble", &["rumble.com"]),
    ("Bandcamp", &["bandcamp.com"]),
    ("Mixcloud", &["mixcloud.com"]),
    ("Niconico", &["nicovideo.jp", "nico.ms"]),
    ("Kick", &["kick.com"]),
    ("TED", &["ted.com"]),
];

/// Services that only carry audio: the output defaults to audio (a video container would be wrong).
pub const AUDIO_FIRST: &[&str] = &["SoundCloud", "Bandcamp", "Mixcloud"];

/// Short clips: keep the original quality instead of applying the default resolution cap.
pub const ORIGINAL_QUALITY: &[&str] = &[
    "YouTube Shorts",
    "TikTok",
    "Instagram",
    "X",
    "Reddit",
    "Pinterest",
    "Threads",
    "Bluesky",
    "Tumblr",
    "Snapchat",
    "Streamable",
    "Loom",
    "Newgrounds",
    "Xiaohongshu",
];

/// Well-known file hosts: only used for the label shown in the list.
pub const FILE_SOURCES: &[(&str, &[&str])] = &[
    ("GitHub", &["github.com", "githubusercontent.com"]),
    ("HuggingFace", &["huggingface.co"]),
    ("Dropbox", &["dropbox.com", "dl.dropboxusercontent.com"]),
    ("Google Drive", &["drive.google.com", "drive.usercontent.google.com"]),
    ("SourceForge", &["sourceforge.net"]),
    ("Archive.org", &["archive.org"]),
];

/// `magnet:?xt=urn:btih:…` links.
pub fn is_magnet(url: &str) -> bool {
    url.trim_start()
        .get(..7)
        .map(|p| p.eq_ignore_ascii_case("magnet:"))
        .unwrap_or(false)
}

/// An http(s) link whose path ends in `.torrent`.
pub fn is_torrent_url(url: &str) -> bool {
    let Ok(parsed) = Url::parse(url.trim()) else {
        return false;
    };
    matches!(parsed.scheme(), "http" | "https") && parsed.path().to_ascii_lowercase().ends_with(".torrent")
}

pub fn is_torrent_source(url: &str) -> bool {
    is_magnet(url) || is_torrent_url(url)
}

fn host_matches(host: &str, domain: &str) -> bool {
    host == domain || host.strip_suffix(domain).map(|rest| rest.ends_with('.')).unwrap_or(false)
}

/// Label shown in the list and whether yt-dlp should handle the link.
pub fn detect_source(url_str: &str) -> (&'static str, bool) {
    if is_magnet(url_str) || is_torrent_url(url_str) {
        return ("Torrent", false);
    }
    let Ok(parsed) = Url::parse(url_str.trim()) else {
        return ("HTTP", false);
    };
    let lower_url = url_str.to_ascii_lowercase();
    if lower_url.contains(".m3u8") || lower_url.contains(".mpd") {
        return ("HLS", true);
    }
    let Some(host) = parsed.host_str() else {
        return ("HTTP", false);
    };
    let h = host.to_ascii_lowercase();

    for (label, hosts) in MEDIA_SOURCES {
        if hosts.iter().any(|d| host_matches(&h, d)) {
            if *label == "YouTube" && parsed.path().to_ascii_lowercase().starts_with("/shorts/") {
                return ("YouTube Shorts", true);
            }
            return (label, true);
        }
    }
    for (label, hosts) in FILE_SOURCES {
        if hosts.iter().any(|d| host_matches(&h, d)) {
            return (label, false);
        }
    }
    ("HTTP", false)
}

/// Rewrites share links of popular file hosts into direct-download links, so a
/// pasted "view" page still downloads the file itself. Anything else is returned as is.
pub fn normalize_url(url_str: &str) -> String {
    let trimmed = url_str.trim();
    let Ok(mut parsed) = Url::parse(trimmed) else {
        return trimmed.to_string();
    };
    let Some(host) = parsed.host_str().map(|h| h.to_ascii_lowercase()) else {
        return trimmed.to_string();
    };

    // Dropbox: ?dl=0 shows a preview page, ?dl=1 serves the file.
    if host_matches(&host, "dropbox.com") {
        let mut pairs: Vec<(String, String)> = parsed
            .query_pairs()
            .map(|(k, v)| (k.into_owned(), v.into_owned()))
            .collect();
        match pairs.iter_mut().find(|(k, _)| k == "dl") {
            Some((_, v)) => *v = "1".to_string(),
            None => pairs.push(("dl".to_string(), "1".to_string())),
        }
        parsed.query_pairs_mut().clear().extend_pairs(pairs);
        return parsed.to_string();
    }

    // GitHub: /blob/ pages show HTML, /raw/ serves the file (and redirects to raw.githubusercontent.com).
    if host == "github.com" || host == "www.github.com" {
        let segments: Vec<&str> = parsed.path().trim_start_matches('/').split('/').collect();
        if segments.len() >= 5 && segments[2] == "blob" {
            let mut next = segments.clone();
            next[2] = "raw";
            parsed.set_path(&format!("/{}", next.join("/")));
            return parsed.to_string();
        }
        return trimmed.to_string();
    }

    // Google Drive: file/d/<id>/view  →  direct download endpoint (works for big files too).
    if host == "drive.google.com" {
        let segments: Vec<&str> = parsed.path().trim_start_matches('/').split('/').collect();
        let id = if segments.len() >= 3 && segments[0] == "file" && segments[1] == "d" {
            Some(segments[2].to_string())
        } else if parsed.path() == "/open" || parsed.path() == "/uc" {
            parsed
                .query_pairs()
                .find(|(k, _)| k == "id")
                .map(|(_, v)| v.into_owned())
        } else {
            None
        };
        if let Some(id) = id.filter(|i| !i.is_empty()) {
            return format!("https://drive.usercontent.google.com/download?id={id}&export=download&confirm=t");
        }
    }

    trimmed.to_string()
}

// ───────────────────────────── formatting ─────────────────────────────

pub fn format_bytes(bytes: u64) -> String {
    if bytes < 1024 {
        return format!("{bytes} B");
    }
    let units = ["KB", "MB", "GB", "TB"];
    let mut val = bytes as f64 / 1024.0;
    let mut u = 0;
    while val >= 1024.0 && u < units.len() - 1 {
        val /= 1024.0;
        u += 1;
    }
    if val >= 100.0 {
        format!("{val:.0} {}", units[u])
    } else {
        format!("{val:.1} {}", units[u])
    }
}

pub fn format_speed(bps: u64) -> String {
    format!("{}/s", format_bytes(bps))
}

// ─────────────────────────────── tests ───────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_replaces_illegal_characters_and_traversal() {
        assert_eq!(sanitize_filename("a/b\\c:d*e?.zip"), "a_b_c_d_e_.zip");
        assert_eq!(sanitize_filename("..\\..\\evil.exe"), "_.._evil.exe");
        assert_eq!(sanitize_filename("   "), "download.bin");
        assert_eq!(sanitize_filename("...."), "download.bin");
    }

    #[test]
    fn sanitize_avoids_reserved_device_names() {
        assert_eq!(sanitize_filename("CON"), "_CON");
        assert_eq!(sanitize_filename("nul.txt"), "_nul.txt");
        assert_eq!(sanitize_filename("COM1.log"), "_COM1.log");
        assert_eq!(sanitize_filename("console.txt"), "console.txt");
    }

    #[test]
    fn sanitize_truncates_long_names_but_keeps_extension() {
        let long = format!("{}.mkv", "x".repeat(400));
        let out = sanitize_filename(&long);
        assert!(out.chars().count() <= MAX_NAME_CHARS);
        assert!(out.ends_with(".mkv"));
    }

    #[test]
    fn has_extension_detects_real_extensions() {
        assert!(has_extension("movie.mp4"));
        assert!(has_extension("a.tar.gz"));
        assert!(!has_extension("download"));
        assert!(!has_extension(".hidden"));
        assert!(!has_extension("name."));
        assert!(!has_extension("YouTube media"));
    }

    #[test]
    fn unique_path_adds_counter_and_respects_taken() {
        let dir = Path::new("C:/dl");
        let taken = |p: &Path| {
            let n = p.file_name().unwrap().to_string_lossy().to_string();
            n == "file.zip" || n == "file (1).zip"
        };
        let (name, path) = unique_path_with(dir, "file.zip", taken);
        assert_eq!(name, "file (2).zip");
        assert_eq!(path, dir.join("file (2).zip"));

        let (name, _) = unique_path_with(dir, "other.zip", taken);
        assert_eq!(name, "other.zip");
    }

    #[test]
    fn content_disposition_plain_and_quoted() {
        assert_eq!(
            extract_filename_from_cd("attachment; filename=\"report 2024.pdf\""),
            Some("report 2024.pdf".to_string())
        );
        assert_eq!(
            extract_filename_from_cd("attachment; filename=setup.exe"),
            Some("setup.exe".to_string())
        );
        // a semicolon inside quotes must not split the value (`;` is legal on Windows)
        assert_eq!(
            extract_filename_from_cd("attachment; filename=\"a;b.zip\""),
            Some("a;b.zip".to_string())
        );
    }

    #[test]
    fn content_disposition_rfc5987_wins_over_plain() {
        let cd = "attachment; filename=\"fallback.txt\"; filename*=UTF-8''%E4%B8%AD%E6%96%87.zip";
        assert_eq!(extract_filename_from_cd(cd), Some("中文.zip".to_string()));
    }

    #[test]
    fn content_disposition_latin1_and_percent_in_plain() {
        let cd = "attachment; filename*=ISO-8859-1''caf%E9.txt";
        assert_eq!(extract_filename_from_cd(cd), Some("café.txt".to_string()));
        let cd = "attachment; filename=\"%E4%B8%AD.zip\"";
        assert_eq!(extract_filename_from_cd(cd), Some("中.zip".to_string()));
        assert_eq!(extract_filename_from_cd("inline"), None);
    }

    #[test]
    fn content_disposition_cannot_escape_the_folder() {
        let cd = "attachment; filename=\"../../Startup/evil.exe\"";
        let name = extract_filename_from_cd(cd).unwrap();
        assert!(!name.contains('/') && !name.contains('\\'));
    }

    #[test]
    fn filename_from_url_decodes_and_strips_query() {
        assert_eq!(
            filename_from_url("https://x.test/a/b/My%20File.zip?token=1#frag"),
            "My File.zip"
        );
        assert_eq!(filename_from_url("https://x.test/"), "download.bin");
        assert_eq!(filename_from_url("not a url"), "download.bin");
    }

    #[test]
    fn percent_decode_handles_edges() {
        assert_eq!(percent_decode("a%20b"), "a b");
        assert_eq!(percent_decode("100%"), "100%");
        assert_eq!(percent_decode("%zz"), "%zz");
        assert_eq!(percent_decode("%41"), "A");
    }

    #[test]
    fn categories_cover_common_extensions() {
        assert_eq!(category_for("a.ZIP", false, false), "compressed");
        assert_eq!(category_for("a.pdf", false, false), "documents");
        assert_eq!(category_for("a.flac", false, false), "music");
        assert_eq!(category_for("a.mkv", false, false), "video");
        assert_eq!(category_for("setup.msi", false, false), "programs");
        assert_eq!(category_for("a.png", false, false), "images");
        assert_eq!(category_for("a.unknown", false, false), "other");
        assert_eq!(category_for("noext", false, false), "other");
    }

    #[test]
    fn categories_for_media_downloads() {
        assert_eq!(category_for("YouTube media", true, false), "video");
        assert_eq!(category_for("YouTube media", true, true), "music");
        assert_eq!(category_for("clip.weird", true, false), "video");
        assert_eq!(category_for("song.mp3", true, true), "music");
        assert_eq!(category_folder("video"), Some("Video"));
        assert_eq!(category_folder("other"), None);
    }

    #[test]
    fn content_range_parsing() {
        assert_eq!(parse_content_range("bytes 0-0/12345"), Some((0, 0, Some(12345))));
        assert_eq!(parse_content_range("bytes 100-199/*"), Some((100, 199, None)));
        assert_eq!(parse_content_range("bytes */1000"), None);
        assert_eq!(parse_content_range("garbage"), None);
    }

    #[test]
    fn retryable_error_classification() {
        assert!(is_retryable_error("Chunk request failed: connection reset"));
        assert!(is_retryable_error("HTTP 503 on block 3"));
        assert!(is_retryable_error("Stream read failed: timed out"));
        assert!(!is_retryable_error("HTTP 404"));
        assert!(!is_retryable_error("HTTP 403 on block 1"));
        assert!(!is_retryable_error("Disk write error: no space"));
        assert!(!is_retryable_error("The file changed on the server"));
    }

    #[test]
    fn source_detection() {
        assert_eq!(detect_source("https://www.youtube.com/watch?v=x"), ("YouTube", true));
        assert_eq!(detect_source("https://youtube.com/shorts/abc"), ("YouTube Shorts", true));
        assert_eq!(detect_source("https://x.test/live/index.m3u8"), ("HLS", true));
        assert_eq!(detect_source("https://github.com/a/b/archive.zip"), ("GitHub", false));
        assert_eq!(detect_source("https://example.com/file.zip"), ("HTTP", false));
        assert_eq!(detect_source("nonsense"), ("HTTP", false));
    }

    #[test]
    fn more_media_sites_are_recognised() {
        for (url, label) in [
            ("https://soundcloud.com/artist/track", "SoundCloud"),
            ("https://on.soundcloud.com/abc", "SoundCloud"),
            ("https://artist.bandcamp.com/track/x", "Bandcamp"),
            ("https://www.mixcloud.com/a/b/", "Mixcloud"),
            ("https://bsky.app/profile/a/post/b", "Bluesky"),
            ("https://www.tumblr.com/a/b", "Tumblr"),
            ("https://streamable.com/abc", "Streamable"),
            ("https://www.dailymotion.com/video/x1", "Dailymotion"),
            ("https://dai.ly/x1", "Dailymotion"),
            ("https://vk.com/video-1_2", "VK"),
            ("https://rutube.ru/video/abc/", "Rutube"),
            ("https://m.youtube.com/watch?v=1", "YouTube"),
            ("https://music.youtube.com/watch?v=1", "YouTube"),
            ("https://old.reddit.com/r/a/comments/b", "Reddit"),
        ] {
            assert_eq!(detect_source(url), (label, true), "{url}");
        }
        // A look-alike host must not match.
        assert_eq!(detect_source("https://notsoundcloud.com/a"), ("HTTP", false));
        assert_eq!(detect_source("https://soundcloud.com.evil.test/a"), ("HTTP", false));
    }

    #[test]
    fn torrent_links_are_recognised() {
        assert!(is_magnet("magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567"));
        assert!(is_magnet("  MAGNET:?xt=urn:btih:abc"));
        assert!(!is_magnet("https://example.com/magnet:"));
        assert!(is_torrent_url("https://example.com/files/ubuntu.iso.torrent"));
        assert!(is_torrent_url("https://example.com/a.TORRENT?token=1"));
        assert!(!is_torrent_url("https://example.com/a.torrent.zip"));
        assert!(!is_torrent_url("ftp://example.com/a.torrent"));
        assert_eq!(detect_source("magnet:?xt=urn:btih:abc"), ("Torrent", false));
        assert_eq!(detect_source("https://x.test/a.torrent"), ("Torrent", false));
        assert!(is_torrent_source("magnet:?xt=urn:btih:abc"));
        assert!(!is_torrent_source("https://x.test/a.zip"));
    }

    #[test]
    fn share_links_become_direct_downloads() {
        assert_eq!(
            normalize_url("https://www.dropbox.com/s/abc/file.zip?dl=0"),
            "https://www.dropbox.com/s/abc/file.zip?dl=1"
        );
        assert_eq!(
            normalize_url("https://www.dropbox.com/scl/fi/abc/file.zip?rlkey=k"),
            "https://www.dropbox.com/scl/fi/abc/file.zip?rlkey=k&dl=1"
        );
        assert_eq!(
            normalize_url("https://github.com/o/r/blob/main/dir/tool.exe"),
            "https://github.com/o/r/raw/main/dir/tool.exe"
        );
        assert_eq!(
            normalize_url("https://github.com/o/r/releases/download/v1/a.zip"),
            "https://github.com/o/r/releases/download/v1/a.zip"
        );
        assert_eq!(
            normalize_url("https://drive.google.com/file/d/1AbC_x-9/view?usp=sharing"),
            "https://drive.usercontent.google.com/download?id=1AbC_x-9&export=download&confirm=t"
        );
        assert_eq!(
            normalize_url("https://drive.google.com/open?id=XYZ"),
            "https://drive.usercontent.google.com/download?id=XYZ&export=download&confirm=t"
        );
        assert_eq!(normalize_url("https://example.com/a.zip"), "https://example.com/a.zip");
        assert_eq!(normalize_url("magnet:?xt=urn:btih:abc"), "magnet:?xt=urn:btih:abc");
        assert_eq!(normalize_url("not a url"), "not a url");
    }

    #[test]
    fn finished_downloads_forget_the_login() {
        let mut h = std::collections::HashMap::new();
        h.insert("Cookie".to_string(), "session=1".to_string());
        h.insert("authorization".to_string(), "Bearer x".to_string());
        h.insert("Proxy-Authorization".to_string(), "Basic y".to_string());
        h.insert("Referer".to_string(), "https://a.test/page".to_string());
        strip_credentials(&mut h);
        assert_eq!(h.len(), 1);
        assert!(h.contains_key("Referer"));
    }

    // ── the same site table lives in three places: Rust, the UI and the browser extension ──

    fn quoted(line: &str) -> Vec<String> {
        line.split('"').skip(1).step_by(2).map(str::to_string).collect()
    }

    /// Rows `("Label", ["host", …])` of the table declared on the line containing `marker`.
    /// A row sits on one line in all three files and the table ends with a `];` line.
    fn table_rows(src: &str, marker: &str) -> Vec<(String, Vec<String>)> {
        let mut rows = Vec::new();
        let mut inside = false;
        for line in src.lines() {
            if !inside {
                inside = line.contains(marker);
                continue;
            }
            let t = line.trim();
            if t.starts_with("];") || t.starts_with("]);") {
                break;
            }
            let q = quoted(t);
            if q.len() >= 2 {
                rows.push((q[0].clone(), q[1..].to_vec()));
            }
        }
        rows
    }

    /// Every `"…"` of a list that starts on the line containing `marker`, sorted.
    fn list_values(src: &str, marker: &str) -> Vec<String> {
        let mut out = Vec::new();
        let mut inside = false;
        for line in src.lines() {
            if !inside {
                if !line.contains(marker) {
                    continue;
                }
                inside = true;
            }
            out.extend(quoted(line));
            let t = line.trim_end();
            if t.ends_with("];") || t.ends_with("]);") {
                break;
            }
        }
        out.sort();
        out
    }

    #[test]
    fn site_tables_are_identical_in_rust_the_ui_and_the_extension() {
        let ui = include_str!("../../ui/js/util.js");
        let ext = include_str!("../../extension/sites.js");

        let media: Vec<(String, Vec<String>)> = MEDIA_SOURCES
            .iter()
            .map(|(l, h)| (l.to_string(), h.iter().map(|s| s.to_string()).collect()))
            .collect();
        assert!(media.len() >= 30, "the Rust table should not be empty");
        assert_eq!(table_rows(ui, "U.MEDIA_SOURCES = ["), media, "ui/js/util.js: MEDIA_SOURCES differs from util.rs");
        assert_eq!(table_rows(ext, "FourRT.MEDIA_SOURCES = ["), media, "extension/sites.js: MEDIA_SOURCES differs from util.rs");

        let files: Vec<(String, Vec<String>)> = FILE_SOURCES
            .iter()
            .map(|(l, h)| (l.to_string(), h.iter().map(|s| s.to_string()).collect()))
            .collect();
        assert!(files.len() >= 6);
        assert_eq!(table_rows(ui, "U.FILE_SOURCES = ["), files, "ui/js/util.js: FILE_SOURCES differs from util.rs");

        let sorted = |list: &[&str]| {
            let mut v: Vec<String> = list.iter().map(|s| s.to_string()).collect();
            v.sort();
            v
        };
        assert_eq!(list_values(ui, "U.AUDIO_FIRST = new Set"), sorted(AUDIO_FIRST), "ui AUDIO_FIRST");
        assert_eq!(list_values(ext, "FourRT.AUDIO_FIRST = new Set"), sorted(AUDIO_FIRST), "extension AUDIO_FIRST");
        assert_eq!(list_values(ui, "U.ORIGINAL_QUALITY = new Set"), sorted(ORIGINAL_QUALITY), "ui ORIGINAL_QUALITY");
        assert_eq!(list_values(ext, "FourRT.ORIGINAL_QUALITY = new Set"), sorted(ORIGINAL_QUALITY), "extension ORIGINAL_QUALITY");
    }

    #[test]
    fn byte_formatting() {
        assert_eq!(format_bytes(512), "512 B");
        assert_eq!(format_bytes(1536), "1.5 KB");
        assert_eq!(format_bytes(5 * 1024 * 1024), "5.0 MB");
        assert_eq!(format_speed(2048), "2.0 KB/s");
    }

    #[test]
    fn mime_extension_mapping() {
        assert_eq!(ext_for_mime("application/zip"), Some("zip"));
        assert_eq!(ext_for_mime("video/mp4; codecs=avc1"), Some("mp4"));
        assert_eq!(ext_for_mime("application/octet-stream"), None);
    }
}
