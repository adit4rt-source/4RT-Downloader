//! Built-in BitTorrent support (magnet links and `.torrent` files), powered by librqbit.
//!
//! Everything that touches the network lives in [`TorrentHub`]. Its session is created on
//! first use, so people who never download a torrent get no extra sockets, no DHT traffic
//! and no firewall prompt. The rest of this file is plain functions (parsing, folder layout,
//! clean-up) that are unit-tested without a swarm.

use crate::model::{Settings, TorrentFileInfo};
use crate::util::sanitize_filename;
use bytes::Bytes;
use librqbit::api::TorrentIdOrHash;
use librqbit::dht::{DhtPersistenceConfig, Id20};
use librqbit::limits::LimitsConfig;
use librqbit::{
    AddTorrent, AddTorrentOptions, AddTorrentResponse, ConnectionOptions, DhtSessionConfig,
    ListenerMode, ListenerOptions, Magnet, ManagedTorrent, Session, SessionOptions, TorrentStats,
    TorrentStatsState,
};
use std::collections::{BTreeSet, HashMap};
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::num::NonZeroU32;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Largest `.torrent` file we accept (real ones are a few hundred KiB).
pub const MAX_TORRENT_BYTES: usize = 16 * 1024 * 1024;

/// How long a probe waits for a magnet link's metadata before giving up.
pub const PROBE_WAIT: Duration = Duration::from_secs(75);

/// How long a download waits for a magnet link's metadata (it is retried after that).
pub const METADATA_WAIT: Duration = Duration::from_secs(180);

// ───────────────────────────── parsing ─────────────────────────────

#[derive(Debug, Clone)]
pub struct TorrentSummary {
    /// 40-character lower-case hex.
    pub info_hash: String,
    pub name: String,
    /// Real files only (padding files are left out). `index` is the position in the torrent.
    pub files: Vec<TorrentFileInfo>,
    /// Number of entries as the engine counts them (padding included). Decides the folder layout.
    pub entries: usize,
    pub total_bytes: u64,
    pub private: bool,
}

pub fn is_hex_hash(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// Reads a `.torrent` file. Never touches the network.
pub fn parse_torrent(bytes: &[u8]) -> Result<TorrentSummary, String> {
    if bytes.is_empty() {
        return Err("The .torrent file is empty".to_string());
    }
    let meta = librqbit::torrent_from_bytes(bytes)
        .map_err(|e| format!("This is not a valid .torrent file ({e})"))?;
    let info_hash = meta.info_hash.as_string();

    let info = meta
        .info
        .data
        .validate()
        .map_err(|e| format!("This torrent is damaged or unsupported ({e})"))?;
    let private = info.info().private;

    let mut files = Vec::new();
    let mut entries = 0usize;
    let mut total_bytes = 0u64;
    for (index, fd) in info.iter_file_details().enumerate() {
        entries += 1;
        if fd.attrs().padding {
            continue;
        }
        total_bytes += fd.len;
        files.push(TorrentFileInfo {
            index,
            path: fd.filename.to_vec().join("/"),
            size: fd.len,
        });
    }

    let name = info
        .name()
        .map(|n| n.into_owned())
        .filter(|n| !n.trim().is_empty())
        .or_else(|| {
            files
                .first()
                .map(|f| f.path.rsplit('/').next().unwrap_or("torrent").to_string())
        })
        .unwrap_or_else(|| "torrent".to_string());

    Ok(TorrentSummary {
        info_hash,
        name,
        files,
        entries,
        total_bytes,
        private,
    })
}

#[derive(Debug, Clone)]
pub struct MagnetInfo {
    pub info_hash: String,
    pub name: Option<String>,
    pub trackers: Vec<String>,
    /// `so=` (select only) files of the link.
    pub select_only: Vec<usize>,
}

pub fn parse_magnet(url: &str) -> Result<MagnetInfo, String> {
    let m = Magnet::parse(url.trim()).map_err(|_| "This is not a valid magnet link".to_string())?;
    let id = m.as_id20().ok_or_else(|| {
        "This magnet link only has a BitTorrent v2 hash, which is not supported yet".to_string()
    })?;
    Ok(MagnetInfo {
        info_hash: id.as_string(),
        name: m.name.clone().filter(|n| !n.trim().is_empty()),
        trackers: m.trackers.clone(),
        select_only: m.get_select_only().unwrap_or_default(),
    })
}

/// A magnet link that stands for a torrent we only know from its file.
pub fn canonical_magnet(info_hash: &str, name: &str) -> String {
    let dn: String = url::form_urlencoded::byte_serialize(name.as_bytes()).collect();
    format!("magnet:?xt=urn:btih:{info_hash}&dn={dn}")
}

// ───────────────────────────── file selection ─────────────────────────────

/// The user's picked file indices as the engine wants them: `None` = every file.
pub fn only_files_for(picked: &[usize], summary: &TorrentSummary) -> Option<Vec<usize>> {
    let valid: BTreeSet<usize> = picked
        .iter()
        .copied()
        .filter(|i| summary.files.iter().any(|f| f.index == *i))
        .collect();
    if valid.is_empty() || valid.len() == summary.files.len() {
        None
    } else {
        Some(valid.into_iter().collect())
    }
}

/// Bytes the download will fetch for that selection.
pub fn selected_bytes(picked: &[usize], summary: &TorrentSummary) -> u64 {
    match only_files_for(picked, summary) {
        None => summary.total_bytes,
        Some(idx) => summary
            .files
            .iter()
            .filter(|f| idx.contains(&f.index))
            .map(|f| f.size)
            .sum(),
    }
}

// ───────────────────────────── folder layout ─────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Layout {
    /// Folder handed to the engine: the torrent's files are written below it.
    pub output_folder: PathBuf,
    /// What the user opens: the torrent's folder (several files) or its single file.
    pub save_path: PathBuf,
}

fn safe_relative(path: &str) -> PathBuf {
    let mut p = PathBuf::new();
    for part in path.split('/') {
        if part.is_empty() || part == "." || part == ".." {
            continue;
        }
        p.push(part);
    }
    p
}

fn single_file_rel(summary: &TorrentSummary) -> PathBuf {
    let rel = summary
        .files
        .first()
        .map(|f| safe_relative(&f.path))
        .unwrap_or_default();
    if rel.as_os_str().is_empty() {
        PathBuf::from(sanitize_filename(&summary.name))
    } else {
        rel
    }
}

/// `name`, `name (1)`, `name (2)` … — the first one that is not taken. Works for folders, so
/// the counter always goes at the end (a dot in the name is not an extension here).
fn unique_dir(base: &Path, name: &str, taken: &dyn Fn(&Path) -> bool) -> PathBuf {
    let first = base.join(name);
    if !taken(&first) {
        return first;
    }
    for n in 1..10_000 {
        let p = base.join(format!("{name} ({n})"));
        if !taken(&p) {
            return p;
        }
    }
    base.join(format!("{name} (copy)"))
}

/// Decides where a torrent's data goes. Nothing already on disk (or reserved by another
/// download) is ever written over: a clash gets its own `(1)` folder.
pub fn plan_layout(summary: &TorrentSummary, base: &Path, taken: &dyn Fn(&Path) -> bool) -> Layout {
    if summary.entries >= 2 {
        let folder = unique_dir(base, &sanitize_filename(&summary.name), taken);
        return Layout {
            output_folder: folder.clone(),
            save_path: folder,
        };
    }
    let rel = single_file_rel(summary);
    let direct = base.join(&rel);
    if !taken(&direct) {
        return Layout {
            output_folder: base.to_path_buf(),
            save_path: direct,
        };
    }
    let stem = Path::new(&summary.name)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("torrent")
        .to_string();
    let folder = unique_dir(base, &sanitize_filename(&stem), taken);
    Layout {
        save_path: folder.join(&rel),
        output_folder: folder,
    }
}

/// The engine folder of an already planned torrent, from the `save_path` we stored.
pub fn output_folder_for(summary: &TorrentSummary, save_path: &Path) -> PathBuf {
    if summary.entries >= 2 {
        return save_path.to_path_buf();
    }
    let depth = single_file_rel(summary).components().count();
    save_path
        .ancestors()
        .nth(depth)
        .map(Path::to_path_buf)
        .unwrap_or_else(|| save_path.to_path_buf())
}

/// Removes the torrent's own files below `root` and the folders that become empty.
/// Anything else in those folders is left alone. `remove_root` also tries to remove `root`
/// (only succeeds when it is empty).
pub fn delete_files(root: &Path, summary: &TorrentSummary, remove_root: bool) {
    for f in &summary.files {
        let rel = safe_relative(&f.path);
        if rel.as_os_str().is_empty() {
            continue;
        }
        let full = root.join(&rel);
        let _ = std::fs::remove_file(&full);
        let mut cur = full.parent();
        while let Some(dir) = cur {
            if dir == root || std::fs::remove_dir(dir).is_err() {
                break;
            }
            cur = dir.parent();
        }
    }
    if remove_root {
        let _ = std::fs::remove_dir(root);
    }
}

/// Neighbouring files share pieces, so downloading only some files of a torrent also writes the
/// few bytes of an unwanted file that sit in the same piece. Such a fragment is not a file —
/// it would only look like a broken one — so it is removed once the download is done.
/// An unwanted file that is complete (or bigger than the torrent says) is left alone.
pub fn remove_unwanted_fragments(root: &Path, summary: &TorrentSummary, picked: &[usize]) {
    let Some(wanted) = only_files_for(picked, summary) else {
        return;
    };
    for f in summary.files.iter().filter(|f| !wanted.contains(&f.index)) {
        let rel = safe_relative(&f.path);
        if rel.as_os_str().is_empty() {
            continue;
        }
        let full = root.join(&rel);
        let fragment = std::fs::metadata(&full)
            .map(|m| m.is_file() && m.len() < f.size)
            .unwrap_or(false);
        if !fragment || std::fs::remove_file(&full).is_err() {
            continue;
        }
        let mut cur = full.parent();
        while let Some(dir) = cur {
            if dir == root || std::fs::remove_dir(dir).is_err() {
                break;
            }
            cur = dir.parent();
        }
    }
}

// ───────────────────────────── live progress ─────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Phase {
    /// Verifying what is already on disk.
    Checking,
    Running,
    Paused,
    Failed(String),
}

#[derive(Debug, Clone)]
pub struct Progress {
    pub phase: Phase,
    pub done: u64,
    pub total: u64,
    /// Everything that was asked for is on disk.
    pub finished: bool,
    pub down_bps: u64,
    pub up_bps: u64,
    pub uploaded: u64,
    pub peers: u32,
    pub seeds: u32,
}

pub fn progress_of(stats: &TorrentStats) -> Progress {
    let phase = match &stats.state {
        TorrentStatsState::Initializing { paused: false } => Phase::Checking,
        TorrentStatsState::Initializing { paused: true } | TorrentStatsState::Paused => Phase::Paused,
        TorrentStatsState::Live => Phase::Running,
        TorrentStatsState::Error => Phase::Failed(
            stats
                .error
                .clone()
                .unwrap_or_else(|| "The torrent engine reported an error".to_string()),
        ),
    };
    let (down_bps, up_bps, peers, seeds) = match &stats.live {
        Some(l) => (
            l.download_speed.as_bytes(),
            l.upload_speed.as_bytes(),
            l.snapshot.peer_stats.live,
            l.snapshot.peer_stats.live_seeders,
        ),
        None => (0, 0, 0, 0),
    };
    let settled = matches!(phase, Phase::Running | Phase::Paused);
    Progress {
        done: stats.progress_bytes.min(stats.total_bytes.max(stats.progress_bytes)),
        total: stats.total_bytes,
        finished: settled && stats.finished && stats.total_bytes > 0,
        phase,
        down_bps,
        up_bps,
        uploaded: stats.uploaded_bytes,
        peers,
        seeds,
    }
}

/// Human wording for what the engine is doing, shown next to the status.
pub fn note_for(p: &Progress) -> String {
    match &p.phase {
        Phase::Checking => {
            let pct = if p.total > 0 { p.done * 100 / p.total } else { 0 };
            format!("Checking files {pct}%")
        }
        Phase::Running if p.peers == 0 && !p.finished => "Looking for peers…".to_string(),
        _ => String::new(),
    }
}

// ───────────────────────────── the session ─────────────────────────────

/// The proxy to hand to the peer connections: only SOCKS5 can carry BitTorrent.
fn socks_proxy(proxy: &str) -> String {
    let p = proxy.trim();
    let lower = p.to_ascii_lowercase();
    if lower.starts_with("socks5h://") {
        format!("socks5://{}", &p["socks5h://".len()..])
    } else if lower.starts_with("socks5://") {
        p.to_string()
    } else {
        String::new()
    }
}

fn limit_bps(settings: &Settings) -> Option<NonZeroU32> {
    let bps = settings.speed_limit_kbps.saturating_mul(1024).min(u32::MAX as u64);
    NonZeroU32::new(bps as u32)
}

/// Turns the engine's wording into something a person can act on.
fn friendly(e: &anyhow::Error) -> String {
    let full = format!("{e:#}");
    if full.contains("no known way to resolve peers") {
        "This magnet link has no trackers and the DHT is not available, so no peers can be found"
            .to_string()
    } else if full.contains("BTv1 infohash") {
        "This magnet link only has a BitTorrent v2 hash, which is not supported yet".to_string()
    } else if full.contains("not a valid magnet") {
        "This is not a valid magnet link".to_string()
    } else {
        full
    }
}

#[derive(Clone)]
struct Running {
    session: Arc<Session>,
    proxy: String,
}

pub struct Fetched {
    pub bytes: Bytes,
    pub seen_peers: Vec<SocketAddr>,
}

pub struct TorrentHub {
    dir: PathBuf,
    dht_file: PathBuf,
    /// Developer/test switch (`FOURRT_TORRENT_LOOPBACK=1`): talk to 127.0.0.1 only — no DHT,
    /// no UPnP, no LAN discovery — so tests never reach the internet or trigger a firewall prompt.
    loopback: bool,
    gate: tokio::sync::Mutex<()>,
    running: Mutex<Option<Running>>,
    cache: Mutex<HashMap<String, Bytes>>,
    /// Test peers (`FOURRT_TORRENT_PEERS=127.0.0.1:1234,…`), used only together with `loopback`.
    dev_peers: Mutex<Vec<SocketAddr>>,
}

impl TorrentHub {
    pub fn new(data_dir: &Path) -> Self {
        let loopback = std::env::var("FOURRT_TORRENT_LOOPBACK").map(|v| v == "1").unwrap_or(false);
        let dev_peers = if loopback {
            std::env::var("FOURRT_TORRENT_PEERS")
                .unwrap_or_default()
                .split(',')
                .filter_map(|p| p.trim().parse::<SocketAddr>().ok())
                .collect()
        } else {
            Vec::new()
        };
        Self {
            dir: data_dir.join("torrents"),
            dht_file: data_dir.join("dht.json"),
            loopback,
            gate: tokio::sync::Mutex::new(()),
            running: Mutex::new(None),
            cache: Mutex::new(HashMap::new()),
            dev_peers: Mutex::new(dev_peers),
        }
    }

    /// Peers that tests asked us to talk to (always empty outside the loopback test mode).
    fn injected_peers(&self) -> Vec<SocketAddr> {
        if self.loopback {
            self.dev_peers.lock().unwrap().clone()
        } else {
            Vec::new()
        }
    }

    // ── saved .torrent files ──

    fn path_for(&self, hash: &str) -> PathBuf {
        self.dir.join(format!("{hash}.torrent"))
    }

    pub fn cache_bytes(&self, hash: &str, bytes: Bytes) {
        let mut c = self.cache.lock().unwrap();
        if c.len() >= 16 {
            c.clear();
        }
        c.insert(hash.to_string(), bytes);
    }

    /// Keeps the metadata on disk so a resume after a restart needs no network round trip.
    pub fn save_bytes(&self, hash: &str, bytes: &Bytes) {
        if !is_hex_hash(hash) {
            return;
        }
        let path = self.path_for(hash);
        if !path.exists() {
            let _ = std::fs::create_dir_all(&self.dir);
            let tmp = self.dir.join(format!("{hash}.tmp"));
            if std::fs::write(&tmp, bytes).is_ok() && std::fs::rename(&tmp, &path).is_err() {
                let _ = std::fs::remove_file(&tmp);
            }
        }
        self.cache_bytes(hash, bytes.clone());
    }

    pub fn saved_bytes(&self, hash: &str) -> Option<Bytes> {
        if !is_hex_hash(hash) {
            return None;
        }
        if let Some(b) = self.cache.lock().unwrap().get(hash) {
            return Some(b.clone());
        }
        let data = std::fs::read(self.path_for(hash)).ok()?;
        if data.len() > MAX_TORRENT_BYTES {
            return None;
        }
        Some(Bytes::from(data))
    }

    pub fn forget_saved(&self, hash: &str) {
        if is_hex_hash(hash) {
            let _ = std::fs::remove_file(self.path_for(hash));
            self.cache.lock().unwrap().remove(hash);
        }
    }

    // ── session ──

    fn current(&self) -> Option<Running> {
        self.running.lock().unwrap().clone()
    }

    pub async fn session(&self, settings: &Settings) -> Result<Arc<Session>, String> {
        let _gate = self.gate.lock().await;
        let proxy = socks_proxy(&settings.proxy);
        if let Some(r) = self.current() {
            let idle = r.session.with_torrents(|it| it.count() == 0);
            if r.proxy == proxy || !idle {
                return Ok(r.session);
            }
            // The proxy changed and nothing is running: start over with the new one.
            r.session.stop().await;
            *self.running.lock().unwrap() = None;
        }
        let session = self.create(settings, &proxy).await?;
        *self.running.lock().unwrap() = Some(Running {
            session: Arc::clone(&session),
            proxy,
        });
        Ok(session)
    }

    async fn create(&self, settings: &Settings, proxy: &str) -> Result<Arc<Session>, String> {
        let attempts: &[bool] = if self.loopback { &[true] } else { &[false, true] };
        let mut last = String::new();
        for &ipv4_only in attempts {
            let mut opts = SessionOptions::default();
            opts.ipv4_only = ipv4_only;
            opts.fastresume = false;
            opts.persistence = None;
            opts.ratelimits = LimitsConfig {
                download_bps: limit_bps(settings),
                ..Default::default()
            };
            if !proxy.is_empty() {
                opts.connect = Some(ConnectionOptions {
                    proxy_url: Some(proxy.to_string()),
                    ..Default::default()
                });
            }
            let listen_addr: SocketAddr = if self.loopback {
                (Ipv4Addr::LOCALHOST, 0).into()
            } else if ipv4_only {
                (Ipv4Addr::UNSPECIFIED, 0).into()
            } else {
                (Ipv6Addr::UNSPECIFIED, 0).into()
            };
            opts.listen = Some(ListenerOptions {
                mode: ListenerMode::TcpOnly,
                listen_addr,
                enable_upnp_port_forwarding: !self.loopback,
                ipv4_only,
                ..Default::default()
            });
            if self.loopback {
                opts.dht = None;
                opts.disable_local_service_discovery = true;
            } else {
                opts.dht = Some(DhtSessionConfig {
                    bootstrap_addrs: None,
                    port: None,
                    persistence: Some(DhtPersistenceConfig {
                        dump_interval: None,
                        config_filename: Some(self.dht_file.clone()),
                    }),
                });
            }
            match Session::new_with_opts(PathBuf::from(&settings.download_dir), opts).await {
                Ok(s) => return Ok(s),
                Err(e) => last = format!("{e:#}"),
            }
        }
        Err(format!("Could not start the torrent engine: {last}"))
    }

    /// Applies the speed limit to a session that is already running.
    pub fn apply_limits(&self, settings: &Settings) {
        if let Some(r) = self.current() {
            r.session.ratelimits.set_download_bps(limit_bps(settings));
        }
    }

    /// Stops the session (flushes everything). Safe to call when it never started.
    pub async fn stop(&self) {
        let running = self.running.lock().unwrap().take();
        if let Some(r) = running {
            let _ = tokio::time::timeout(Duration::from_secs(3), r.session.stop()).await;
        }
    }

    // ── operations ──

    /// Asks peers for a magnet link's metadata (the `.torrent` bytes) without downloading anything.
    pub async fn fetch_magnet(
        &self,
        settings: &Settings,
        magnet: &str,
        wait: Duration,
    ) -> Result<Fetched, String> {
        let session = self.session(settings).await?;
        let injected = self.injected_peers();
        let opts = AddTorrentOptions {
            list_only: true,
            initial_peers: if injected.is_empty() { None } else { Some(injected) },
            ..Default::default()
        };
        let fut = session.add_torrent(AddTorrent::from_url(magnet.to_string()), Some(opts));
        match tokio::time::timeout(wait, fut).await {
            Err(_) => Err(
                "Timed out waiting for the torrent's metadata — it may have no active peers right now"
                    .to_string(),
            ),
            Ok(Err(e)) => Err(friendly(&e)),
            Ok(Ok(AddTorrentResponse::ListOnly(lo))) => Ok(Fetched {
                bytes: lo.torrent_bytes,
                seen_peers: lo.seen_peers,
            }),
            Ok(Ok(_)) => Err("The torrent engine gave an unexpected answer".to_string()),
        }
    }

    pub fn handle(&self, hash: &str) -> Option<Arc<ManagedTorrent>> {
        let id = Id20::from_str(hash).ok()?;
        self.current()?.session.get(TorrentIdOrHash::Hash(id))
    }

    /// Starts (or continues) a torrent. Files already on disk are verified and kept.
    pub async fn start(
        &self,
        settings: &Settings,
        bytes: Bytes,
        hash: &str,
        output_folder: &Path,
        only_files: Option<Vec<usize>>,
        mut peers: Vec<SocketAddr>,
        trackers: Vec<String>,
    ) -> Result<Arc<ManagedTorrent>, String> {
        peers.extend(self.injected_peers());
        let session = self.session(settings).await?;
        let id = Id20::from_str(hash).map_err(|_| "Invalid info-hash".to_string())?;

        if let Some(existing) = session.get(TorrentIdOrHash::Hash(id)) {
            match existing.stats().state {
                TorrentStatsState::Error => {
                    // A failed torrent cannot be restarted in place: drop it and add it afresh.
                    let _ = session.delete(TorrentIdOrHash::Hash(id), false).await;
                }
                TorrentStatsState::Paused | TorrentStatsState::Initializing { paused: true } => {
                    session.unpause(&existing).await.map_err(|e| friendly(&e))?;
                    return Ok(existing);
                }
                _ => return Ok(existing),
            }
        }

        let opts = AddTorrentOptions {
            overwrite: true,
            output_folder: Some(output_folder.to_string_lossy().into_owned()),
            only_files,
            initial_peers: if peers.is_empty() { None } else { Some(peers) },
            trackers: if trackers.is_empty() { None } else { Some(trackers) },
            ..Default::default()
        };
        match session
            .add_torrent(AddTorrent::from_bytes(bytes), Some(opts))
            .await
            .map_err(|e| friendly(&e))?
        {
            AddTorrentResponse::Added(_, h) | AddTorrentResponse::AlreadyManaged(_, h) => Ok(h),
            AddTorrentResponse::ListOnly(_) => {
                Err("The torrent engine gave an unexpected answer".to_string())
            }
        }
    }

    /// Pauses a torrent in the session (it stays loaded, so resuming is instant).
    pub async fn pause(&self, hash: &str) {
        if let (Some(r), Some(h)) = (self.current(), self.handle(hash)) {
            let _ = r.session.pause(&h).await;
        }
    }

    /// Removes a torrent from the session. `delete_files` also removes the data it wrote.
    pub async fn drop_torrent(&self, hash: &str, delete_files: bool) -> Result<(), String> {
        let (Some(r), Ok(id)) = (self.current(), Id20::from_str(hash)) else {
            return Ok(());
        };
        if r.session.get(TorrentIdOrHash::Hash(id)).is_none() {
            return Ok(());
        }
        r.session
            .delete(TorrentIdOrHash::Hash(id), delete_files)
            .await
            .map_err(|e| friendly(&e))
    }
}

#[cfg(test)]
mod swarm_tests;

#[cfg(test)]
mod tests {
    use super::*;

    /// A minimal, valid .torrent file (piece hashes are dummies — we never download it).
    fn make_torrent(name: &str, files: &[(&[&str], u64)], announce: &str) -> Vec<u8> {
        let total: u64 = files.iter().map(|f| f.1).sum();
        let piece_len = 16384u64;
        let pieces = (total.div_ceil(piece_len)).max(1) as usize;
        let mut info: Vec<u8> = b"d".to_vec();
        if files.len() == 1 && files[0].0.len() == 1 {
            info.extend(format!("6:lengthi{}e", files[0].1).as_bytes());
        } else {
            info.extend(b"5:filesl");
            for (path, len) in files {
                info.extend(format!("d6:lengthi{len}e4:pathl").as_bytes());
                for part in *path {
                    info.extend(format!("{}:{part}", part.len()).as_bytes());
                }
                info.extend(b"ee");
            }
            info.extend(b"e");
        }
        info.extend(format!("4:name{}:{name}", name.len()).as_bytes());
        info.extend(format!("12:piece lengthi{piece_len}e").as_bytes());
        info.extend(format!("6:pieces{}:", pieces * 20).as_bytes());
        info.extend(vec![0xABu8; pieces * 20]);
        info.extend(b"e");

        let mut out: Vec<u8> = b"d".to_vec();
        if !announce.is_empty() {
            out.extend(format!("8:announce{}:{announce}", announce.len()).as_bytes());
        }
        out.extend(b"4:info");
        out.extend(info);
        out.extend(b"e");
        out
    }

    fn single() -> TorrentSummary {
        parse_torrent(&make_torrent("a.txt", &[(&["a.txt"], 5)], "http://127.0.0.1:1/announce")).unwrap()
    }

    fn multi() -> TorrentSummary {
        parse_torrent(&make_torrent(
            "Pack",
            &[(&["docs", "readme.txt"], 7), (&["data", "x.bin"], 20_000)],
            "",
        ))
        .unwrap()
    }

    #[test]
    fn single_file_torrent_is_described() {
        let s = single();
        assert!(is_hex_hash(&s.info_hash), "{}", s.info_hash);
        assert_eq!(s.name, "a.txt");
        assert_eq!(s.entries, 1);
        assert_eq!(s.total_bytes, 5);
        assert_eq!(s.files.len(), 1);
        assert_eq!(s.files[0].path, "a.txt");
        assert_eq!(s.files[0].index, 0);
        assert!(!s.private);
    }

    #[test]
    fn multi_file_torrent_is_described() {
        let s = multi();
        assert_eq!(s.name, "Pack");
        assert_eq!(s.entries, 2);
        assert_eq!(s.total_bytes, 20_007);
        let paths: Vec<_> = s.files.iter().map(|f| (f.index, f.path.as_str(), f.size)).collect();
        assert_eq!(paths, vec![(0, "docs/readme.txt", 7), (1, "data/x.bin", 20_000)]);
    }

    #[test]
    fn same_content_gives_the_same_hash_and_different_content_does_not() {
        let a = parse_torrent(&make_torrent("a.txt", &[(&["a.txt"], 5)], "")).unwrap();
        let b = parse_torrent(&make_torrent("a.txt", &[(&["a.txt"], 5)], "http://x.test/a")).unwrap();
        let c = parse_torrent(&make_torrent("b.txt", &[(&["b.txt"], 5)], "")).unwrap();
        assert_eq!(a.info_hash, b.info_hash, "trackers are not part of the identity");
        assert_ne!(a.info_hash, c.info_hash);
    }

    #[test]
    fn things_that_are_not_torrents_are_rejected_politely() {
        for junk in [&b""[..], b"hello", b"<html><body>Please log in</body></html>", b"d4:infod4:name1:aee"] {
            let e = parse_torrent(junk).unwrap_err();
            assert!(!e.is_empty());
        }
    }

    #[test]
    fn magnet_links_are_parsed() {
        let h = "0123456789abcdef0123456789abcdef01234567";
        let m = parse_magnet(&format!(
            "magnet:?xt=urn:btih:{h}&dn=My+Movie&tr=http%3A%2F%2Ftracker.test%2Fannounce&tr=udp%3A%2F%2Fx.test%3A1%2Fa"
        ))
        .unwrap();
        assert_eq!(m.info_hash, h);
        assert_eq!(m.name.as_deref(), Some("My Movie"));
        assert_eq!(m.trackers.len(), 2);
        assert!(parse_magnet(&format!("MAGNET:?xt=urn:btih:{}", h.to_uppercase())).is_ok());
        assert!(parse_magnet("magnet:?dn=nothing").is_err());
        assert!(parse_magnet("https://example.com").is_err());
        assert!(parse_magnet("magnet:?xt=urn:btih:zzzz").is_err());
        assert!(parse_magnet("magnet:?xt=urn:btmh:1220aaaa").is_err());
    }

    #[test]
    fn a_torrent_file_can_be_turned_into_a_magnet_and_back() {
        let s = multi();
        let url = canonical_magnet(&s.info_hash, "Pack & more #1");
        let m = parse_magnet(&url).unwrap();
        assert_eq!(m.info_hash, s.info_hash);
        assert_eq!(m.name.as_deref(), Some("Pack & more #1"));
    }

    #[test]
    fn file_selection_is_validated() {
        let s = multi();
        assert_eq!(only_files_for(&[], &s), None);
        assert_eq!(only_files_for(&[0, 1], &s), None, "everything picked = no filter");
        assert_eq!(only_files_for(&[1], &s), Some(vec![1]));
        assert_eq!(only_files_for(&[1, 1, 99], &s), Some(vec![1]));
        assert_eq!(only_files_for(&[99], &s), None, "nothing valid = everything");
        assert_eq!(selected_bytes(&[], &s), 20_007);
        assert_eq!(selected_bytes(&[0], &s), 7);
        assert_eq!(selected_bytes(&[1], &s), 20_000);
    }

    #[test]
    fn single_files_go_straight_into_the_folder() {
        let s = single();
        let base = Path::new("C:/dl");
        let l = plan_layout(&s, base, &|_| false);
        assert_eq!(l.output_folder, base);
        assert_eq!(l.save_path, base.join("a.txt"));
        assert_eq!(output_folder_for(&s, &l.save_path), l.output_folder);
    }

    #[test]
    fn several_files_get_their_own_folder() {
        let s = multi();
        let base = Path::new("C:/dl");
        let l = plan_layout(&s, base, &|_| false);
        assert_eq!(l.output_folder, base.join("Pack"));
        assert_eq!(l.save_path, base.join("Pack"));
        assert_eq!(output_folder_for(&s, &l.save_path), l.output_folder);
    }

    #[test]
    fn a_name_clash_never_overwrites_anything() {
        let base = Path::new("C:/dl");
        // multi-file: "Pack" and "Pack (1)" are taken
        let s = multi();
        let taken = |p: &Path| p == base.join("Pack") || p == base.join("Pack (1)");
        let l = plan_layout(&s, base, &taken);
        assert_eq!(l.save_path, base.join("Pack (2)"));
        assert_eq!(l.output_folder, base.join("Pack (2)"));

        // single file: the file exists, so it goes into a folder of its own
        let s = single();
        let taken = |p: &Path| p == base.join("a.txt");
        let l = plan_layout(&s, base, &taken);
        assert_eq!(l.output_folder, base.join("a"));
        assert_eq!(l.save_path, base.join("a").join("a.txt"));
        assert_eq!(output_folder_for(&s, &l.save_path), l.output_folder);

        // …and when that folder is taken as well, the counter kicks in
        let taken = |p: &Path| p == base.join("a.txt") || p == base.join("a");
        let l = plan_layout(&s, base, &taken);
        assert_eq!(l.output_folder, base.join("a (1)"));
        assert_eq!(l.save_path, base.join("a (1)").join("a.txt"));
        assert_eq!(output_folder_for(&s, &l.save_path), l.output_folder);
    }

    #[test]
    fn dots_in_a_folder_name_do_not_confuse_the_counter() {
        let s = parse_torrent(&make_torrent(
            "Some.Show.S01.1080p",
            &[(&["e1.mkv"], 10), (&["e2.mkv"], 10)],
            "",
        ))
        .unwrap();
        let base = Path::new("C:/dl");
        let l = plan_layout(&s, base, &|p| p == base.join("Some.Show.S01.1080p"));
        assert_eq!(l.save_path, base.join("Some.Show.S01.1080p (1)"));
    }

    #[test]
    fn hostile_names_are_made_safe() {
        let s = parse_torrent(&make_torrent(
            "CON:evil?",
            &[(&["a.txt"], 1), (&["b.txt"], 1)],
            "",
        ))
        .unwrap();
        let l = plan_layout(&s, Path::new("C:/dl"), &|_| false);
        let name = l.save_path.file_name().unwrap().to_string_lossy().into_owned();
        assert!(!name.contains(':') && !name.contains('?'), "{name}");
        assert_eq!(l.save_path.parent().unwrap(), Path::new("C:/dl"));
    }

    #[test]
    fn deleting_a_torrent_removes_only_its_own_files() {
        let tmp = std::env::temp_dir().join(format!("4rt-torrent-test-{}", uuid::Uuid::new_v4()));
        let root = tmp.join("Pack");
        std::fs::create_dir_all(root.join("docs")).unwrap();
        std::fs::create_dir_all(root.join("data")).unwrap();
        std::fs::write(root.join("docs").join("readme.txt"), b"x").unwrap();
        std::fs::write(root.join("data").join("x.bin"), b"y").unwrap();
        std::fs::write(root.join("mine.txt"), b"keep me").unwrap();

        let s = multi();
        delete_files(&root, &s, true);
        assert!(!root.join("docs").exists(), "empty folders are cleaned up");
        assert!(!root.join("data").exists());
        assert!(root.join("mine.txt").exists(), "files that are not part of the torrent stay");
        assert!(root.exists(), "a folder that still has a user's file stays");

        std::fs::remove_file(root.join("mine.txt")).unwrap();
        delete_files(&root, &s, true);
        assert!(!root.exists(), "an empty torrent folder is removed");
        assert!(tmp.exists(), "never the download folder itself");
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn fragments_of_unwanted_files_are_cleaned_up_but_real_files_are_not() {
        let tmp = std::env::temp_dir().join(format!("4rt-torrent-test-{}", uuid::Uuid::new_v4()));
        let root = tmp.join("Pack");
        std::fs::create_dir_all(root.join("docs")).unwrap();
        std::fs::create_dir_all(root.join("data")).unwrap();
        let s = multi(); // 0: docs/readme.txt (7 bytes), 1: data/x.bin (20000 bytes)
        std::fs::write(root.join("data").join("x.bin"), vec![1u8; 20_000]).unwrap();

        // only x.bin was wanted; 3 bytes of readme.txt came along inside a shared piece
        std::fs::write(root.join("docs").join("readme.txt"), b"abc").unwrap();
        remove_unwanted_fragments(&root, &s, &[1]);
        assert!(!root.join("docs").exists(), "the fragment and its empty folder are gone");
        assert_eq!(std::fs::metadata(root.join("data").join("x.bin")).unwrap().len(), 20_000);

        // an unwanted file that is complete stays (it was there before, or fits inside the pieces)
        std::fs::create_dir_all(root.join("docs")).unwrap();
        std::fs::write(root.join("docs").join("readme.txt"), b"1234567").unwrap();
        remove_unwanted_fragments(&root, &s, &[1]);
        assert!(root.join("docs").join("readme.txt").exists());

        // a file the user put there that is bigger than the torrent's own is never touched
        std::fs::write(root.join("docs").join("readme.txt"), b"much longer than seven").unwrap();
        remove_unwanted_fragments(&root, &s, &[1]);
        assert!(root.join("docs").join("readme.txt").exists());

        // everything wanted (empty or full selection): nothing is removed
        std::fs::write(root.join("docs").join("readme.txt"), b"abc").unwrap();
        remove_unwanted_fragments(&root, &s, &[]);
        remove_unwanted_fragments(&root, &s, &[0, 1]);
        assert!(root.join("docs").join("readme.txt").exists());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn deleting_a_single_file_never_touches_the_download_folder() {
        let tmp = std::env::temp_dir().join(format!("4rt-torrent-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(tmp.join("a.txt"), b"hello").unwrap();
        delete_files(&tmp, &single(), false);
        assert!(!tmp.join("a.txt").exists());
        assert!(tmp.exists());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn stats_are_translated() {
        let mut stats = TorrentStats {
            state: TorrentStatsState::Live,
            file_progress: vec![],
            error: None,
            progress_bytes: 50,
            uploaded_bytes: 7,
            total_bytes: 100,
            finished: false,
            live: None,
        };
        let p = progress_of(&stats);
        assert_eq!((p.done, p.total, p.uploaded), (50, 100, 7));
        assert_eq!(p.phase, Phase::Running);
        assert!(!p.finished);
        assert_eq!(note_for(&p), "Looking for peers…");

        stats.finished = true;
        stats.progress_bytes = 100;
        assert!(progress_of(&stats).finished);

        stats.state = TorrentStatsState::Initializing { paused: false };
        stats.finished = false;
        stats.progress_bytes = 25;
        let p = progress_of(&stats);
        assert_eq!(p.phase, Phase::Checking);
        assert_eq!(note_for(&p), "Checking files 25%");

        stats.state = TorrentStatsState::Error;
        stats.error = Some("boom".into());
        assert_eq!(progress_of(&stats).phase, Phase::Failed("boom".into()));
    }

    #[test]
    fn only_socks5_proxies_are_used_for_peers() {
        assert_eq!(socks_proxy("socks5://127.0.0.1:9050"), "socks5://127.0.0.1:9050");
        assert_eq!(socks_proxy("SOCKS5h://u:p@host:1080"), "socks5://u:p@host:1080");
        assert_eq!(socks_proxy("http://proxy:8080"), "");
        assert_eq!(socks_proxy(""), "");
    }

    #[test]
    fn speed_limit_conversion() {
        let mut s = Settings::default();
        assert_eq!(limit_bps(&s), None);
        s.speed_limit_kbps = 500;
        assert_eq!(limit_bps(&s).map(|n| n.get()), Some(512_000));
        s.speed_limit_kbps = 10_000_000;
        assert_eq!(limit_bps(&s).map(|n| n.get()), Some(u32::MAX));
    }
}
