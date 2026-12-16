//! Local HTTP bridge used by the browser extension (127.0.0.1 only).
//!
//! Security model: any web page can talk to `127.0.0.1`, so the bridge must not
//! trust the caller just because the request reached the socket. It therefore
//!   * only accepts requests whose `Host` is the loopback address (blocks DNS
//!     rebinding),
//!   * only accepts browser requests that come from a browser *extension*
//!     (`Origin: chrome-extension://…` / `moz-extension://…`) and only sends CORS
//!     headers back to such origins — web pages are rejected,
//!   * requires `Content-Type: application/json` for POSTs,
//!   * never lets the browser choose the destination folder and only forwards a
//!     short list of request headers,
//!   * enforces size and time limits on every request.

use crate::engine::Engine;
use crate::model::{AddDownloadRequest, DownloadItem, DownloadStatus};
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tauri::{Emitter, Manager};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_BODY_BYTES: usize = 1024 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_OPEN_URLS: usize = 500;
/// Request headers the extension may forward to the download server.
const FORWARDED_HEADERS: [&str; 5] = [
    "referer",
    "cookie",
    "authorization",
    "user-agent",
    "accept-language",
];

#[derive(Deserialize, Default)]
struct OpenPayload {
    url: Option<String>,
    urls: Option<Vec<String>>,
    /// A `.torrent` file the extension fetched with the browser's own login (base64).
    torrent_b64: Option<String>,
    torrent_name: Option<String>,
}

#[derive(Deserialize)]
struct ControlPayload {
    /// "pause" | "resume" | "pause_all" | "resume_all" | "reveal" | "open" | "show"
    action: String,
    id: Option<String>,
}

const MAX_LISTED: usize = 40;

/// What the extension popup shows of the list: no URLs, headers or paths, active items first.
fn downloads_summary(items: &[DownloadItem]) -> serde_json::Value {
    let mut sorted: Vec<&DownloadItem> = items.iter().collect();
    sorted.sort_by(|a, b| {
        b.status
            .is_active()
            .cmp(&a.status.is_active())
            .then(b.seq.cmp(&a.seq))
    });
    let speed: u64 = items
        .iter()
        .filter(|d| d.status == DownloadStatus::Downloading)
        .map(|d| d.speed_bps)
        .sum();
    let active = items.iter().filter(|d| d.status.is_active()).count();
    let rows: Vec<serde_json::Value> = sorted
        .into_iter()
        .take(MAX_LISTED)
        .map(|d| {
            serde_json::json!({
                "id": d.id,
                "filename": d.filename,
                "status": d.status,
                "total": d.total_bytes,
                "done": d.downloaded_bytes,
                "speed": d.speed_bps,
                "eta": d.eta_seconds,
                "torrent": d.is_torrent,
                "media": d.is_media,
                "category": d.category,
                "error": d.error,
                "note": d.note,
            })
        })
        .collect();
    serde_json::json!({ "ok": true, "speed": speed, "active": active, "total": items.len(), "items": rows })
}

/// What may be handed to the "Add download" window: web links and magnet links only.
fn is_openable(url: &str) -> bool {
    let u = url.trim_start();
    u.starts_with("http://") || u.starts_with("https://") || crate::util::is_magnet(u)
}

#[derive(Deserialize)]
struct UrlPayload {
    url: String,
}

#[derive(Debug, PartialEq)]
pub struct Head {
    pub method: String,
    pub path: String,
    pub headers: HashMap<String, String>,
}

#[derive(Debug, PartialEq)]
pub enum Access {
    Allowed { cors_origin: Option<String> },
    Denied(&'static str),
}

pub fn parse_head(raw: &str) -> Option<Head> {
    let mut lines = raw.split("\r\n");
    let request_line = lines.next()?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_ascii_uppercase();
    let path = parts.next()?.to_string();

    let mut headers = HashMap::new();
    for line in lines {
        if line.is_empty() {
            break;
        }
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    Some(Head {
        method,
        path,
        headers,
    })
}

fn is_extension_origin(origin: &str) -> bool {
    origin.starts_with("chrome-extension://") || origin.starts_with("moz-extension://")
}

pub fn check_access(headers: &HashMap<String, String>) -> Access {
    let Some(host) = headers.get("host") else {
        return Access::Denied("missing host header");
    };
    let hostname = host.rsplit_once(':').map(|(h, _)| h).unwrap_or(host);
    if hostname != "127.0.0.1" && !hostname.eq_ignore_ascii_case("localhost") {
        return Access::Denied("unexpected host header");
    }

    match headers.get("origin") {
        None => Access::Allowed { cors_origin: None },
        Some(origin) if is_extension_origin(origin) => Access::Allowed {
            cors_origin: Some(origin.clone()),
        },
        Some(_) => Access::Denied("requests from web pages are not allowed"),
    }
}

/// Keeps only the headers an extension is allowed to forward.
pub fn filter_forward_headers(input: HashMap<String, String>) -> HashMap<String, String> {
    input
        .into_iter()
        .filter(|(k, v)| {
            FORWARDED_HEADERS.contains(&k.trim().to_ascii_lowercase().as_str())
                && !v.contains('\r')
                && !v.contains('\n')
        })
        .collect()
}

fn is_json(headers: &HashMap<String, String>) -> bool {
    headers
        .get("content-type")
        .map(|v| v.to_ascii_lowercase().starts_with("application/json"))
        .unwrap_or(false)
}

fn response(status: &str, body: &str, cors_origin: Option<&str>) -> String {
    let cors = match cors_origin {
        Some(origin) => format!(
            "Access-Control-Allow-Origin: {origin}\r\n\
             Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n\
             Access-Control-Allow-Headers: Content-Type\r\n\
             Access-Control-Max-Age: 600\r\n\
             Vary: Origin\r\n"
        ),
        None => String::new(),
    };
    format!(
        "HTTP/1.1 {status}\r\n\
         {cors}\
         Content-Type: application/json\r\n\
         Cache-Control: no-store\r\n\
         X-Content-Type-Options: nosniff\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\r\n\
         {body}",
        body.len()
    )
}

pub fn start_bridge(engine: Arc<Engine>) {
    tauri::async_runtime::spawn(async move {
        let base_port = engine.settings.lock().unwrap().bridge_port;
        let mut bound_listener = None;
        let mut active_port = None;

        for offset in 0..10u16 {
            let port = base_port.saturating_add(offset);
            if let Ok(listener) = TcpListener::bind(("127.0.0.1", port)).await {
                bound_listener = Some(listener);
                active_port = Some(port);
                break;
            }
        }

        let Some(listener) = bound_listener else {
            return;
        };

        *engine.bridge_port.lock().unwrap() = active_port;
        engine.emit_snapshot();

        loop {
            let Ok((stream, _)) = listener.accept().await else {
                continue;
            };
            let eng = Arc::clone(&engine);
            tauri::async_runtime::spawn(async move {
                let _ = tokio::time::timeout(IO_TIMEOUT * 2, handle_conn(stream, eng)).await;
            });
        }
    });
}

enum Read {
    Request(Head, Vec<u8>),
    TooLarge,
    Invalid,
}

async fn read_request(stream: &mut TcpStream) -> std::io::Result<Read> {
    let mut buf = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];
    let header_end;

    loop {
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            header_end = pos + 4;
            break;
        }
        if buf.len() > MAX_HEADER_BYTES {
            return Ok(Read::TooLarge);
        }
        let n = stream.read(&mut tmp).await?;
        if n == 0 {
            return Ok(Read::Invalid);
        }
        buf.extend_from_slice(&tmp[..n]);
    }

    let head_str = String::from_utf8_lossy(&buf[..header_end]).into_owned();
    let Some(head) = parse_head(&head_str) else {
        return Ok(Read::Invalid);
    };

    let content_length: usize = head
        .headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    if content_length > MAX_BODY_BYTES {
        return Ok(Read::TooLarge);
    }

    while buf.len() < header_end + content_length {
        let n = stream.read(&mut tmp).await?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
    }
    let body_end = buf.len().min(header_end + content_length);
    Ok(Read::Request(head, buf[header_end..body_end].to_vec()))
}

async fn handle_conn(mut stream: TcpStream, engine: Arc<Engine>) -> std::io::Result<()> {
    let read = match tokio::time::timeout(IO_TIMEOUT, read_request(&mut stream)).await {
        Ok(r) => r?,
        Err(_) => {
            let out = response("408 Request Timeout", r#"{"ok":false,"error":"timeout"}"#, None);
            let _ = stream.write_all(out.as_bytes()).await;
            return Ok(());
        }
    };

    let (head, body) = match read {
        Read::Request(h, b) => (h, b),
        Read::TooLarge => {
            let out = response(
                "413 Payload Too Large",
                r#"{"ok":false,"error":"request too large"}"#,
                None,
            );
            let _ = stream.write_all(out.as_bytes()).await;
            return Ok(());
        }
        Read::Invalid => return Ok(()),
    };

    let cors_origin = match check_access(&head.headers) {
        Access::Allowed { cors_origin } => cors_origin,
        Access::Denied(why) => {
            let body = serde_json::json!({ "ok": false, "error": why }).to_string();
            let out = response("403 Forbidden", &body, None);
            let _ = stream.write_all(out.as_bytes()).await;
            return Ok(());
        }
    };

    let (status, json_body) = route(&engine, &head, &body).await;
    let out = response(status, &json_body, cors_origin.as_deref());
    stream.write_all(out.as_bytes()).await?;
    let _ = stream.shutdown().await;
    Ok(())
}

fn bad_request(msg: impl std::fmt::Display) -> (&'static str, String) {
    (
        "400 Bad Request",
        serde_json::json!({ "ok": false, "error": msg.to_string() }).to_string(),
    )
}

fn control(engine: &Arc<Engine>, c: ControlPayload) -> (&'static str, String) {
    use tauri_plugin_opener::OpenerExt;
    let ok = || ("200 OK", r#"{"ok":true}"#.to_string());
    let Some(id) = c.id.as_deref().filter(|i| !i.is_empty()) else {
        return match c.action.as_str() {
            "pause_all" => {
                engine.pause_all();
                ok()
            }
            "resume_all" => {
                engine.resume_all();
                ok()
            }
            "show" => {
                if let Some(win) = engine.app.get_webview_window("main") {
                    let _ = win.show();
                    let _ = win.unminimize();
                    let _ = win.set_focus();
                }
                ok()
            }
            _ => bad_request("id is required"),
        };
    };
    if engine.item_path(id).is_none() {
        return bad_request("Download not found");
    }
    match c.action.as_str() {
        "pause" => {
            engine.pause_download(id);
            ok()
        }
        "resume" => {
            engine.resume_download(id);
            ok()
        }
        "reveal" | "open" => {
            let Some((path, completed)) = engine.item_path(id) else {
                return bad_request("Download not found");
            };
            let part = crate::engine::part_path(&path);
            let target = if completed && std::path::Path::new(&path).exists() {
                path
            } else if part.exists() {
                part.to_string_lossy().into_owned()
            } else {
                return bad_request("The file is not on disk");
            };
            let res = if c.action == "open" {
                if !completed {
                    return bad_request("The download is not finished yet");
                }
                engine.app.opener().open_path(target, None::<&str>)
            } else {
                engine.app.opener().reveal_item_in_dir(target)
            };
            match res {
                Ok(()) => ok(),
                Err(e) => bad_request(e),
            }
        }
        other => bad_request(format!("Unknown action: {other}")),
    }
}

async fn route(engine: &Arc<Engine>, head: &Head, body: &[u8]) -> (&'static str, String) {
    let path = head.path.split('?').next().unwrap_or("");

    match (head.method.as_str(), path) {
        ("OPTIONS", _) => ("204 No Content", String::new()),
        ("GET", "/ping") => (
            "200 OK",
            serde_json::json!({
                "ok": true,
                "app": "4RT",
                "version": env!("CARGO_PKG_VERSION"),
                "bridge": 3,
                "theme": engine.settings.lock().unwrap().theme
            })
            .to_string(),
        ),
        ("GET", "/downloads") => (
            "200 OK",
            downloads_summary(&engine.downloads.lock().unwrap()).to_string(),
        ),
        ("POST", _) if !is_json(&head.headers) => (
            "415 Unsupported Media Type",
            r#"{"ok":false,"error":"Content-Type must be application/json"}"#.to_string(),
        ),
        ("POST", "/add") => match serde_json::from_slice::<AddDownloadRequest>(body) {
            Ok(mut req) => {
                // The browser never decides where files go or how the item starts.
                req.save_dir = None;
                req.start_paused = None;
                req.headers = req.headers.map(filter_forward_headers);
                req.interactive = Some(true);
                req.description = None;
                // A plain file (not a video page, not a torrent) first shows "New download".
                let plain_file = req.torrent_b64.is_none()
                    && !crate::util::is_torrent_source(&req.url)
                    && req.force_torrent != Some(true)
                    && !req.force_media.unwrap_or_else(|| crate::util::detect_source(&req.url).1);
                let ask = plain_file && engine.settings.lock().unwrap().show_start_dialog;
                let result = if ask {
                    crate::popups::ask_before_start(engine, req).map(|token| {
                        serde_json::json!({ "ok": true, "pending": true, "token": token })
                    })
                } else {
                    engine.add_download(req).map(|item| {
                        serde_json::json!({ "ok": true, "id": item.id, "filename": item.filename })
                    })
                };
                match result {
                    Ok(body) => ("200 OK", body.to_string()),
                    Err(err) if err.starts_with("Already in your list") => (
                        "409 Conflict",
                        serde_json::json!({ "ok": false, "duplicate": true, "error": err })
                            .to_string(),
                    ),
                    Err(err) => bad_request(err),
                }
            }
            Err(err) => bad_request(format!("Invalid JSON: {err}")),
        },
        ("POST", "/open") => match serde_json::from_slice::<OpenPayload>(body) {
            Ok(payload) => {
                let urls: Vec<String> = payload
                    .urls
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|u| is_openable(u))
                    .take(MAX_OPEN_URLS)
                    .collect();
                if let Some(win) = engine.app.get_webview_window("main") {
                    let _ = win.show();
                    let _ = win.unminimize();
                    let _ = win.set_focus();
                }
                let event = if let Some(b64) = payload.torrent_b64.filter(|b| !b.is_empty()) {
                    serde_json::json!({
                        "torrent_b64": b64,
                        "name": payload.torrent_name.unwrap_or_default()
                    })
                } else if !urls.is_empty() {
                    serde_json::json!({ "urls": urls })
                } else {
                    let url = payload.url.filter(|u| is_openable(u)).unwrap_or_default();
                    serde_json::json!({ "url": url })
                };
                let _ = engine.app.emit("4rt:open-add", event);
                ("200 OK", r#"{"ok":true}"#.to_string())
            }
            Err(err) => bad_request(format!("Invalid JSON: {err}")),
        },
        ("POST", "/control") => match serde_json::from_slice::<ControlPayload>(body) {
            Ok(c) => control(engine, c),
            Err(err) => bad_request(format!("Invalid JSON: {err}")),
        },
        ("POST", "/probe") => match serde_json::from_slice::<UrlPayload>(body) {
            Ok(payload) => match engine.probe_media_meta(&payload.url, None).await {
                Ok(res) => (
                    "200 OK",
                    serde_json::json!({ "ok": true, "data": res }).to_string(),
                ),
                Err(err) => bad_request(err),
            },
            Err(err) => bad_request(format!("Invalid JSON: {err}")),
        },
        _ => (
            "404 Not Found",
            r#"{"ok":false,"error":"Not found"}"#.to_string(),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn headers(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    fn item(id: &str, status: DownloadStatus, seq: u64) -> DownloadItem {
        let mut d: DownloadItem = serde_json::from_value(serde_json::json!({
            "id": id, "url": "https://secret.example/x?token=abc", "final_url": "", "filename": format!("{id}.bin"),
            "save_dir": "C:\\Users\\me", "save_path": "C:\\Users\\me\\x.bin", "total_bytes": 100,
            "downloaded_bytes": 50, "speed_bps": 10, "eta_seconds": 5, "connections": 8, "active_connections": 8,
            "supports_ranges": true, "is_media": false, "status": "queued", "error": null, "created_at": 0,
            "completed_at": null
        }))
        .unwrap();
        d.status = status;
        d.seq = seq;
        d
    }

    #[test]
    fn the_download_list_for_the_extension_is_short_ordered_and_has_no_urls() {
        let mut items = vec![
            item("old", DownloadStatus::Completed, 1),
            item("run", DownloadStatus::Downloading, 2),
            item("new", DownloadStatus::Completed, 3),
        ];
        for i in 0..60 {
            items.push(item(&format!("x{i}"), DownloadStatus::Paused, 10 + i));
        }
        let v = downloads_summary(&items);
        let rows = v["items"].as_array().unwrap();
        assert_eq!(rows.len(), MAX_LISTED);
        assert_eq!(rows[0]["id"], "run", "active downloads come first");
        assert_eq!(rows[1]["id"], "x59", "then the newest");
        assert_eq!(v["total"], 63);
        assert_eq!(v["active"], 1);
        assert_eq!(v["speed"], 10);
        let text = v.to_string();
        assert!(!text.contains("secret.example") && !text.contains("Users"), "{text}");
    }

    #[test]
    fn parses_a_request_head() {
        let raw = "POST /add?x=1 HTTP/1.1\r\nHost: 127.0.0.1:17890\r\nContent-Type: application/json\r\nOrigin: chrome-extension://abc\r\n\r\n";
        let head = parse_head(raw).unwrap();
        assert_eq!(head.method, "POST");
        assert_eq!(head.path, "/add?x=1");
        assert_eq!(head.headers["host"], "127.0.0.1:17890");
        assert_eq!(head.headers["origin"], "chrome-extension://abc");
        assert!(parse_head("").is_none());
    }

    #[test]
    fn extension_requests_are_allowed_and_get_their_origin_echoed() {
        let h = headers(&[("host", "127.0.0.1:17890"), ("origin", "chrome-extension://abcdef")]);
        assert_eq!(
            check_access(&h),
            Access::Allowed {
                cors_origin: Some("chrome-extension://abcdef".to_string())
            }
        );
        let h = headers(&[("host", "localhost:17890"), ("origin", "moz-extension://1234")]);
        assert!(matches!(check_access(&h), Access::Allowed { .. }));
    }

    #[test]
    fn non_browser_clients_without_origin_are_allowed_but_get_no_cors_headers() {
        let h = headers(&[("host", "127.0.0.1:17890")]);
        assert_eq!(check_access(&h), Access::Allowed { cors_origin: None });
    }

    #[test]
    fn web_pages_are_rejected() {
        for origin in [
            "https://evil.example",
            "http://localhost:3000",
            "http://127.0.0.1:8080",
            "null",
            "file://",
            "chrome://settings",
        ] {
            let h = headers(&[("host", "127.0.0.1:17890"), ("origin", origin)]);
            assert!(
                matches!(check_access(&h), Access::Denied(_)),
                "origin {origin} must be rejected"
            );
        }
    }

    #[test]
    fn dns_rebinding_hosts_are_rejected() {
        for host in ["evil.example:17890", "127.0.0.1.evil.example", "192.168.1.5:17890", ""] {
            let h = headers(&[("host", host), ("origin", "chrome-extension://abc")]);
            assert!(matches!(check_access(&h), Access::Denied(_)), "host {host:?}");
        }
        assert!(matches!(check_access(&headers(&[])), Access::Denied(_)));
    }

    #[test]
    fn only_safe_headers_are_forwarded() {
        let mut input = HashMap::new();
        input.insert("Referer".to_string(), "https://a.test/".to_string());
        input.insert("COOKIE".to_string(), "sid=1".to_string());
        input.insert("Authorization".to_string(), "Bearer x".to_string());
        input.insert("Host".to_string(), "evil".to_string());
        input.insert("Range".to_string(), "bytes=0-".to_string());
        input.insert("X-Evil".to_string(), "1".to_string());
        input.insert("User-Agent".to_string(), "a\r\nInjected: 1".to_string());
        let out = filter_forward_headers(input);
        assert_eq!(out.len(), 3);
        assert!(out.contains_key("Referer"));
        assert!(out.contains_key("COOKIE"));
        assert!(out.contains_key("Authorization"));
    }

    #[test]
    fn post_requires_json_content_type() {
        assert!(is_json(&headers(&[("content-type", "application/json")])));
        assert!(is_json(&headers(&[("content-type", "application/json; charset=utf-8")])));
        assert!(!is_json(&headers(&[("content-type", "text/plain")])));
        assert!(!is_json(&headers(&[])));
    }

    #[test]
    fn cors_headers_only_appear_for_allowed_origins() {
        let with = response("200 OK", "{}", Some("chrome-extension://abc"));
        assert!(with.contains("Access-Control-Allow-Origin: chrome-extension://abc"));
        assert!(!with.contains("Access-Control-Allow-Origin: *"));
        let without = response("200 OK", "{}", None);
        assert!(!without.contains("Access-Control-Allow-Origin"));
        assert!(without.contains("Content-Length: 2"));
    }
}
