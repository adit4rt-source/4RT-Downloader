// A "Download with 4RT" button that appears over videos, with a choice of quality.
// Everything shown comes from the page address or from 4RT; it is built with the DOM API only,
// never with innerHTML, so nothing a page (or a video title) says can become markup.
(() => {
  if (window.__fourRtInjected) return;
  window.__fourRtInjected = true;

  const FourRT = globalThis.FourRT;
  if (!FourRT || !FourRT.classify) return;

  // "Show the button over videos" in the options; off means this script does nothing at all.
  let enabled = true;
  try {
    chrome.storage.local
      .get("videoButton")
      .then((r) => {
        enabled = r.videoButton !== false;
        if (!enabled && hostEl) hostEl.style.display = "none";
      })
      .catch(() => {});
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !changes.videoButton) return;
      enabled = changes.videoButton.newValue !== false;
      if (!enabled && hostEl) hostEl.style.display = "none";
    });
  } catch {
    return; // the extension was reloaded or removed while this page stayed open
  }

  let activeVideo = null;
  let hostEl = null;
  let shadow = null;
  let menuOpen = false;
  let hideTimer = null;

  const pageInfo = (url) => FourRT.classify(url) || { site: "Video", audioFirst: false, autoOriginal: false };

  /** The address to hand to 4RT for a video: the page itself, or the video card the pointer is over on a listing page. */
  function resolveTargetUrl(video) {
    try {
      const u = new URL(location.href);
      const h = u.hostname.toLowerCase();
      if (h.endsWith("youtube.com") && !u.pathname.startsWith("/watch") && !u.pathname.startsWith("/shorts/")) {
        const card = video?.closest?.(
          "ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer, ytd-grid-video-renderer, ytd-reel-item-renderer, ytd-video-preview"
        );
        const link =
          card?.querySelector?.('a[href*="/watch?"], a[href*="/shorts/"]') ||
          document.querySelector('ytd-video-preview a[href*="/watch?"], ytd-video-preview a[href*="/shorts/"]');
        return link?.href || null;
      }
      if (h.endsWith("tiktok.com") && !u.pathname.includes("/video/")) {
        const card = video?.closest?.("[data-e2e='recommend-list-item-container'], article, div");
        const link = card?.querySelector?.('a[href*="/video/"]');
        if (link?.href) return link.href;
      }
      if (h.endsWith("instagram.com") && u.pathname === "/") {
        const card = video?.closest?.("article");
        const link = card?.querySelector?.('a[href*="/reel/"], a[href*="/p/"]');
        if (link?.href) return link.href;
      }
      return location.href;
    } catch {
      return location.href;
    }
  }

  const STYLE = `
    :host { all: initial; font-family: "Segoe UI", system-ui, sans-serif; }
    .wrap { position: relative; display: flex; flex-direction: column; align-items: flex-end; gap: 6px; }
    .pill { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 11px; background: #181a20; color: #eceef2;
      border: 1px solid #353945; border-radius: 6px; box-shadow: 0 6px 20px rgba(0,0,0,0.4); font: 600 12px "Segoe UI", system-ui, sans-serif; cursor: pointer; }
    .pill:hover { border-color: #3b82f6; background: #20232b; }
    .dot { width: 7px; height: 7px; border-radius: 99px; background: #3b82f6; }
    .menu { width: 230px; background: #181a20; color: #eceef2; border: 1px solid #353945; border-radius: 7px;
      box-shadow: 0 12px 30px rgba(0,0,0,0.5); padding: 6px; display: none; flex-direction: column; gap: 3px; }
    .menu.open { display: flex; }
    .section-lbl { font-size: 10.5px; color: #8b92a1; text-transform: uppercase; letter-spacing: 0.04em; padding: 4px 6px 2px; }
    .item { display: flex; align-items: center; justify-content: space-between; padding: 6px 8px; border: none; border-radius: 4px;
      background: transparent; color: #eceef2; font: 12px "Segoe UI", system-ui, sans-serif; cursor: pointer; text-align: left; width: 100%; }
    .item:hover { background: #262a34; }
    .item small { color: #8b92a1; font-size: 11px; }
    .sep { height: 1px; background: #272a32; margin: 3px 0; }
    .toast { font: 11px "Segoe UI", system-ui, sans-serif; padding: 4px 8px; border-radius: 4px; background: #181a20; border: 1px solid #3b82f6; color: #eceef2; display: none; }
  `;

  function node(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text != null) el.textContent = text;
    return el;
  }

  function formatBytes(bytes) {
    if (!bytes) return "";
    if (bytes < 1024) return `${bytes} B`;
    const units = ["KB", "MB", "GB"];
    let val = bytes / 1024;
    let i = 0;
    while (val >= 1024 && i < units.length - 1) {
      val /= 1024;
      i += 1;
    }
    return `${val.toFixed(1)} ${units[i]}`;
  }

  function ensureWidget() {
    if (hostEl) return;
    hostEl = document.createElement("div");
    hostEl.style.cssText = "position:fixed;z-index:2147483647;display:none;pointer-events:auto;";
    shadow = hostEl.attachShadow({ mode: "closed" });

    const style = document.createElement("style");
    style.textContent = STYLE;
    const wrap = node("div", "wrap");
    const pill = node("button", "pill");
    pill.append(node("span", "dot"), node("span", null, "Download with 4RT"));
    const pillText = pill.lastChild;
    const menu = node("div", "menu");
    const toastEl = node("div", "toast");
    wrap.append(pill, menu, toastEl);
    shadow.append(style, wrap);
    document.documentElement.appendChild(hostEl);

    const probeCache = new Map();

    function showToast(text) {
      toastEl.textContent = text;
      toastEl.style.display = "block";
      setTimeout(() => (toastEl.style.display = "none"), 2600);
    }

    /** Talks to the service worker; a page that outlived an extension reload gets a hint instead of an error. */
    function send(message, done) {
      try {
        chrome.runtime.sendMessage(message, (res) => {
          if (chrome.runtime.lastError) return done(null);
          done(res);
        });
      } catch {
        done(null);
        showToast("Reload this page to use 4RT");
      }
    }

    function closeMenu() {
      menuOpen = false;
      menu.classList.remove("open");
    }

    const section = (label) => node("div", "section-lbl", label);
    const sep = () => node("div", "sep");
    function entry(label, hint, data) {
      const b = node("button", "item");
      b.append(node("span", null, label), node("small", null, hint || ""));
      Object.assign(b.dataset, data);
      return b;
    }
    const setMenu = (...children) => menu.replaceChildren(...children);

    function sendDownload(mediaOptions) {
      const targetUrl = resolveTargetUrl(activeVideo);
      if (!targetUrl) return showToast("Open a specific video first");
      send({ type: "download", url: targetUrl, referer: location.href, forceMedia: true, mediaOptions }, (res) => {
        closeMenu();
        showToast(res && res.ok ? "Added to 4RT" : res && res.duplicate ? "Already in 4RT" : (res && res.error) || "4RT offline");
      });
    }

    const options = (mode, q) => ({
      mode,
      quality: mode === "audio" ? "best" : q,
      video_format: "mp4",
      audio_format: "mp3",
      audio_bitrate: mode === "audio" ? q : "192",
      subtitles: false,
      playlist: false,
    });

    function renderProbed(data, info) {
      const presets = Array.isArray(data && data.presets) ? data.presets : [];
      const rows = (kind, mode, fallbackHint) =>
        presets
          .filter((p) => p.kind === kind && p.available)
          .map((p) => entry(String(p.label), p.est_bytes ? `~${formatBytes(p.est_bytes)}` : fallbackHint, { q: String(p.quality), mode }));
      const video = rows("video", "auto", "MP4");
      const audio = rows("audio", "audio", "MP3");
      const videoBlock = [section("Video (MP4)"), entry("Best available", "MP4", { q: "best", mode: "auto" }), ...video];
      const audioBlock = audio.length ? [section("Audio (MP3)"), ...audio] : [];
      // Music sites have no video to choose a resolution for.
      const blocks = info.audioFirst && audioBlock.length ? [audioBlock] : [videoBlock, audioBlock];
      const out = [];
      for (const b of blocks) if (b.length) out.push(...b, sep());
      out.push(entry("More options in 4RT…", "", { open: "1" }));
      setMenu(...out);
    }

    function buildMenu() {
      const target = resolveTargetUrl(activeVideo) || location.href;
      const info = pageInfo(target);
      if (info.autoOriginal) {
        setMenu(
          section(info.site),
          entry("Original quality", "MP4", { q: "best", mode: "auto" }),
          entry("Audio only", "MP3 192k", { q: "192", mode: "audio" }),
          sep(),
          entry("More options in 4RT…", "", { open: "1" })
        );
        return;
      }
      const cached = probeCache.get(target);
      if (cached) return renderProbed(cached, info);

      setMenu(section("Checking available formats…"), entry("Best available (MP4)", "Auto", { q: "best", mode: "auto" }), sep(), entry("Open in 4RT…", "", { open: "1" }));
      send({ type: "probe", url: target }, (res) => {
        if (res && res.ok && res.data) {
          probeCache.set(target, res.data);
          if (menuOpen && resolveTargetUrl(activeVideo) === target) renderProbed(res.data, info);
        } else if (menuOpen) {
          setMenu(
            section("4RT did not answer — basic choices"),
            entry("Best MP4", "Auto", { q: "best", mode: "auto" }),
            entry("MP4 1080p", "Max 1080p", { q: "1080", mode: "auto" }),
            entry("MP4 720p", "Max 720p", { q: "720", mode: "auto" }),
            entry("MP3 192 kbps", "Audio", { q: "192", mode: "audio" }),
            sep(),
            entry("Open in 4RT…", "", { open: "1" })
          );
        }
      });
    }

    pill.addEventListener("click", (e) => {
      e.stopPropagation();
      const target = resolveTargetUrl(activeVideo);
      if (!target) return showToast("Open a video page first");
      if (pageInfo(target).autoOriginal && !menuOpen) return sendDownload(options("auto", "best"));
      menuOpen = !menuOpen;
      if (menuOpen) buildMenu();
      menu.classList.toggle("open", menuOpen);
    });

    menu.addEventListener("click", (e) => {
      const btn = e.target.closest(".item");
      if (!btn) return;
      e.stopPropagation();
      if (btn.dataset.open) {
        const target = resolveTargetUrl(activeVideo);
        if (!target) return showToast("Open a video page first");
        send({ type: "open-4rt", url: target }, (res) => {
          closeMenu();
          if (!res || !res.ok) showToast((res && res.error) || "4RT offline");
        });
        return;
      }
      sendDownload(options(btn.dataset.mode, btn.dataset.q));
    });

    hostEl.addEventListener("mouseenter", () => clearTimeout(hideTimer));
    hostEl.addEventListener("mouseleave", () => {
      if (!menuOpen) hideTimer = setTimeout(() => (hostEl.style.display = "none"), 400);
    });
    document.addEventListener("click", () => {
      if (menuOpen) closeMenu();
    });
    hostEl.__setPill = (text) => (pillText.textContent = text);
  }

  function positionOverVideo(video) {
    const rect = video.getBoundingClientRect();
    if (rect.width < 200 || rect.height < 120 || rect.bottom < 0 || rect.top > window.innerHeight) {
      if (!menuOpen && hostEl) hostEl.style.display = "none";
      return;
    }
    const target = resolveTargetUrl(video);
    if (!target) {
      if (!menuOpen && hostEl) hostEl.style.display = "none";
      return;
    }
    ensureWidget();
    hostEl.__setPill(pageInfo(target).autoOriginal ? "Download original" : "Download with 4RT");
    hostEl.style.top = `${Math.max(8, rect.top + 10)}px`;
    hostEl.style.right = `${Math.max(8, window.innerWidth - rect.right + 10)}px`;
    hostEl.style.display = "block";
  }

  document.addEventListener(
    "mousemove",
    (e) => {
      if (!enabled) return;
      const vid =
        e.target?.closest?.("video") ||
        Array.from(document.querySelectorAll("video")).find((v) => {
          const r = v.getBoundingClientRect();
          return r.width >= 200 && r.height >= 120 && e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
        });

      if (vid) {
        activeVideo = vid;
        clearTimeout(hideTimer);
        positionOverVideo(vid);
      } else if (hostEl && hostEl.style.display === "block" && !menuOpen && !hostEl.contains(e.target)) {
        clearTimeout(hideTimer);
        hideTimer = setTimeout(() => {
          if (!menuOpen) hostEl.style.display = "none";
        }, 700);
      }
    },
    { passive: true }
  );

  window.addEventListener(
    "scroll",
    () => {
      if (activeVideo && hostEl && hostEl.style.display === "block") positionOverVideo(activeVideo);
    },
    { passive: true }
  );
})();
