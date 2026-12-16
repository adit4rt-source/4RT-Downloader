//! Real downloads between two torrent sessions on 127.0.0.1 (no internet involved):
//! a seeder that serves generated data and our own [`TorrentHub`] as the downloader.

use super::*;
use librqbit::spawn_utils::BlockingSpawner;
use librqbit::{create_torrent, CreateTorrentOptions};
use std::time::Instant;

fn temp(label: &str) -> PathBuf {
    let p = std::env::temp_dir().join(format!("4rt-swarm-{label}-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&p).unwrap();
    p
}

/// Deterministic noise: different seeds give different files, nothing is compressible.
fn noise(len: usize, seed: u64) -> Vec<u8> {
    let mut x = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
    (0..len)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            (x >> 24) as u8
        })
        .collect()
}

struct Seeder {
    session: Arc<Session>,
    addr: SocketAddr,
}

/// Serves `content` (a file or a folder) whose data lives under `output_folder`.
async fn seed(content: &Path, output_folder: &Path) -> (Seeder, Bytes) {
    let created = create_torrent(
        content,
        CreateTorrentOptions {
            piece_length: Some(32 * 1024),
            ..Default::default()
        },
        &BlockingSpawner::new(1),
    )
    .await
    .expect("create torrent");
    let bytes = created.as_bytes().expect("torrent bytes");

    let session = Session::new_with_opts(
        temp("seeder-session"),
        SessionOptions {
            dht: None,
            ipv4_only: true,
            disable_local_service_discovery: true,
            listen: Some(ListenerOptions {
                mode: ListenerMode::TcpOnly,
                listen_addr: (Ipv4Addr::LOCALHOST, 0).into(),
                ..Default::default()
            }),
            ..Default::default()
        },
    )
    .await
    .expect("seeder session");
    let handle = session
        .add_torrent(
            AddTorrent::from_bytes(bytes.clone()),
            Some(AddTorrentOptions {
                overwrite: true,
                output_folder: Some(output_folder.to_string_lossy().into_owned()),
                ..Default::default()
            }),
        )
        .await
        .expect("seed torrent")
        .into_handle()
        .expect("handle");
    for _ in 0..300 {
        let st = handle.stats();
        assert!(!matches!(st.state, TorrentStatsState::Error), "{:?}", st.error);
        if matches!(st.state, TorrentStatsState::Live) && st.finished {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let addr = session.listen_addr().expect("seeder address");
    (Seeder { session, addr }, bytes)
}

fn hub(data: &Path) -> TorrentHub {
    let mut h = TorrentHub::new(data);
    h.loopback = true;
    h
}

fn settings_for(dir: &Path) -> Settings {
    Settings {
        download_dir: dir.to_string_lossy().into_owned(),
        ..Default::default()
    }
}

async fn wait_finished(h: &Arc<ManagedTorrent>, secs: u64) -> TorrentStats {
    let end = Instant::now() + Duration::from_secs(secs);
    loop {
        let st = h.stats();
        assert!(
            !matches!(st.state, TorrentStatsState::Error),
            "torrent failed: {:?}",
            st.error
        );
        if st.finished && matches!(st.state, TorrentStatsState::Live | TorrentStatsState::Paused) {
            return st;
        }
        assert!(
            Instant::now() < end,
            "timed out at {}/{} bytes",
            st.progress_bytes,
            st.total_bytes
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// `<root>/Pack/{a.bin, sub/b.bin, c.txt}` with known contents.
fn make_pack(root: &Path) -> PathBuf {
    let pack = root.join("Pack");
    std::fs::create_dir_all(pack.join("sub")).unwrap();
    std::fs::write(pack.join("a.bin"), noise(300_000, 1)).unwrap();
    std::fs::write(pack.join("sub").join("b.bin"), noise(123_457, 2)).unwrap();
    std::fs::write(pack.join("c.txt"), b"hello torrent").unwrap();
    pack
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_multi_file_torrent_downloads_completely_and_correctly() {
    let src = temp("src");
    let pack = make_pack(&src);
    let (seeder, bytes) = seed(&pack, &pack).await;
    let summary = parse_torrent(&bytes).unwrap();
    assert_eq!(summary.name, "Pack");
    assert_eq!(summary.files.len(), 3);

    let dl = temp("dl");
    let data = temp("data");
    let hub = hub(&data);
    hub.save_bytes(&summary.info_hash, &bytes);
    let layout = plan_layout(&summary, &dl, &|p| p.exists());
    let handle = hub
        .start(&settings_for(&dl), bytes.clone(), &summary.info_hash, &layout.output_folder, None, vec![seeder.addr], vec![])
        .await
        .expect("start");
    let st = wait_finished(&handle, 60).await;
    assert_eq!(st.total_bytes, 300_000 + 123_457 + 13);

    let out = &layout.save_path;
    assert_eq!(std::fs::read(out.join("a.bin")).unwrap(), noise(300_000, 1));
    assert_eq!(std::fs::read(out.join("sub").join("b.bin")).unwrap(), noise(123_457, 2));
    assert_eq!(std::fs::read(out.join("c.txt")).unwrap(), b"hello torrent");

    // Finished torrents leave the engine, the files stay.
    hub.drop_torrent(&summary.info_hash, false).await.unwrap();
    assert!(hub.handle(&summary.info_hash).is_none());
    assert!(out.join("a.bin").exists());
    hub.stop().await;

    // A new engine (after a restart) finds the saved .torrent on disk, verifies the files that
    // are already there and is finished at once — and "delete files" really removes them.
    let hub2 = hub_again(&data);
    let saved = hub2.saved_bytes(&summary.info_hash).expect("the .torrent was kept on disk");
    assert_eq!(parse_torrent(&saved).unwrap().info_hash, summary.info_hash);
    let handle = hub2
        .start(&settings_for(&dl), saved, &summary.info_hash, out, None, vec![], vec![])
        .await
        .expect("start again");
    wait_finished(&handle, 30).await;
    hub2.drop_torrent(&summary.info_hash, true).await.unwrap();
    assert!(!out.join("a.bin").exists());
    assert!(!out.join("sub").join("b.bin").exists());
    hub2.forget_saved(&summary.info_hash);
    assert!(hub2.saved_bytes(&summary.info_hash).is_none());

    seeder.session.stop().await;
    hub2.stop().await;
}

fn hub_again(data: &Path) -> TorrentHub {
    hub(data)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_the_selected_files_are_downloaded() {
    let src = temp("src");
    let pack = make_pack(&src);
    let (seeder, bytes) = seed(&pack, &pack).await;
    let summary = parse_torrent(&bytes).unwrap();
    let b_index = summary.files.iter().find(|f| f.path == "sub/b.bin").unwrap().index;

    let dl = temp("dl");
    let hub = hub(&temp("data"));
    let layout = plan_layout(&summary, &dl, &|p| p.exists());
    let only = only_files_for(&[b_index], &summary);
    assert_eq!(only, Some(vec![b_index]));
    let handle = hub
        .start(&settings_for(&dl), bytes, &summary.info_hash, &layout.output_folder, only, vec![seeder.addr], vec![])
        .await
        .expect("start");
    let st = wait_finished(&handle, 60).await;
    // Pieces are fetched whole, so the count may include a few KiB of a neighbouring file —
    // but never a whole extra file.
    assert!(
        (123_457..123_457 + 2 * 32 * 1024).contains(&st.total_bytes),
        "progress is counted for the picked files only, got {}",
        st.total_bytes
    );

    let out = &layout.save_path;
    assert_eq!(std::fs::read(out.join("sub").join("b.bin")).unwrap(), noise(123_457, 2));
    let a_ok = std::fs::read(out.join("a.bin")).map(|d| d == noise(300_000, 1)).unwrap_or(false);
    assert!(!a_ok, "a file that was not picked must not be downloaded");

    seeder.session.stop().await;
    hub.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn pause_resume_and_a_restart_never_lose_data() {
    let src = temp("src");
    let file = src.join("big.bin");
    std::fs::write(&file, noise(1_200_000, 7)).unwrap();
    let (seeder, bytes) = seed(&file, &src).await;
    // Slow seeder: the download takes several seconds, so there is time to interfere.
    seeder.session.ratelimits.set_upload_bps(std::num::NonZeroU32::new(300_000));
    let summary = parse_torrent(&bytes).unwrap();
    assert_eq!(summary.entries, 1);

    let dl = temp("dl");
    let data = temp("data");
    let layout = plan_layout(&summary, &dl, &|p| p.exists());
    assert_eq!(layout.save_path, dl.join("big.bin"));

    let hub1 = hub(&data);
    let handle = hub1
        .start(&settings_for(&dl), bytes.clone(), &summary.info_hash, &layout.output_folder, None, vec![seeder.addr], vec![])
        .await
        .expect("start");

    // Wait until some data arrived, then pause.
    let began = Instant::now();
    loop {
        let st = handle.stats();
        if st.progress_bytes >= 250_000 {
            break;
        }
        assert!(began.elapsed() < Duration::from_secs(40), "no progress: {}", st.progress_bytes);
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    hub1.pause(&summary.info_hash).await;
    tokio::time::sleep(Duration::from_millis(600)).await;
    let paused_at = handle.stats();
    assert!(matches!(paused_at.state, TorrentStatsState::Paused), "{}", paused_at.state);
    assert!(!paused_at.finished);
    tokio::time::sleep(Duration::from_millis(1200)).await;
    assert_eq!(
        handle.stats().progress_bytes,
        paused_at.progress_bytes,
        "nothing is downloaded while paused"
    );

    // Simulates quitting the app: the session goes away, only the files remain.
    hub1.stop().await;
    let partial = std::fs::metadata(dl.join("big.bin")).map(|m| m.len()).unwrap_or(0);
    assert!(partial > 0, "the partial data is on disk");

    // "Restart": a brand-new engine continues from what is on disk.
    let hub2 = hub(&data);
    let handle = hub2
        .start(&settings_for(&dl), bytes, &summary.info_hash, &layout.output_folder, None, vec![seeder.addr], vec![])
        .await
        .expect("restart");
    let st = wait_finished(&handle, 90).await;
    assert_eq!(st.total_bytes, 1_200_000);
    assert_eq!(std::fs::read(dl.join("big.bin")).unwrap(), noise(1_200_000, 7));

    seeder.session.stop().await;
    hub2.stop().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_magnet_link_resolves_its_metadata_from_peers() {
    let src = temp("src");
    let pack = make_pack(&src);
    let (seeder, bytes) = seed(&pack, &pack).await;
    let summary = parse_torrent(&bytes).unwrap();

    let hub = hub(&temp("data"));
    hub.dev_peers.lock().unwrap().push(seeder.addr);
    let magnet = canonical_magnet(&summary.info_hash, "whatever");
    let fetched = hub
        .fetch_magnet(&settings_for(&temp("dl")), &magnet, Duration::from_secs(30))
        .await
        .expect("metadata");
    let got = parse_torrent(&fetched.bytes).unwrap();
    assert_eq!(got.info_hash, summary.info_hash);
    assert_eq!(got.name, "Pack");
    assert_eq!(got.files.len(), 3);
    assert_eq!(got.total_bytes, summary.total_bytes);

    seeder.session.stop().await;
    hub.stop().await;
}

/// Not a test: a loopback seeder for the end-to-end script that drives the real app.
///
/// `SEED_CONTENT` is a file or folder, `SEED_OUTPUT` the folder the data lives in,
/// `SEED_TORRENT_OUT` where to write the `.torrent`, `SEED_UPLOAD_BPS` an optional speed cap.
/// It prints `SEEDER_READY …` and serves until the process is stopped.
/// Run: `cargo test --lib dev_seeder -- --ignored --nocapture`
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "helper for the end-to-end script, never ends on its own"]
async fn dev_seeder() {
    let content = PathBuf::from(std::env::var("SEED_CONTENT").expect("SEED_CONTENT"));
    let output = PathBuf::from(std::env::var("SEED_OUTPUT").expect("SEED_OUTPUT"));
    let torrent_out = PathBuf::from(std::env::var("SEED_TORRENT_OUT").expect("SEED_TORRENT_OUT"));
    let (seeder, bytes) = seed(&content, &output).await;
    if let Some(bps) = std::env::var("SEED_UPLOAD_BPS").ok().and_then(|v| v.parse::<u32>().ok()) {
        seeder.session.ratelimits.set_upload_bps(std::num::NonZeroU32::new(bps));
    }
    std::fs::write(&torrent_out, &bytes).expect("write .torrent");
    let summary = parse_torrent(&bytes).unwrap();
    println!(
        "SEEDER_READY addr={} hash={} torrent={}",
        seeder.addr,
        summary.info_hash,
        torrent_out.display()
    );
    use std::io::Write;
    let _ = std::io::stdout().flush();
    tokio::time::sleep(Duration::from_secs(60 * 30)).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_magnet_link_without_any_peer_source_fails_clearly() {
    let hub = hub(&temp("data"));
    let magnet = canonical_magnet("0123456789abcdef0123456789abcdef01234567", "ghost");
    let err = hub
        .fetch_magnet(&settings_for(&temp("dl")), &magnet, Duration::from_secs(5))
        .await
        .err()
        .expect("must fail");
    assert!(err.contains("no trackers") || err.contains("Timed out"), "{err}");
    hub.stop().await;
}
