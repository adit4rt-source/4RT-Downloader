/* 4RT — a stand-in backend for the browser preview (no Tauri around).
   It is skipped completely inside the real app. */
(function () {
  "use strict";
  if (window.__TAURI__ && window.__TAURI__.core) return;

  const RT = (window.RT = window.RT || {});
  const U = RT.util;
  const MB = 1024 * 1024;
  const now = () => Math.floor(Date.now() / 1000);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  const settings = {
    download_dir: "C:\\Users\\You\\Downloads",
    max_connections: 8,
    max_concurrent_downloads: 3,
    speed_limit_kbps: 0,
    theme: "dark",
    clipboard_watch: false,
    bridge_port: 17890,
    ytdlp_quality: "1080",
    auto_categorize: true,
    close_to_tray: true,
    show_start_dialog: true,
    show_progress_window: true,
    show_complete_dialog: true,
    schedule_enabled: false,
    schedule_start: "02:00",
    schedule_stop: "07:00",
    schedule_days: 127,
    layout: 1,
    notify_on_complete: true,
    launch_at_startup: false,
    auto_retries: 3,
    proxy: "",
  };

  let counter = 100;
  function make(over) {
    counter += 1;
    return Object.assign(
      {
        id: `demo-${counter}`,
        url: "",
        final_url: "",
        filename: "",
        save_dir: settings.download_dir,
        save_path: "",
        total_bytes: null,
        downloaded_bytes: 0,
        speed_bps: 0,
        eta_seconds: null,
        connections: 8,
        active_connections: 0,
        supports_ranges: true,
        is_media: false,
        source_label: "HTTP",
        media_options: { mode: "auto", quality: "1080", video_format: "mp4", audio_format: "mp3", audio_bitrate: "192", subtitles: false, playlist: false },
        status: "queued",
        error: null,
        headers: {},
        blocks: [],
        created_at: now() - counter,
        completed_at: null,
        speed_history: [],
        category: "other",
        auto_dir: false,
        custom_name: false,
        seq: counter,
        retries: 0,
        retry_after: 0,
        active_ms: 0,
        is_torrent: false,
        info_hash: "",
        peers: 0,
        seeds: 0,
        upload_bps: 0,
        uploaded_bytes: 0,
        file_count: 0,
        torrent_files: [],
        note: "",
      },
      over
    );
  }

  function blocksFor(total, done, n) {
    const size = Math.floor(total / n);
    const out = [];
    for (let i = 0; i < n; i++) {
      const start = i * size;
      const end = i === n - 1 ? total - 1 : start + size - 1;
      const len = end - start + 1;
      const have = Math.min(len, Math.max(0, Math.round(done / n + (i % 3) * 0.04 * len - 0.04 * len)));
      out.push({ id: i, start, end, cursor: start + have, done: have >= len });
    }
    return out;
  }

  const hist = (peak) => Array.from({ length: 40 }, (_, i) => Math.round(peak * (0.55 + 0.4 * Math.sin(i / 4) + 0.05 * Math.random())));

  const items = [
    make({
      filename: "ubuntu-24.04-desktop-amd64.iso", url: "https://releases.ubuntu.com/24.04/ubuntu-24.04-desktop-amd64.iso", final_url: "https://releases.ubuntu.com/24.04/ubuntu-24.04-desktop-amd64.iso",
      save_path: "C:\\Users\\You\\Downloads\\ubuntu-24.04-desktop-amd64.iso", total_bytes: 4200 * MB, downloaded_bytes: 1860 * MB, speed_bps: 11.4 * MB, eta_seconds: 205,
      status: "downloading", category: "compressed", active_connections: 8, speed_history: hist(11 * MB),
    }),
    make({
      filename: "Lo-fi beats to relax.mp4", url: "https://www.youtube.com/watch?v=jfKfPfyJRdk", save_path: "C:\\Users\\You\\Downloads\\Lo-fi beats to relax.mp4", total_bytes: 380 * MB,
      downloaded_bytes: 236 * MB, speed_bps: 5.2 * MB, eta_seconds: 28, status: "downloading", is_media: true, source_label: "YouTube", category: "video", speed_history: hist(5 * MB),
    }),
    make({
      filename: "Big Buck Bunny", url: "magnet:?xt=urn:btih:dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c&dn=Big+Buck+Bunny", save_path: "C:\\Users\\You\\Downloads\\Big Buck Bunny", save_dir: "C:\\Users\\You\\Downloads",
      total_bytes: 692 * MB, downloaded_bytes: 301 * MB, speed_bps: 3.4 * MB, upload_bps: 220 * 1024, eta_seconds: 118, status: "downloading", is_torrent: true, source_label: "Torrent",
      info_hash: "dd8255ecdc7ca55fb0bbf81323d87062db1f6d1c", peers: 24, seeds: 9, file_count: 4, uploaded_bytes: 38 * MB, category: "video", speed_history: hist(3.4 * MB),
    }),
    make({
      filename: "Night Drive.mp3", url: "https://soundcloud.com/artist/night-drive", save_path: "C:\\Users\\You\\Downloads\\Night Drive.mp3", total_bytes: 9 * MB, downloaded_bytes: 9 * MB,
      status: "completed", is_media: true, source_label: "SoundCloud", category: "music", completed_at: now() - 900, active_ms: 6000, media_options: { mode: "audio", quality: "best", video_format: "mp4", audio_format: "mp3", audio_bitrate: "192", subtitles: false, playlist: false },
    }),
    make({
      filename: "annual-report-2025.pdf", url: "https://example.com/files/annual-report-2025.pdf", save_path: "C:\\Users\\You\\Downloads\\annual-report-2025.pdf", total_bytes: 18 * MB, downloaded_bytes: 18 * MB,
      status: "completed", category: "documents", completed_at: now() - 4000, active_ms: 3200,
    }),
    make({
      filename: "Open Source Pack", url: "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Open+Source+Pack", save_path: "C:\\Users\\You\\Downloads\\Open Source Pack", total_bytes: 1500 * MB,
      downloaded_bytes: 420 * MB, status: "paused", is_torrent: true, source_label: "Torrent", info_hash: "0123456789abcdef0123456789abcdef01234567", file_count: 12, category: "other",
    }),
    make({
      filename: "old-installer.zip", url: "https://example.com/missing/old-installer.zip", save_path: "C:\\Users\\You\\Downloads\\old-installer.zip", total_bytes: null, status: "error",
      error: "HTTP 404 — the server does not have this file", category: "compressed",
    }),
    make({
      filename: "tutorial-part-2.mp4", url: "https://cdn.example.com/video/tutorial-part-2.mp4", save_path: "C:\\Users\\You\\Downloads\\tutorial-part-2.mp4", total_bytes: 220 * MB, status: "queued", category: "video",
    }),
  ];
  items[0].blocks = blocksFor(items[0].total_bytes, items[0].downloaded_bytes, 8);

  const listeners = {};
  const emit = (name, payload) => (listeners[name] || []).forEach((fn) => fn({ payload }));

  let afterAction = "none";
  function snapshot() {
    const down = items.filter((d) => d.status === "downloading").reduce((s, d) => s + d.speed_bps, 0);
    const up = items.reduce((s, d) => s + (d.status === "downloading" ? d.upload_bps : 0), 0);
    return JSON.parse(
      JSON.stringify({ downloads: items, settings, bridge_port: 17890, total_speed_bps: down, net_down_bps: down + 90 * 1024, net_up_bps: up + 20 * 1024, version: "0.3.0 (preview)", after_action: afterAction, after_countdown: 0 })
    );
  }
  const push = () => emit("4rt:state", snapshot());

  // Make the demo move.
  setInterval(() => {
    for (const d of items) {
      if (d.status === "queued" && d.retries === 0 && items.filter((x) => x.status === "downloading").length < 3) {
        d.status = "downloading";
        d.speed_bps = 2 * MB;
      }
      if (d.status !== "downloading") continue;
      const jitter = 0.85 + Math.random() * 0.3;
      const step = Math.round(d.speed_bps * jitter);
      d.speed_history = d.speed_history.concat(step).slice(-60);
      d.downloaded_bytes = Math.min(d.total_bytes || Infinity, d.downloaded_bytes + step);
      d.active_ms += 1000;
      if (d.total_bytes) d.eta_seconds = Math.max(0, Math.round((d.total_bytes - d.downloaded_bytes) / Math.max(1, d.speed_bps)));
      if (d.blocks.length) d.blocks = blocksFor(d.total_bytes, d.downloaded_bytes, d.blocks.length);
      if (d.total_bytes && d.downloaded_bytes >= d.total_bytes) {
        d.status = "completed";
        d.completed_at = now();
        d.speed_bps = 0;
        d.upload_bps = 0;
        d.peers = 0;
        d.seeds = 0;
        d.blocks = [];
        emit("4rt:done", d);
      }
    }
    push();
  }, 1000);

  // ───────────────────────────── commands ─────────────────────────────

  const find = (id) => items.find((d) => d.id === id);
  const PACK = [
    { index: 0, path: "Big Buck Bunny/bbb_sunflower_1080p_60fps.mp4", size: 690 * MB },
    { index: 1, path: "Big Buck Bunny/Subtitles/en.srt", size: 90 * 1024 },
    { index: 2, path: "Big Buck Bunny/poster.jpg", size: 210 * 1024 },
    { index: 3, path: "Big Buck Bunny/README.txt", size: 2048 },
  ];

  function hashOf(text) {
    let h = 0;
    for (const c of text) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return (h.toString(16).padStart(8, "0") + "9d3f1a7c52b86e04f1d3a97c25b80e46").slice(0, 40);
  }

  const handlers = {
    app_ready: () => null,
    get_state: () => snapshot(),
    get_settings: () => ({ ...settings }),
    check_tools: async () => {
      await wait(250);
      return { ytdlp: "2026.11.05", ffmpeg: "7.1.1" };
    },
    set_after_action: ({ action }) => {
      afterAction = action;
      return snapshot();
    },
    verify_checksum: async () => {
      await wait(400);
      return { algo: "sha256", actual: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", expected: "", matches: null };
    },
    show_progress: () => null,
    save_settings: ({ settings: next }) => {
      Object.assign(settings, next);
      push();
      return { ...settings };
    },
    pick_folder: async () => "C:\\Users\\You\\Videos",
    pick_torrent_file: async () => ({ name: "ubuntu-24.04.torrent", b64: "ZGVtbw==" }),

    probe_url: async ({ url }) => {
      await wait(500);
      if (/unreachable/.test(url)) throw "Network error: could not connect to the server";
      const name = decodeURIComponent((new URL(url).pathname.split("/").filter(Boolean).pop() || "download.bin"));
      const html = /\.html?$|\/page$/.test(url);
      return { final_url: url, filename: name, total_bytes: html ? 48000 : 12.5 * MB, supports_ranges: !html, content_type: html ? "text/html; charset=utf-8" : "application/zip", is_media: false, source_label: U.detectSource(url).label, category: "compressed", is_torrent: /\.torrent$/i.test(url) };
    },
    probe_media: async ({ url }) => {
      await wait(1100);
      if (/unreachable/.test(url)) throw "yt-dlp: unable to extract this page";
      const v = (q, label, mb, ok = true) => ({ kind: "video", label: `MP4 ${label}`, quality: q, est_bytes: ok ? mb * MB : null, available: ok });
      const a = (q, mb) => ({ kind: "audio", label: `MP3 ${q} kbps`, quality: q, est_bytes: mb * MB, available: true });
      return {
        title: "Sunflower — Big Buck Bunny (official trailer)", uploader: "Blender Foundation", duration: 596, thumbnail: null, extractor: U.detectSource(url).label || "Generic",
        heights: [360, 720, 1080], is_playlist: /list=/.test(url),
        presets: [v("360", "360p", 24), v("720", "720p", 71), v("1080", "1080p", 148), v("1440", "1440p", 0, false), v("2160", "2160p", 0, false), v("best", "Best", 148), a("128", 9), a("192", 13), a("320", 22)],
      };
    },
    probe_torrent: async ({ source, torrentB64 }) => {
      if (torrentB64) {
        await wait(400);
        return { info_hash: hashOf("file"), name: "ubuntu-24.04-desktop", total_bytes: 5.7 * 1024 * MB, files: [{ index: 0, path: "ubuntu-24.04-desktop-amd64.iso", size: 5.7 * 1024 * MB }], private: false, source: "file" };
      }
      if (/bad/.test(source)) {
        await wait(400);
        throw "That is not a valid magnet link (no info-hash found).";
      }
      await wait(/slow/.test(source) ? 7000 : 1500);
      if (/nopeers/.test(source)) throw "No peers answered in time — the torrent may be dead.";
      const total = PACK.reduce((s, f) => s + f.size, 0);
      return { info_hash: hashOf(source), name: U.magnetName(source) || "Big Buck Bunny", total_bytes: total, files: PACK, private: /private/.test(source), source: U.isMagnet(source) ? "magnet" : "url" };
    },
    torrent_details: async ({ id }) => {
      const d = find(id);
      if (!d) throw "Download not found";
      const done = d.downloaded_bytes / (d.total_bytes || 1);
      const files = PACK.map((f, i) => ({ index: f.index, path: f.path, size: f.size, done: Math.round(f.size * (i === 0 ? done : Math.min(1, done * 4))), selected: !(d.torrent_files.length && !d.torrent_files.includes(f.index)) }));
      return { files, peers_live: d.peers, peers_seeds: d.seeds, peers_connecting: 3, peers_queued: 11, peers_seen: 58, private: false, live: d.status === "downloading" };
    },

    add_download: async ({ request: r }) => {
      await wait(150);
      const url = (r.url || "").trim();
      const torrent = !!r.torrent_b64 || U.isTorrentSource(url) || r.force_torrent === true;
      if (!torrent && !U.isHttpUrl(url)) throw "That is not a valid link";
      const dup = items.find((d) => d.url === url && d.status !== "completed" && url);
      if (dup) throw `Already in your list: ${dup.filename}`;
      let item;
      if (torrent) {
        const picked = r.torrent_files && r.torrent_files.length ? r.torrent_files : [];
        const files = picked.length ? PACK.filter((f) => picked.includes(f.index)) : PACK;
        item = make({
          url: r.torrent_b64 ? `magnet:?xt=urn:btih:${hashOf("file")}` : url, filename: U.magnetName(url) || (r.torrent_b64 ? "ubuntu-24.04-desktop" : "Big Buck Bunny"), is_torrent: true, source_label: "Torrent",
          info_hash: hashOf(url || "file"), file_count: PACK.length, torrent_files: picked, total_bytes: files.reduce((s, f) => s + f.size, 0), status: r.start_paused ? "paused" : "queued", note: "Fetching metadata…", category: "other",
        });
      } else {
        const d = U.detectSource(url);
        const media = r.force_media === undefined || r.force_media === null ? d.isMedia : r.force_media;
        const name = r.filename || decodeURIComponent((new URL(url).pathname.split("/").filter(Boolean).pop() || "download.bin"));
        const mo = Object.assign({ mode: "auto", quality: settings.ytdlp_quality, video_format: "mp4", audio_format: "mp3", audio_bitrate: "192" }, r.media_options || {});
        if (media && d.audioFirst) mo.mode = "audio";
        item = make({ url, final_url: url, filename: media ? `${name.replace(/\.[a-z0-9]{1,4}$/i, "") || "media"}.${mo.mode === "audio" ? mo.audio_format : mo.video_format}` : name, is_media: media, source_label: d.label, media_options: mo, total_bytes: media ? null : 12.5 * MB, status: r.start_paused ? "paused" : "queued", category: media ? (mo.mode === "audio" ? "music" : "video") : "compressed" });
      }
      item.save_path = `${item.save_dir}\\${item.filename}`;
      items.push(item);
      push();
      return JSON.parse(JSON.stringify(item));
    },
    pause_many: ({ ids }) => {
      ids.forEach((id) => {
        const d = find(id);
        if (d && ["queued", "downloading", "probing"].includes(d.status)) Object.assign(d, { status: "paused", speed_bps: 0, upload_bps: 0, peers: 0, seeds: 0, eta_seconds: null });
      });
      push();
    },
    resume_many: ({ ids }) => {
      ids.forEach((id) => {
        const d = find(id);
        if (d && ["paused", "error"].includes(d.status)) Object.assign(d, { status: "queued", error: null, retries: 0 });
      });
      push();
    },
    pause_all: () => handlers.pause_many({ ids: items.map((d) => d.id) }),
    resume_all: () => handlers.resume_many({ ids: items.map((d) => d.id) }),
    remove_many: ({ ids }) => {
      for (const id of ids) {
        const i = items.findIndex((d) => d.id === id);
        if (i >= 0) items.splice(i, 1);
      }
      push();
    },
    redownload: ({ id }) => {
      const d = find(id);
      if (!d) throw "Download not found";
      Object.assign(d, { status: "queued", downloaded_bytes: 0, completed_at: null, error: null, speed_history: [] });
      push();
    },
    clear_completed: () => {
      for (let i = items.length - 1; i >= 0; i--) if (items[i].status === "completed") items.splice(i, 1);
      push();
    },
    open_download: () => null,
    reveal_download: () => null,
    open_downloads_folder: () => null,
    quit_app: () => null,
  };

  RT.mock = {
    invoke: async (cmd, args) => {
      const h = handlers[cmd];
      if (!h) throw `Preview: the command "${cmd}" is not available here`;
      return h(args || {});
    },
    listen: async (name, fn) => {
      (listeners[name] = listeners[name] || []).push(fn);
      return () => (listeners[name] = listeners[name].filter((f) => f !== fn));
    },
    items,
    emit,
  };
})();
