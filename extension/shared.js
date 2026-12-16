// Shared by the service worker, the toolbar popup and the options page. Plain script, no modules.
// Pure helpers only (no DOM, no chrome.* calls) so the tests can load it on its own.
(function (root) {
  const FourRT = (root.FourRT = root.FourRT || {});

  // ───────────────────────────── settings ─────────────────────────────

  FourRT.DEFAULTS = {
    intercept: false, // take over the browser's own downloads
    magnets: true, // a click on a magnet link opens 4RT
    videoButton: true, // the "Download with 4RT" button over videos
    typeMode: "all", // "all" | "only" | "except": which file types intercept applies to
    types: "", // the list for "only" / "except": "zip, rar, iso"
    minSizeMB: 0, // files smaller than this stay with the browser (0 = no limit)
    excludeSites: "", // sites whose downloads stay with the browser: one per line or comma separated
  };

  /** The stored settings with defaults filled in and bad values repaired. */
  FourRT.normalizeSettings = function (stored) {
    const s = { ...FourRT.DEFAULTS, ...(stored || {}) };
    s.intercept = Boolean(s.intercept);
    s.magnets = s.magnets !== false;
    s.videoButton = s.videoButton !== false;
    if (!["all", "only", "except"].includes(s.typeMode)) s.typeMode = "all";
    s.types = String(s.types == null ? "" : s.types);
    s.excludeSites = String(s.excludeSites == null ? "" : s.excludeSites);
    const min = Number(s.minSizeMB);
    s.minSizeMB = Number.isFinite(min) && min > 0 ? Math.min(min, 1000000) : 0;
    return s;
  };

  /** "ZIP, .rar;iso" → ["zip", "rar", "iso"] */
  FourRT.parseTypes = (text) =>
    Array.from(new Set(String(text || "").toLowerCase().split(/[\s,;]+/).map((t) => t.replace(/^[*.]+/, "")).filter((t) => /^[a-z0-9]{1,12}$/.test(t))));

  /** "https://www.Example.com/x, *.cdn.net" → ["example.com", "cdn.net"] (a site also covers its sub-domains) */
  FourRT.parseSites = function (text) {
    const out = [];
    for (const raw of String(text || "").toLowerCase().split(/[\s,;]+/)) {
      let h = raw.trim();
      if (!h) continue;
      h = h.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/^\*\./, "").replace(/^www\./, "").split(/[/?#:]/)[0];
      if (/^[a-z0-9.-]+$/.test(h) && h.includes(".") && !out.includes(h)) out.push(h);
    }
    return out;
  };

  const hostOf = (url) => {
    try {
      return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
    } catch {
      return "";
    }
  };
  const onSite = (host, sites) => Boolean(host) && sites.some((d) => host === d || host.endsWith("." + d));

  /** The extension (without the dot) of the last path segment of an address or of a file name, or "". */
  FourRT.extensionOf = function (urlOrName) {
    let p = String(urlOrName || "");
    try {
      p = new URL(p).pathname;
    } catch {
      // a plain file name
    }
    const last = p.split(/[\\/]/).filter(Boolean).pop() || "";
    const m = /\.([a-z0-9]{1,12})$/i.exec(last);
    return m ? m[1].toLowerCase() : "";
  };

  /**
   * Should 4RT take over this browser download? `dl` is `{ url, referrer, filename, totalBytes }`.
   * Torrent files are always taken over when the switch is on: they are small and only 4RT can use them.
   */
  FourRT.shouldTakeOver = function (settings, dl) {
    const s = FourRT.normalizeSettings(settings);
    if (!s.intercept) return false;
    const url = dl.url || "";
    const isTorrent = /\.torrent(?:[?#]|$)/i.test(url) || dl.mime === "application/x-bittorrent";
    const sites = FourRT.parseSites(s.excludeSites);
    if (sites.length && (onSite(hostOf(url), sites) || onSite(hostOf(dl.referrer), sites))) return false;
    if (isTorrent) return true;
    if (s.minSizeMB > 0 && dl.totalBytes > 0 && dl.totalBytes < s.minSizeMB * 1048576) return false;
    if (s.typeMode !== "all") {
      const list = FourRT.parseTypes(s.types);
      if (list.length) {
        const ext = FourRT.extensionOf(dl.filename) || FourRT.extensionOf(url);
        const listed = list.includes(ext);
        if (s.typeMode === "only" && !listed) return false;
        if (s.typeMode === "except" && listed) return false;
      }
    }
    return true;
  };

  // ───────────────────────────── 4RT options for a page ─────────────────────────────

  FourRT.mediaOptions = (mode, quality) => ({
    mode,
    quality: mode === "audio" ? "best" : quality,
    video_format: "mp4",
    audio_format: "mp3",
    audio_bitrate: mode === "audio" ? quality : "192",
    subtitles: false,
    playlist: false,
  });

  // ───────────────────────────── text ─────────────────────────────

  FourRT.formatBytes = function (bytes) {
    if (!bytes || bytes < 0) return "";
    if (bytes < 1024) return `${bytes} B`;
    const units = ["KB", "MB", "GB", "TB"];
    let val = bytes / 1024;
    let i = 0;
    while (val >= 1024 && i < units.length - 1) {
      val /= 1024;
      i += 1;
    }
    return `${val.toFixed(val >= 100 ? 0 : 1)} ${units[i]}`;
  };

  FourRT.formatSpeed = (bps) => (bps > 0 ? `${FourRT.formatBytes(bps)}/s` : "");

  FourRT.formatEta = function (seconds) {
    if (seconds == null || !Number.isFinite(seconds)) return "";
    const s = Math.max(0, Math.round(seconds));
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
    return `${Math.floor(s / 86400)}d`;
  };

  /** What the popup writes under a download: "45% · 11.4 MB/s · 3m 20s left". */
  FourRT.describeDownload = function (d) {
    const status = d.status;
    if (status === "completed") return FourRT.formatBytes(d.total || d.done) || "Complete";
    if (status === "error") return d.error || "Failed";
    if (status === "paused") return d.total ? `Paused · ${Math.floor((d.done / d.total) * 100)}%` : "Paused";
    if (status === "queued") return "Waiting in the queue";
    if (status === "pausing") return "Pausing…";
    if (d.note && !(d.speed > 0)) return d.note;
    const parts = [];
    if (d.total > 0) parts.push(`${Math.min(100, Math.floor((d.done / d.total) * 100))}%`);
    if (d.speed > 0) parts.push(FourRT.formatSpeed(d.speed));
    const eta = FourRT.formatEta(d.eta);
    if (eta) parts.push(`${eta} left`);
    return parts.join(" · ") || "Starting…";
  };
})(globalThis);
