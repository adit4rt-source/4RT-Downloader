//! BitTorrent downloads inside the engine: adding, running, details and clean-up.
//!
//! A torrent is a normal list item (`is_torrent`), so it shares the queue, the concurrency
//! limit, pause/resume, persistence and notifications with every other download. This file
//! only holds what is torrent-specific.

use super::*;
use crate::model::{ProbeTorrentResult, TorrentDetails, TorrentFileState};
use crate::torrent::{self, Phase, Progress, TorrentSummary};
use crate::util::{is_magnet, sanitize_filename};
use base64::Engine as _;
use bytes::Bytes;
use std::net::SocketAddr;

fn decode_torrent_b64(b64: &str) -> Result<Bytes, String> {
    let clean: String = b64.chars().filter(|c| !c.is_whitespace()).collect();
    if clean.len() > torrent::MAX_TORRENT_BYTES / 3 * 4 + 16 {
        return Err("That .torrent file is too large".to_string());
    }
    let data = base64::engine::general_purpose::STANDARD
        .decode(clean.as_bytes())
        .map_err(|_| "The .torrent file could not be read".to_string())?;
    if data.len() > torrent::MAX_TORRENT_BYTES {
        return Err("That .torrent file is too large".to_string());
    }
    Ok(Bytes::from(data))
}

impl Engine {
    // ───────────────────────────── fetching ─────────────────────────────

    /// Downloads a `.torrent` file over HTTP(S) with the item's own headers (cookies work).
    async fn fetch_torrent_file(
        &self,
        url: &str,
        headers: &HashMap<String, String>,
    ) -> Result<Bytes, String> {
        let mut resp = self
            .client()
            .get(url)
            .headers(build_headers(headers))
            .send()
            .await
            .map_err(|e| format!("Network error: {e}"))?;
        let status = resp.status();
        if !status.is_success() {
            return Err(format!("HTTP {} while fetching the .torrent file", status.as_u16()));
        }
        if resp
            .content_length()
            .map(|l| l as usize > torrent::MAX_TORRENT_BYTES)
            .unwrap_or(false)
        {
            return Err("That .torrent file is too large".to_string());
        }
        let mut buf: Vec<u8> = Vec::new();
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| format!("Network error: {e}"))?
        {
            if buf.len() + chunk.len() > torrent::MAX_TORRENT_BYTES {
                return Err("That .torrent file is too large".to_string());
            }
            buf.extend_from_slice(&chunk);
        }
        Ok(Bytes::from(buf))
    }

    /// What the Add dialog shows before anything is downloaded: name, size, file list.
    pub async fn probe_torrent(
        &self,
        source: &str,
        b64: Option<&str>,
        headers: Option<HashMap<String, String>>,
    ) -> Result<ProbeTorrentResult, String> {
        let settings = self.settings.lock().unwrap().clone();
        let source = source.trim();

        let (bytes, kind, expected) = if let Some(b64) = b64.filter(|s| !s.trim().is_empty()) {
            (decode_torrent_b64(b64)?, "file", None)
        } else if is_magnet(source) {
            let m = torrent::parse_magnet(source)?;
            let bytes = match self.torrents.saved_bytes(&m.info_hash) {
                Some(b) => b,
                None => {
                    self.torrents
                        .fetch_magnet(&settings, source, torrent::PROBE_WAIT)
                        .await?
                        .bytes
                }
            };
            (bytes, "magnet", Some(m.info_hash))
        } else {
            let url = validate_url(source)?;
            let bytes = self
                .fetch_torrent_file(&url, &headers.unwrap_or_default())
                .await?;
            (bytes, "url", None)
        };

        let summary = torrent::parse_torrent(&bytes)?;
        if let Some(h) = expected {
            if h != summary.info_hash {
                return Err("The metadata does not match this magnet link".to_string());
            }
        }
        self.torrents.cache_bytes(&summary.info_hash, bytes);
        Ok(ProbeTorrentResult {
            info_hash: summary.info_hash,
            name: summary.name,
            total_bytes: summary.total_bytes,
            files: summary.files,
            private: summary.private,
            source: kind.to_string(),
        })
    }

    // ───────────────────────────── adding ─────────────────────────────

    pub(super) fn add_torrent_download(
        &self,
        req: AddDownloadRequest,
        settings: &Settings,
    ) -> Result<DownloadItem, String> {
        // Where does it come from? A picked file, a magnet link, or a link to a .torrent file.
        let mut bytes: Option<Bytes> = None;
        let mut magnet = None;
        let mut url = String::new();
        if let Some(b64) = req.torrent_b64.as_deref().filter(|s| !s.trim().is_empty()) {
            bytes = Some(decode_torrent_b64(b64)?);
        } else if is_magnet(&req.url) {
            let m = torrent::parse_magnet(&req.url)?;
            bytes = self.torrents.saved_bytes(&m.info_hash);
            url = req.url.trim().to_string();
            magnet = Some(m);
        } else {
            url = validate_url(&req.url)?;
        }

        let mut summary: Option<TorrentSummary> = match &bytes {
            Some(b) => Some(torrent::parse_torrent(b)?),
            None => None,
        };
        if let (Some(s), Some(m)) = (&summary, &magnet) {
            if s.info_hash != m.info_hash {
                // Stale or foreign metadata for that hash: ignore it, ask the swarm instead.
                summary = None;
                bytes = None;
            }
        }

        let info_hash = summary
            .as_ref()
            .map(|s| s.info_hash.clone())
            .or_else(|| magnet.as_ref().map(|m| m.info_hash.clone()))
            .unwrap_or_default();

        let custom_name = req
            .filename
            .as_deref()
            .map(|s| !s.trim().is_empty())
            .unwrap_or(false);
        let shown_name = req
            .filename
            .clone()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| summary.as_ref().map(|s| s.name.clone()))
            .or_else(|| magnet.as_ref().and_then(|m| m.name.clone()))
            .unwrap_or_else(|| {
                if info_hash.is_empty() {
                    filename_from_url(&url)
                } else {
                    format!("Torrent {}", &info_hash[..8])
                }
            });
        let shown_name = sanitize_filename(&shown_name);
        if url.is_empty() {
            url = torrent::canonical_magnet(&info_hash, &shown_name);
        }

        let category = category_for(&shown_name, false, false);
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

        // What the user ticked (or, for a bare magnet link, its `so=` part).
        let picked: Vec<usize> = req
            .torrent_files
            .clone()
            .filter(|v| !v.is_empty())
            .or_else(|| magnet.as_ref().map(|m| m.select_only.clone()))
            .unwrap_or_default();
        let picked = match &summary {
            Some(s) => torrent::only_files_for(&picked, s).unwrap_or_default(),
            None => picked,
        };

        let mut list = self.downloads.lock().unwrap();
        if let Some(dup) = list.iter().find(|d| {
            d.is_torrent
                && d.status != DownloadStatus::Completed
                && if info_hash.is_empty() {
                    d.url == url
                } else {
                    d.info_hash == info_hash
                }
        }) {
            return Err(format!("Already in your list: {}", dup.filename));
        }

        let layout = summary
            .as_ref()
            .map(|s| torrent::plan_layout(s, &dir, &|p| path_taken(&list, p, None)));
        if let (Some(b), false) = (&bytes, info_hash.is_empty()) {
            self.torrents.save_bytes(&info_hash, b);
        }

        let mut item = DownloadItem {
            id: Uuid::new_v4().to_string(),
            url: url.clone(),
            final_url: url,
            filename: shown_name,
            save_dir: dir.to_string_lossy().into_owned(),
            save_path: layout
                .as_ref()
                .map(|l| l.save_path.to_string_lossy().into_owned())
                .unwrap_or_else(|| dir.to_string_lossy().into_owned()),
            total_bytes: summary.as_ref().map(|s| torrent::selected_bytes(&picked, s)),
            downloaded_bytes: 0,
            speed_bps: 0,
            eta_seconds: None,
            connections: 0,
            active_connections: 0,
            supports_ranges: false,
            is_media: false,
            source_label: "Torrent".to_string(),
            media_options: Default::default(),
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
            is_torrent: true,
            info_hash,
            peers: 0,
            seeds: 0,
            upload_bps: 0,
            uploaded_bytes: 0,
            file_count: summary.as_ref().map(|s| s.files.len() as u32).unwrap_or(0),
            torrent_files: picked,
            note: String::new(),
            checksum: String::new(),
            checksum_expected: String::new(),
            checksum_ok: None,
            last_try: 0,
            description: String::new(),
        };
        refresh_category(&mut item);

        list.insert(0, item.clone());
        drop(list);

        self.changed();
        Ok(item)
    }

    // ───────────────────────────── running ─────────────────────────────

    fn update_item(&self, id: &str, f: impl FnOnce(&mut DownloadItem)) {
        let mut list = self.downloads.lock().unwrap();
        if let Some(item) = list.iter_mut().find(|d| d.id == id) {
            f(item);
        }
    }

    /// Makes sure the item knows its torrent: hash, name, size, and — the first time —
    /// where on disk the data goes. Returns the folder the engine writes into.
    fn adopt_torrent(&self, id: &str, summary: &TorrentSummary) -> Result<PathBuf, String> {
        let output = {
            let mut list = self.downloads.lock().unwrap();
            let pos = list
                .iter()
                .position(|d| d.id == id)
                .ok_or_else(|| "Task removed".to_string())?;

            let planned = list[pos].file_count > 0
                && !list[pos].save_path.is_empty()
                && list[pos].info_hash == summary.info_hash;

            if planned {
                let item = &mut list[pos];
                item.total_bytes = Some(torrent::selected_bytes(&item.torrent_files, summary));
                torrent::output_folder_for(summary, Path::new(&item.save_path))
            } else {
                let base = PathBuf::from(&list[pos].save_dir);
                let layout =
                    torrent::plan_layout(summary, &base, &|p| path_taken(&list, p, Some(id)));
                let item = &mut list[pos];
                item.info_hash = summary.info_hash.clone();
                item.file_count = summary.files.len() as u32;
                item.save_path = layout.save_path.to_string_lossy().into_owned();
                if !item.custom_name {
                    item.filename = sanitize_filename(&summary.name);
                }
                item.torrent_files =
                    torrent::only_files_for(&item.torrent_files, summary).unwrap_or_default();
                item.total_bytes = Some(torrent::selected_bytes(&item.torrent_files, summary));
                refresh_category(item);
                layout.output_folder
            }
        };
        std::fs::create_dir_all(&output).map_err(|e| disk_error_message(&e))?;
        // Written to disk before the first byte of data: after a crash the same folder is
        // found again instead of being treated as somebody else's files.
        self.changed();
        Ok(output)
    }

    fn apply_torrent_progress(&self, id: &str, p: &Progress) {
        self.update_item(id, |item| {
            if item.status == DownloadStatus::Pausing {
                return; // the user is pausing it: do not flip the label back
            }
            item.status = DownloadStatus::Downloading;
            if p.phase != Phase::Checking {
                item.downloaded_bytes = p.done;
                if p.total > 0 {
                    item.total_bytes = Some(p.total);
                }
            }
            item.speed_bps = p.down_bps;
            item.upload_bps = p.up_bps;
            item.uploaded_bytes = p.uploaded;
            item.peers = p.peers;
            item.seeds = p.seeds;
            item.active_connections = p.peers as usize;
            item.eta_seconds = if p.down_bps > 0 && p.total > p.done {
                Some((p.total - p.done) / p.down_bps)
            } else {
                None
            };
            item.note = torrent::note_for(p);
        });
    }

    /// Metadata for a torrent we only know by its link.
    async fn obtain_metadata(
        &self,
        item: &DownloadItem,
        settings: &Settings,
        token: &CancellationToken,
    ) -> Result<Option<(Bytes, Vec<SocketAddr>, Vec<String>)>, String> {
        if is_magnet(&item.url) {
            let m = torrent::parse_magnet(&item.url)?;
            let fetch = self
                .torrents
                .fetch_magnet(settings, &item.url, torrent::METADATA_WAIT);
            tokio::select! {
                _ = token.cancelled() => Ok(None),
                r = fetch => {
                    let f = r?;
                    Ok(Some((f.bytes, f.seen_peers, m.trackers)))
                }
            }
        } else {
            let fetch = self.fetch_torrent_file(&item.url, &item.headers);
            tokio::select! {
                _ = token.cancelled() => Ok(None),
                r = fetch => Ok(Some((r?, Vec::new(), Vec::new()))),
            }
        }
    }

    /// Runs one torrent until it is complete, paused, removed or has failed.
    pub(super) async fn run_torrent(
        self: &Arc<Self>,
        id: &str,
        item0: &DownloadItem,
        token: CancellationToken,
    ) -> Result<(), String> {
        let settings = self.settings.lock().unwrap().clone();
        let hub = Arc::clone(&self.torrents);

        // 1. The torrent's metadata: saved from last time, or fetched now.
        let mut seen_peers: Vec<SocketAddr> = Vec::new();
        let mut link_trackers: Vec<String> = Vec::new();
        let saved = if item0.info_hash.is_empty() {
            None
        } else {
            hub.saved_bytes(&item0.info_hash)
        };
        let bytes = match saved {
            Some(b) => b,
            None => {
                self.update_item(id, |it| it.note = "Fetching metadata…".to_string());
                self.emit_snapshot();
                match self.obtain_metadata(item0, &settings, &token).await? {
                    Some((b, peers, trackers)) => {
                        seen_peers = peers;
                        link_trackers = trackers;
                        b
                    }
                    None => return Ok(()), // paused or removed meanwhile
                }
            }
        };
        let summary = torrent::parse_torrent(&bytes)?;
        if !item0.info_hash.is_empty() && summary.info_hash != item0.info_hash {
            return Err("The metadata does not match this magnet link".to_string());
        }
        hub.save_bytes(&summary.info_hash, &bytes);
        let output = self.adopt_torrent(id, &summary)?;
        if token.is_cancelled() {
            return Ok(());
        }

        // 2. Hand it to the torrent engine (existing files are verified, never overwritten blindly).
        let picked = {
            let list = self.downloads.lock().unwrap();
            list.iter()
                .find(|d| d.id == id)
                .map(|d| d.torrent_files.clone())
                .unwrap_or_default()
        };
        let hash = summary.info_hash.clone();
        self.update_item(id, |it| it.note = "Starting…".to_string());
        let handle = hub
            .start(
                &settings,
                bytes,
                &hash,
                &output,
                torrent::only_files_for(&picked, &summary),
                seen_peers,
                link_trackers,
            )
            .await?;

        // 3. Follow it.
        let mut tick = tokio::time::interval(Duration::from_millis(500));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            tokio::select! {
                _ = token.cancelled() => {
                    hub.pause(&hash).await;
                    return Ok(());
                }
                _ = tick.tick() => {}
            }
            let p = torrent::progress_of(&handle.stats());
            if let Phase::Failed(msg) = &p.phase {
                let _ = hub.drop_torrent(&hash, false).await;
                return Err(msg.clone());
            }
            self.apply_torrent_progress(id, &p);
            if p.finished {
                // No seeding: the files stay where they are, the torrent leaves the engine.
                let _ = hub.drop_torrent(&hash, false).await;
                // A partial selection leaves the edges of unwanted files behind (shared pieces).
                torrent::remove_unwanted_fragments(&output, &summary, &picked);
                return Ok(());
            }
        }
    }

    // ───────────────────────────── details ─────────────────────────────

    /// Files (with progress) and peer counts for the inspector.
    pub fn torrent_details(&self, id: &str) -> Result<TorrentDetails, String> {
        let item = self
            .downloads
            .lock()
            .unwrap()
            .iter()
            .find(|d| d.id == id)
            .cloned()
            .ok_or_else(|| "Download not found".to_string())?;
        if !item.is_torrent {
            return Err("This download is not a torrent".to_string());
        }

        let summary = self
            .torrents
            .saved_bytes(&item.info_hash)
            .and_then(|b| torrent::parse_torrent(&b).ok());
        let stats = self.torrents.handle(&item.info_hash).map(|h| h.stats());
        let completed = item.status == DownloadStatus::Completed;

        let mut out = TorrentDetails {
            live: stats.is_some(),
            ..Default::default()
        };
        if let Some(s) = &summary {
            out.private = s.private;
            out.files = s
                .files
                .iter()
                .map(|f| {
                    let selected = item.torrent_files.is_empty() || item.torrent_files.contains(&f.index);
                    let done = match &stats {
                        Some(st) => st.file_progress.get(f.index).copied().unwrap_or(0),
                        None if completed && selected => f.size,
                        None => 0,
                    };
                    TorrentFileState {
                        index: f.index,
                        path: f.path.clone(),
                        size: f.size,
                        done: done.min(f.size),
                        selected,
                    }
                })
                .collect();
        }
        if let Some(live) = stats.as_ref().and_then(|s| s.live.as_ref()) {
            let ps = &live.snapshot.peer_stats;
            out.peers_live = ps.live;
            out.peers_seeds = ps.live_seeders;
            out.peers_connecting = ps.connecting;
            out.peers_queued = ps.queued;
            out.peers_seen = ps.seen;
        }
        Ok(out)
    }

    // ───────────────────────────── clean-up ─────────────────────────────

    /// Removes a torrent's data (only the files that belong to it) from disk.
    fn delete_torrent_data(hub: &torrent::TorrentHub, item: &DownloadItem) {
        if item.file_count == 0 || item.info_hash.is_empty() {
            return;
        }
        let Some(summary) = hub
            .saved_bytes(&item.info_hash)
            .and_then(|b| torrent::parse_torrent(&b).ok())
        else {
            return;
        };
        let root = torrent::output_folder_for(&summary, Path::new(&item.save_path));
        let own_folder = !same_path(&root.to_string_lossy(), &item.save_dir);
        torrent::delete_files(&root, &summary, own_folder);
    }

    /// Called after items were taken out of the list: leave the torrent engine, and (when
    /// asked) delete the data. Runs in the background so the UI never waits for it.
    pub(super) fn cleanup_torrents(&self, items: Vec<DownloadItem>, delete_files: bool) {
        if items.is_empty() {
            return;
        }
        let hub = Arc::clone(&self.torrents);
        let tokens = Arc::clone(&self.tokens);
        let still_listed: Vec<String> = self
            .downloads
            .lock()
            .unwrap()
            .iter()
            .filter(|d| d.is_torrent)
            .map(|d| d.info_hash.clone())
            .collect();
        tauri::async_runtime::spawn(async move {
            for item in items {
                // The run loop may still hold the files for a moment.
                for _ in 0..100 {
                    if !tokens.lock().unwrap().contains_key(&item.id) {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
                if !item.info_hash.is_empty() {
                    let _ = hub.drop_torrent(&item.info_hash, delete_files).await;
                }
                if delete_files {
                    Engine::delete_torrent_data(&hub, &item);
                }
                if !item.info_hash.is_empty() && !still_listed.contains(&item.info_hash) {
                    hub.forget_saved(&item.info_hash);
                }
            }
        });
    }

    /// "Download again": wipe what is on disk, then queue the torrent afresh.
    pub(super) fn redownload_torrent(&self, item: DownloadItem) {
        let hub = Arc::clone(&self.torrents);
        let app = self.app.clone();
        let id = item.id.clone();
        tauri::async_runtime::spawn(async move {
            if !item.info_hash.is_empty() {
                let _ = hub.drop_torrent(&item.info_hash, true).await;
            }
            Engine::delete_torrent_data(&hub, &item);
            let engine = app.state::<Arc<Engine>>().inner().clone();
            let seq = engine.next_seq.fetch_add(1, Ordering::SeqCst);
            engine.update_item(&id, |it| {
                if it.status == DownloadStatus::Paused {
                    it.status = DownloadStatus::Queued;
                    it.seq = seq;
                }
            });
            engine.changed();
        });
    }
}
