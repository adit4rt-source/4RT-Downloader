/* 4RT — pure helpers (no DOM access, so they can be unit-tested in Node). */
(function (root) {
  "use strict";

  const U = {};

  // ───────────────────────────── formatting ─────────────────────────────

  U.formatBytes = function (bytes, unknown) {
    if (bytes == null || Number.isNaN(bytes)) return unknown === undefined ? "Unknown" : unknown;
    if (bytes < 1024) return `${Math.max(0, Math.floor(bytes))} B`;
    const units = ["KB", "MB", "GB", "TB"];
    let val = bytes / 1024;
    let u = 0;
    while (val >= 1024 && u < units.length - 1) {
      val /= 1024;
      u += 1;
    }
    return `${val.toFixed(val >= 100 ? 0 : 1)} ${units[u]}`;
  };

  U.formatSpeed = (bps) => `${U.formatBytes(bps || 0)}/s`;

  /** "2h 5m", "4m 12s", "38s"; `--` when unknown. */
  U.formatDuration = function (secs) {
    if (secs == null || !Number.isFinite(secs)) return "--";
    secs = Math.max(0, Math.round(secs));
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = secs % 60;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m ${s}s`;
    return `${s}s`;
  };

  /** Media duration: "3:25" or "1:02:03". */
  U.formatClock = function (secs) {
    if (secs == null || !Number.isFinite(secs)) return "--";
    secs = Math.max(0, Math.round(secs));
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    const s = secs % 60;
    const two = (n) => String(n).padStart(2, "0");
    return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
  };

  /** "Today 14:03", "Yesterday 09:10", "12 Nov 18:45". `secs` is a unix timestamp. */
  U.formatWhen = function (secs, nowMs) {
    if (!secs) return "—";
    const d = new Date(secs * 1000);
    const n = new Date(nowMs == null ? Date.now() : nowMs);
    const hhmm = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    if (d.toDateString() === n.toDateString()) return `Today ${hhmm}`;
    const y = new Date(n);
    y.setDate(n.getDate() - 1);
    if (d.toDateString() === y.toDateString()) return `Yesterday ${hhmm}`;
    const opts = { day: "numeric", month: "short" };
    if (d.getFullYear() !== n.getFullYear()) opts.year = "numeric";
    return `${d.toLocaleDateString([], opts)} ${hhmm}`;
  };

  U.escapeHtml = (s) =>
    String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  U.clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  U.debounce = function (fn, ms) {
    let t = null;
    const wrapped = (...args) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...args), ms);
    };
    wrapped.cancel = () => clearTimeout(t);
    return wrapped;
  };

  U.hostOf = function (raw) {
    try {
      return new URL(raw).hostname;
    } catch {
      return "";
    }
  };

  U.hasExtension = (name) => /\.[A-Za-z0-9]{1,5}$/.test(name || "");

  U.fileExt = function (name) {
    const m = /\.([A-Za-z0-9]{1,5})$/.exec(name || "");
    return m ? m[1].toUpperCase() : "";
  };

  /** Text for the coloured file badge of a row. */
  U.badgeText = function (item) {
    const ext = U.fileExt(item.filename);
    if (ext) return ext;
    if (item.is_torrent) return item.file_count > 1 ? "DIR" : "BT";
    if (item.is_media) {
      const o = item.media_options || {};
      if (o.mode === "audio") return (o.audio_format || "mp3").toUpperCase();
      return o.video_format && o.video_format !== "auto" ? o.video_format.toUpperCase() : "VIDEO";
    }
    return "FILE";
  };

  U.CATEGORIES = ["compressed", "documents", "music", "programs", "video", "images", "other"];

  U.categoryOf = function (item) {
    if (item.category && U.CATEGORIES.includes(item.category)) return item.category;
    return item.is_media ? "video" : "other";
  };

  U.pct = function (item) {
    if (item.status === "completed") return 100;
    if (!item.total_bytes) return 0;
    return Math.min(100, (item.downloaded_bytes / item.total_bytes) * 100);
  };

  U.sizeText = function (item) {
    if (item.total_bytes) return `${U.formatBytes(item.downloaded_bytes)} / ${U.formatBytes(item.total_bytes)}`;
    return item.downloaded_bytes ? U.formatBytes(item.downloaded_bytes) : "Size unknown";
  };

  U.modeTag = function (item) {
    if (item.is_torrent) {
      const n = item.file_count || 0;
      return n > 1 ? `${n} files` : n === 1 ? "1 file" : "BitTorrent";
    }
    if (item.is_media) {
      const o = item.media_options || {};
      if (o.mode === "audio") return `${(o.audio_format || "mp3").toUpperCase()} ${o.audio_bitrate || "192"}k`;
      const fmt = (o.video_format || "mp4").toUpperCase();
      const q = o.quality;
      const tier = q === "2160" ? "4K" : q === "1440" ? "2K" : !q || q === "best" ? "Original" : `${q}p`;
      return `${o.mode === "mute" ? "Muted " : ""}${fmt} ${tier}`;
    }
    if (item.supports_ranges) return `${item.connections}×`;
    return "1×";
  };

  const STATUS_ORDER = { downloading: 0, probing: 1, pausing: 2, queued: 3, paused: 4, error: 5, completed: 6 };
  U.ACTIVE_STATUSES = ["queued", "probing", "downloading", "pausing"];
  U.isActive = (item) => U.ACTIVE_STATUSES.includes(item.status);
  /** Running right now (holds a connection), as opposed to waiting in the queue. */
  U.isRunning = (item) => item.status === "probing" || item.status === "downloading" || item.status === "pausing";
  U.canPause = (item) => item.status === "queued" || item.status === "probing" || item.status === "downloading";
  U.canResume = (item) => item.status === "paused" || item.status === "error";

  U.statusInfo = function (item, nowSecs) {
    const now = nowSecs == null ? Math.floor(Date.now() / 1000) : nowSecs;
    switch (item.status) {
      case "queued":
        if (item.retries > 0 && item.retry_after > now) {
          return { text: `Retrying in ${item.retry_after - now}s`, cls: "retry", hint: item.error || "" };
        }
        if (item.retries > 0) return { text: "Retrying…", cls: "retry", hint: item.error || "" };
        return { text: "Queued", cls: "queued", hint: "" };
      case "probing":
        return { text: "Connecting…", cls: "probing", hint: "" };
      case "downloading":
        return { text: "Downloading", cls: "downloading", hint: "" };
      case "pausing":
        return { text: "Pausing…", cls: "pausing", hint: "" };
      case "paused":
        return { text: "Paused", cls: "paused", hint: "" };
      case "completed":
        return { text: "Completed", cls: "completed", hint: "" };
      case "error":
        return { text: "Failed", cls: "error", hint: item.error || "" };
      default:
        return { text: String(item.status), cls: "queued", hint: "" };
    }
  };

  // ───────────────────────────── view filter / search / sort ─────────────────────────────

  /** `view` is one of: all, active, paused, completed, cat:<name>, src:direct, src:media. */
  U.matchesView = function (item, view) {
    if (!view || view === "all") return true;
    if (view === "active") return U.isActive(item);
    if (view === "paused") return item.status === "paused" || item.status === "error";
    if (view === "completed") return item.status === "completed";
    if (view === "src:direct") return !item.is_media && !item.is_torrent;
    if (view === "src:media") return !!item.is_media;
    if (view === "src:torrent") return !!item.is_torrent;
    if (view.startsWith("cat:")) return U.categoryOf(item) === view.slice(4);
    return true;
  };

  U.matchesSearch = function (item, query) {
    const q = (query || "").trim().toLowerCase();
    if (!q) return true;
    return q
      .split(/\s+/)
      .every(
        (word) =>
          (item.filename || "").toLowerCase().includes(word) ||
          (item.url || "").toLowerCase().includes(word) ||
          (item.source_label || "").toLowerCase().includes(word) ||
          U.categoryOf(item).includes(word)
      );
  };

  U.SORTS = [
    { id: "added-desc", key: "added", dir: "desc", label: "Newest first" },
    { id: "added-asc", key: "added", dir: "asc", label: "Oldest first" },
    { id: "name-asc", key: "name", dir: "asc", label: "Name A–Z" },
    { id: "size-desc", key: "size", dir: "desc", label: "Largest first" },
    { id: "progress-desc", key: "progress", dir: "desc", label: "Most complete" },
    { id: "speed-desc", key: "speed", dir: "desc", label: "Fastest first" },
    { id: "status-asc", key: "status", dir: "asc", label: "By status" },
  ];

  U.sortItems = function (list, sortId) {
    const def = U.SORTS.find((s) => s.id === sortId) || U.SORTS[0];
    const sign = def.dir === "asc" ? 1 : -1;
    const added = (a, b) => (a.created_at || 0) - (b.created_at || 0) || (a.seq || 0) - (b.seq || 0);
    const cmp = {
      added,
      name: (a, b) => (a.filename || "").localeCompare(b.filename || "", undefined, { numeric: true, sensitivity: "base" }),
      size: (a, b) => (a.total_bytes || a.downloaded_bytes || 0) - (b.total_bytes || b.downloaded_bytes || 0),
      progress: (a, b) => U.pct(a) - U.pct(b),
      speed: (a, b) => (a.speed_bps || 0) - (b.speed_bps || 0),
      status: (a, b) => (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9),
    }[def.key];
    // Ties fall back to "newest first" so the order never flickers.
    return list
      .map((item, i) => ({ item, i }))
      .sort((x, y) => sign * cmp(x.item, y.item) || -added(x.item, y.item) || x.i - y.i)
      .map((x) => x.item);
  };

  // ───────────────────────────── links ─────────────────────────────

  // The two tables below mirror `MEDIA_SOURCES` / `FILE_SOURCES` in src-tauri/src/util.rs.
  // (A test compares them, so adding a site means adding one line in each place.)
  U.MEDIA_SOURCES = [
    ["YouTube", ["youtube.com", "youtu.be", "youtube-nocookie.com"]],
    ["TikTok", ["tiktok.com"]],
    ["Instagram", ["instagram.com"]],
    ["X", ["x.com", "twitter.com"]],
    ["Facebook", ["facebook.com", "fb.watch"]],
    ["Reddit", ["reddit.com", "v.redd.it", "redd.it"]],
    ["Twitch", ["twitch.tv"]],
    ["Bilibili", ["bilibili.com", "b23.tv", "bilibili.tv"]],
    ["SoundCloud", ["soundcloud.com", "snd.sc"]],
    ["Vimeo", ["vimeo.com"]],
    ["Pinterest", ["pinterest.com", "pin.it"]],
    ["Threads", ["threads.net", "threads.com"]],
    ["Dailymotion", ["dailymotion.com", "dai.ly"]],
    ["Bluesky", ["bsky.app"]],
    ["Tumblr", ["tumblr.com"]],
    ["Snapchat", ["snapchat.com"]],
    ["Streamable", ["streamable.com"]],
    ["Loom", ["loom.com"]],
    ["Rutube", ["rutube.ru"]],
    ["VK", ["vk.com", "vk.ru", "vkvideo.ru"]],
    ["OK.ru", ["ok.ru"]],
    ["Newgrounds", ["newgrounds.com"]],
    ["Xiaohongshu", ["xiaohongshu.com", "xhslink.com"]],
    ["Odysee", ["odysee.com"]],
    ["Rumble", ["rumble.com"]],
    ["Bandcamp", ["bandcamp.com"]],
    ["Mixcloud", ["mixcloud.com"]],
    ["Niconico", ["nicovideo.jp", "nico.ms"]],
    ["Kick", ["kick.com"]],
    ["TED", ["ted.com"]],
  ];
  U.FILE_SOURCES = [
    ["GitHub", ["github.com", "githubusercontent.com"]],
    ["HuggingFace", ["huggingface.co"]],
    ["Dropbox", ["dropbox.com", "dl.dropboxusercontent.com"]],
    ["Google Drive", ["drive.google.com", "drive.usercontent.google.com"]],
    ["SourceForge", ["sourceforge.net"]],
    ["Archive.org", ["archive.org"]],
  ];
  /** Audio services: the output defaults to audio (like Cobalt does for SoundCloud). */
  U.AUDIO_FIRST = new Set(["SoundCloud", "Bandcamp", "Mixcloud"]);
  /** Short clips: keep the original quality, no picker needed. */
  U.ORIGINAL_QUALITY = new Set([
    "YouTube Shorts", "TikTok", "Instagram", "X", "Reddit", "Pinterest", "Threads", "Bluesky",
    "Tumblr", "Snapchat", "Streamable", "Loom", "Newgrounds", "Xiaohongshu",
  ]);

  U.isMagnet = (s) => /^\s*magnet:\?/i.test(String(s || ""));
  U.isTorrentUrl = function (s) {
    try {
      const u = new URL(String(s).trim());
      return (u.protocol === "http:" || u.protocol === "https:") && u.pathname.toLowerCase().endsWith(".torrent");
    } catch {
      return false;
    }
  };
  U.isTorrentSource = (s) => U.isMagnet(s) || U.isTorrentUrl(s);

  /** `btih` info-hash of a magnet link (lower-case hex or base32), or "". */
  U.magnetHash = function (s) {
    const m = /[?&]xt=urn:btih:([A-Za-z0-9]{32,40})/i.exec(String(s || ""));
    return m ? m[1].toLowerCase() : "";
  };
  /** Display name (`dn=`) of a magnet link. */
  U.magnetName = function (s) {
    const m = /[?&]dn=([^&]+)/i.exec(String(s || ""));
    if (!m) return "";
    try {
      return decodeURIComponent(m[1].replace(/\+/g, " "));
    } catch {
      return m[1];
    }
  };

  const hostMatches = (h, d) => h === d || h.endsWith(`.${d}`);

  /**
   * `{ label, isMedia, isTorrent, audioFirst, autoOriginal }`, or `null` when the text is
   * not a link 4RT can download.
   */
  U.detectSource = function (rawUrl) {
    const text = String(rawUrl || "").trim();
    if (U.isMagnet(text)) {
      return { label: "Torrent", isMedia: false, isTorrent: true, audioFirst: false, autoOriginal: false };
    }
    try {
      const u = new URL(text);
      if (u.protocol !== "http:" && u.protocol !== "https:") return null;
      if (U.isTorrentUrl(text)) {
        return { label: "Torrent", isMedia: false, isTorrent: true, audioFirst: false, autoOriginal: false };
      }
      const h = u.hostname.toLowerCase();
      const low = text.toLowerCase();
      if (low.includes(".m3u8") || low.includes(".mpd")) {
        return { label: "HLS", isMedia: true, isTorrent: false, audioFirst: false, autoOriginal: false };
      }
      for (const [label, hosts] of U.MEDIA_SOURCES) {
        if (hosts.some((d) => hostMatches(h, d))) {
          const shorts = label === "YouTube" && u.pathname.toLowerCase().startsWith("/shorts/");
          const shown = shorts ? "YouTube Shorts" : label;
          return {
            label: shown,
            isMedia: true,
            isTorrent: false,
            audioFirst: U.AUDIO_FIRST.has(label),
            autoOriginal: U.ORIGINAL_QUALITY.has(shown),
          };
        }
      }
      for (const [label, hosts] of U.FILE_SOURCES) {
        if (hosts.some((d) => hostMatches(h, d))) {
          return { label, isMedia: false, isTorrent: false, audioFirst: false, autoOriginal: false };
        }
      }
      return { label: "HTTP", isMedia: false, isTorrent: false, audioFirst: false, autoOriginal: false };
    } catch {
      return null;
    }
  };

  U.isHttpUrl = function (s) {
    try {
      const u = new URL(String(s).trim());
      return (u.protocol === "http:" || u.protocol === "https:") && !!u.hostname;
    } catch {
      return false;
    }
  };

  /** Something 4RT can start: an http(s) link or a magnet link. */
  U.isDownloadable = (s) => U.isHttpUrl(s) || U.isMagnet(s);

  function trimTrailing(u) {
    let s = u;
    for (;;) {
      const last = s[s.length - 1];
      if (last && /[.,;:!?'"*]/.test(last)) {
        s = s.slice(0, -1);
        continue;
      }
      if (last === ")" && (s.match(/\(/g) || []).length < (s.match(/\)/g) || []).length) {
        s = s.slice(0, -1);
        continue;
      }
      if (last === "]" && (s.match(/\[/g) || []).length < (s.match(/\]/g) || []).length) {
        s = s.slice(0, -1);
        continue;
      }
      return s;
    }
  }

  /** Every http(s) or magnet link found in free text, in order, without duplicates. */
  U.extractUrls = function (text) {
    const found = String(text || "").match(/(?:https?:\/\/|magnet:\?)[^\s<>"'`]+/gi) || [];
    const out = [];
    const seen = new Set();
    for (const raw of found) {
      const url = trimTrailing(raw);
      if (url && !seen.has(url)) {
        seen.add(url);
        out.push(url);
      }
    }
    return out;
  };

  /**
   * Expands `[001-050]` (numbers, zero padding kept) and `[a-e]` (letters) inside a link.
   * Several ranges multiply. Returns `{ urls, tooMany }`.
   */
  U.expandPattern = function (url, cap) {
    const limit = cap || 1000;
    const re = /\[(\d+)-(\d+)\]|\[([A-Za-z])-([A-Za-z])\]/g;
    const parts = [];
    let last = 0;
    let m;
    let total = 1;
    while ((m = re.exec(url))) {
      let values = [];
      if (m[1] !== undefined) {
        const a = parseInt(m[1], 10);
        const b = parseInt(m[2], 10);
        const width = m[1].length > 1 && (m[1].startsWith("0") || m[1].length === m[2].length) ? m[1].length : 0;
        const step = a <= b ? 1 : -1;
        const count = Math.abs(b - a) + 1;
        if (count > limit) return { urls: [], tooMany: true };
        for (let n = a, i = 0; i < count; n += step, i++) values.push(width ? String(n).padStart(width, "0") : String(n));
      } else {
        const a = m[3].charCodeAt(0);
        const b = m[4].charCodeAt(0);
        const step = a <= b ? 1 : -1;
        for (let c = a; c !== b + step; c += step) values.push(String.fromCharCode(c));
      }
      total *= values.length;
      if (total > limit) return { urls: [], tooMany: true };
      parts.push({ literal: url.slice(last, m.index), values });
      last = m.index + m[0].length;
    }
    if (!parts.length) return { urls: [url], tooMany: false };
    const tail = url.slice(last);
    let acc = [""];
    for (const p of parts) {
      const next = [];
      for (const prefix of acc) for (const v of p.values) next.push(prefix + p.literal + v);
      acc = next;
    }
    return { urls: acc.map((s) => s + tail), tooMany: false };
  };

  /**
   * Parses the Batch box: one link per line (extra text around a link is ignored),
   * patterns expanded, duplicates dropped.
   */
  U.parseUrlList = function (text, cap) {
    const limit = cap || 1000;
    const lines = String(text || "").split(/\r?\n/);
    const urls = [];
    const seen = new Set();
    let invalid = 0;
    let expandedFrom = 0;
    let tooMany = false;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const found = U.extractUrls(trimmed);
      if (!found.length) {
        invalid += 1;
        continue;
      }
      for (const base of found) {
        const exp = U.isMagnet(base) ? { urls: [base], tooMany: false } : U.expandPattern(base, limit);
        if (exp.tooMany) {
          tooMany = true;
          continue;
        }
        if (exp.urls.length > 1) expandedFrom += 1;
        for (const u of exp.urls) {
          if (!seen.has(u) && U.isDownloadable(u)) {
            seen.add(u);
            urls.push(u);
          }
        }
      }
    }
    if (urls.length > limit) return { urls: urls.slice(0, limit), invalid, expandedFrom, tooMany: true };
    return { urls, invalid, expandedFrom, tooMany };
  };

  U.toBasicAuth = function (user, pass) {
    const bytes = new TextEncoder().encode(`${user}:${pass}`);
    let bin = "";
    bytes.forEach((b) => (bin += String.fromCharCode(b)));
    return `Basic ${btoa(bin)}`;
  };

  U.looksLikeHtml = (contentType) => /^\s*(text\/html|application\/xhtml)/i.test(contentType || "");

  // ───────────────────────────── themes ─────────────────────────────

  /** The interface themes. `base` is the light or dark family (native window frame, scroll bars).
      The looks live in css/themes.css; the backend list is src-tauri/src/themes.rs. */
  U.THEMES = [
    { id: "dark", name: "Dark", base: "dark", note: "The standard look" },
    { id: "light", name: "Light", base: "light", note: "Bright and plain" },
    { id: "modern", name: "Modern", base: "dark", note: "Glass and gradients" },
    { id: "clean", name: "Clean", base: "light", note: "White and minimal" },
    { id: "classic", name: "Classic", base: "light", note: "Old-school Windows" },
    { id: "elegant", name: "Elegant", base: "dark", note: "Black, gold and serif" },
    { id: "retro", name: "Retro", base: "light", note: "Warm seventies" },
    { id: "pixel", name: "Pixel", base: "dark", note: "8-bit game style" },
    { id: "chibi", name: "Chibi", base: "light", note: "Cute pastel bubbles" },
    { id: "hacker", name: "Hacker", base: "dark", note: "Green terminal" },
  ];
  /** The theme called `id`, or the standard dark theme for an unknown name. */
  U.themeInfo = (id) => U.THEMES.find((t) => t.id === id) || U.THEMES[0];

  // ───────────────────────────── export ─────────────────────────────

  root.RT = root.RT || {};
  root.RT.util = U;
  if (typeof module !== "undefined" && module.exports) module.exports = U;
})(typeof window !== "undefined" ? window : globalThis);
