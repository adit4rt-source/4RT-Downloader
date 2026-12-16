/* 4RT Download Bridge — background service worker (Manifest V3).
 *
 * The extension never downloads anything itself. It finds things worth downloading (links, media
 * on the page, magnet links, .torrent files) and hands them to the 4RT desktop app through the
 * app's loopback bridge on 127.0.0.1. Nothing is sent anywhere else.
 */
// A Chrome service worker loads its helpers here; Firefox lists them under "background.scripts" instead.
if (typeof importScripts === "function") importScripts("sites.js", "shared.js");

const FourRT = globalThis.FourRT;

const BASE_PORT = 17890;
const PORT_SPAN = 10;
const PING_TIMEOUT_MS = 700;
const REQUEST_TIMEOUT_MS = 15000;
/** The bridge takes 1 MiB per request; base64 makes a file a third bigger. */
const TORRENT_MAX_BYTES = 700 * 1024;
const MAX_LINKS = 500;
const MAX_SNIFFED_PER_TAB = 25;
const MEDIA_EXT_RE = /\.(mp4|mkv|webm|mov|m4v|m3u8|mpd|mp3|m4a|aac|opus|flac|wav|ogg|zip|rar|7z|tar|gz|iso|exe|msi|pdf)(\?|$)/i;
const TORRENT_RE = /\.torrent(?:[?#]|$)/i;

// ───────────────────────────── the bridge ─────────────────────────────

let cachedPort = null;

async function ping(port) {
  const res = await fetch(`http://127.0.0.1:${port}/ping`, { signal: AbortSignal.timeout(PING_TIMEOUT_MS) });
  if (!res.ok) return null;
  const data = await res.json();
  return data && data.app === "4RT" ? data : null;
}

/** `{ port, version, bridge }` of the running app, or `null` when 4RT is not running. */
async function findBridge() {
  const saved = (await chrome.storage.local.get("port")).port;
  const candidates = [];
  const push = (p) => {
    if (Number.isInteger(p) && !candidates.includes(p)) candidates.push(p);
  };
  push(cachedPort);
  push(saved);
  for (let i = 0; i < PORT_SPAN; i++) push(BASE_PORT + i);

  for (const port of candidates) {
    try {
      const info = await ping(port);
      if (info) {
        cachedPort = port;
        if (saved !== port) await chrome.storage.local.set({ port });
        const theme = typeof info.theme === "string" ? info.theme : "";
        if (theme) chrome.storage.local.set({ theme }).catch(() => {});
        return { port, version: info.version || "", bridge: info.bridge || 1, theme };
      }
    } catch {
      // next port
    }
  }
  cachedPort = null;
  return null;
}

/** POSTs JSON to the app. Always resolves to an object with `ok`; never throws. */
async function bridgePost(path, body) {
  const bridge = await findBridge();
  if (!bridge) return { ok: false, offline: true, error: "4RT is not running. Start the app and try again." };
  try {
    const res = await fetch(`http://127.0.0.1:${bridge.port}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      // not JSON
    }
    if (json && typeof json === "object") return json; // includes { ok:false, duplicate:true } for HTTP 409
    return { ok: false, error: `4RT answered with HTTP ${res.status}` };
  } catch (e) {
    cachedPort = null;
    return { ok: false, error: e && e.name === "TimeoutError" ? "4RT did not answer in time" : "Could not reach 4RT" };
  }
}

/** GETs JSON from the app. Always resolves to an object with `ok`; never throws. */
async function bridgeGet(path) {
  const bridge = await findBridge();
  if (!bridge) return { ok: false, offline: true, error: "4RT is not running. Start the app and try again." };
  try {
    const res = await fetch(`http://127.0.0.1:${bridge.port}${path}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    const json = await res.json().catch(() => null);
    if (json && typeof json === "object") return json;
    return { ok: false, error: `4RT answered with HTTP ${res.status}` };
  } catch {
    cachedPort = null;
    return { ok: false, error: "Could not reach 4RT" };
  }
}

/** Headers a download server may need to let the user in: who sent them, and their login. */
async function requestHeaders(url, referer) {
  const headers = { "User-Agent": navigator.userAgent };
  if (referer) headers.Referer = referer;
  try {
    const cookies = await chrome.cookies.getAll({ url });
    if (cookies.length) headers.Cookie = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
  } catch {
    // no cookie access for this address
  }
  return headers;
}

async function sendTo4RT({ url, filename = null, referer = null, forceMedia = null, mediaOptions = null }) {
  // Media goes through yt-dlp (which has its own way to use the browser's login) and magnet
  // links have no server at all: only plain files need the cookie of the page they came from.
  const needsLogin = forceMedia !== true && !FourRT.isMagnet(url);
  return bridgePost("/add", {
    url,
    filename: filename || null,
    headers: needsLogin ? await requestHeaders(url, referer) : null,
    force_media: forceMedia,
    media_options: mediaOptions,
  });
}

function openIn4RT(payload) {
  return bridgePost("/open", payload);
}

const probeCache = new Map();
async function probeIn4RT(url) {
  const cached = probeCache.get(url);
  if (cached && Date.now() - cached.ts < 300000) return { ok: true, data: cached.data };
  const res = await bridgePost("/probe", { url });
  if (res && res.ok && res.data) {
    if (probeCache.size > 50) probeCache.clear();
    probeCache.set(url, { ts: Date.now(), data: res.data });
  }
  return res;
}

// ───────────────────────────── .torrent files ─────────────────────────────

function bytesToBase64(bytes) {
  let s = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  return btoa(s);
}

/**
 * Fetches a `.torrent` file with the browser's own login (many private trackers need it) and hands
 * it to the app's Add window. Falls back to handing over the address when that is not possible.
 */
async function sendTorrentFile(url, referer) {
  let name = "";
  try {
    name = decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() || "");
  } catch {
    // no name
  }
  try {
    const res = await fetch(url, { credentials: "include", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    const length = Number(res.headers.get("content-length") || 0);
    if (res.ok && length <= TORRENT_MAX_BYTES) {
      const bytes = new Uint8Array(await res.arrayBuffer());
      // a .torrent file is a bencoded dictionary: it starts with "d"
      if (bytes.length > 8 && bytes.length <= TORRENT_MAX_BYTES && bytes[0] === 0x64) {
        return openIn4RT({ torrent_b64: bytesToBase64(bytes), torrent_name: name });
      }
    }
  } catch {
    // fall through: let the app try the address itself
  }
  return openIn4RT({ url });
}

// ───────────────────────────── media on the page ─────────────────────────────

/** tabId → what was seen loading on that tab. Kept in session storage: the worker is stopped when idle. */
const sniffed = new Map();
const sniffedLoaded = chrome.storage.session
  .get("sniffed")
  .then((r) => {
    for (const [tab, items] of Object.entries(r.sniffed || {})) if (!sniffed.has(Number(tab))) sniffed.set(Number(tab), items);
  })
  .catch(() => {});

function persistSniffed() {
  chrome.storage.session.set({ sniffed: Object.fromEntries(sniffed) }).catch(() => {});
}

function getHeader(headers, name) {
  if (!Array.isArray(headers)) return null;
  const target = name.toLowerCase();
  const hit = headers.find((h) => h.name && h.name.toLowerCase() === target);
  return hit ? hit.value : null;
}

function filenameFromResponse(url, contentDisposition) {
  if (contentDisposition) {
    const star = /filename\*\s*=\s*(?:utf-8|UTF-8)''([^;]+)/i.exec(contentDisposition);
    const plain = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;]+)/i.exec(contentDisposition);
    const raw = star ? star[1] : plain ? plain[1] || plain[2] : "";
    if (raw) {
      try {
        return decodeURIComponent(raw.trim());
      } catch {
        return raw.trim();
      }
    }
  }
  try {
    const seg = new URL(url).pathname.split("/").filter(Boolean).pop();
    if (seg) return decodeURIComponent(seg);
  } catch {
    // ignore
  }
  return "media.bin";
}

function updateBadge(tabId) {
  if (tabId < 0) return;
  const items = sniffed.get(tabId) || [];
  chrome.action.setBadgeText({ tabId, text: items.length ? String(items.length) : "" }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: "#2563eb" }).catch(() => {});
}

/** A short message in the toolbar icon: "ok", "dup" (already in the list) or "!" (failed). */
function flash(tabId, kind) {
  const look = { ok: ["✓", "#16a34a"], dup: ["DUP", "#d97706"], err: ["!", "#dc2626"], on: ["ON", "#16a34a"], off: ["OFF", "#6b7280"] }[kind] || ["", "#2563eb"];
  const target = tabId != null && tabId >= 0 ? { tabId } : {};
  chrome.action.setBadgeText({ ...target, text: look[0] }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ ...target, color: look[1] }).catch(() => {});
  setTimeout(() => (tabId != null && tabId >= 0 ? updateBadge(tabId) : chrome.action.setBadgeText({ text: "" }).catch(() => {})), 2500);
}

chrome.webRequest.onResponseStarted.addListener(
  async (details) => {
    if (details.tabId < 0 || !/^https?:\/\//i.test(details.url)) return;
    if (details.statusCode < 200 || details.statusCode >= 400) return;
    // Chunks of an adaptive stream (YouTube and friends) are useless on their own: the page address is handled by yt-dlp.
    if (details.url.includes("googlevideo.com/videoplayback")) return;

    const ct = (getHeader(details.responseHeaders, "content-type") || "").toLowerCase();
    const cd = getHeader(details.responseHeaders, "content-disposition") || "";
    const clRaw = getHeader(details.responseHeaders, "content-length");
    const size = clRaw ? parseInt(clRaw, 10) : null;

    const isStream = ct.includes("mpegurl") || ct.includes("dash+xml") || /\.(m3u8|mpd)(\?|$)/i.test(details.url);
    const isMediaMime = ct.startsWith("video/") || ct.startsWith("audio/");
    const isAttachment = cd.toLowerCase().includes("attachment");
    if (!isStream && !isMediaMime && !isAttachment && !MEDIA_EXT_RE.test(details.url)) return;
    if (!isStream && size !== null && size < 64 * 1024) return;

    await sniffedLoaded;
    const list = sniffed.get(details.tabId) || [];
    if (list.some((x) => x.url === details.url)) return;
    list.unshift({
      url: details.url,
      filename: filenameFromResponse(details.url, cd),
      kind: isStream ? "HLS" : ct.startsWith("audio/") ? "AUDIO" : ct.startsWith("video/") ? "VIDEO" : "FILE",
      size: Number.isFinite(size) ? size : null,
      isStream,
    });
    if (list.length > MAX_SNIFFED_PER_TAB) list.pop();
    sniffed.set(details.tabId, list);
    persistSniffed();
    updateBadge(details.tabId);
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await sniffedLoaded;
  if (sniffed.delete(tabId)) persistSniffed();
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (!changeInfo.url) return;
  await sniffedLoaded;
  if (sniffed.delete(tabId)) persistSniffed();
  updateBadge(tabId);
});

// ───────────────────────────── links of a page ─────────────────────────────

/** Runs inside the page (it cannot use anything from this file): the links worth sending. */
function collectPageLinks(opts) {
  const out = new Set();
  const take = (href) => {
    if (out.size < opts.max && /^(https?:|magnet:)/i.test(href)) out.add(href);
  };
  let anchors = Array.from(document.querySelectorAll("a[href]"));
  if (opts.onlySelection) {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return [];
    anchors = anchors.filter((a) => sel.containsNode(a, true));
    if (!anchors.length) {
      // plain text with addresses in it, not hyperlinks
      for (const m of sel.toString().matchAll(/(?:https?:\/\/|magnet:\?)[^\s<>"']+/gi)) take(m[0].replace(/[.,;:!?)\]}]+$/, ""));
      return Array.from(out);
    }
  }
  const ext = opts.extSource ? new RegExp(opts.extSource, "i") : null;
  for (const a of anchors) {
    const href = a.href;
    if (!href) continue;
    if (ext && !/^magnet:/i.test(href)) {
      let path = "";
      try {
        path = new URL(href).pathname;
      } catch {
        continue;
      }
      if (!ext.test(path)) continue;
    }
    take(href);
  }
  return Array.from(out);
}

/** mode: "files" (links that look like downloads) or "selection" (links inside the selected text). */
async function sendPageLinks(tabId, mode) {
  if (tabId == null || tabId < 0) return { ok: false, error: "There is no page to read." };
  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId },
      func: collectPageLinks,
      args: [{ onlySelection: mode === "selection", extSource: mode === "files" ? FourRT.FILE_EXT_SOURCE : null, max: MAX_LINKS }],
    });
  } catch {
    return { ok: false, error: "The browser does not let extensions read this page." };
  }
  const urls = (results && results[0] && results[0].result) || [];
  if (!urls.length) return { ok: false, error: mode === "selection" ? "No links in the selected text." : "No file links found on this page." };
  const res = await openIn4RT({ urls });
  return res.ok ? { ok: true, count: urls.length } : res;
}

// ───────────────────────────── context menu ─────────────────────────────

function buildMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: "4rt-download", title: "Download with 4RT", contexts: ["link", "video", "audio", "image"] });
    chrome.contextMenus.create({ id: "4rt-open-options", title: "Choose format / files in 4RT…", contexts: ["link", "page", "video", "audio"] });
    chrome.contextMenus.create({ id: "4rt-selection", title: "Send the links in the selection to 4RT…", contexts: ["selection"] });
    chrome.contextMenus.create({ id: "4rt-page-links", title: "Send the file links of this page to 4RT…", contexts: ["page"] });
  });
}
chrome.runtime.onInstalled.addListener(buildMenus);

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const tabId = tab ? tab.id : null;
  let res;
  if (info.menuItemId === "4rt-selection") res = await sendPageLinks(tabId, "selection");
  else if (info.menuItemId === "4rt-page-links") res = await sendPageLinks(tabId, "files");
  else {
    const target = info.linkUrl || info.srcUrl || (tab && tab.url);
    if (!target || !FourRT.isDownloadable(target)) return;
    // A magnet link (or "choose…") opens the Add window so the files can be picked.
    if (info.menuItemId === "4rt-open-options" || FourRT.isMagnet(target)) res = await openIn4RT({ url: target });
    else if (TORRENT_RE.test(target)) res = await sendTorrentFile(target, tab && tab.url);
    else res = await sendTo4RT({ url: target, referer: tab ? tab.url : null });
  }
  flash(tabId, res && res.ok ? "ok" : res && res.duplicate ? "dup" : "err");
});

// ───────────────────────────── browser downloads ─────────────────────────────

chrome.downloads.onCreated.addListener(async (item) => {
  try {
    const settings = FourRT.normalizeSettings(await chrome.storage.local.get(Object.keys(FourRT.DEFAULTS)));
    if (!settings.intercept || item.byExtensionId) return;
    const url = item.finalUrl || item.url;
    if (!url || !/^https?:\/\//i.test(url)) return;

    const isTorrent = item.mime === "application/x-bittorrent" || TORRENT_RE.test(url);
    const name = item.filename ? item.filename.split(/[\\/]/).pop() : null;
    const wanted = FourRT.shouldTakeOver(settings, { url, referrer: item.referrer, filename: name, totalBytes: item.totalBytes, mime: item.mime });
    if (!wanted) return; // the browser carries on with its own download
    const res = isTorrent ? await sendTorrentFile(url, item.referrer) : await sendTo4RT({ url, filename: name, referer: item.referrer || null });
    if (res && (res.ok || res.duplicate)) {
      // 4RT has it (or already had it): the browser must not download it a second time.
      try {
        await chrome.downloads.cancel(item.id);
        await chrome.downloads.erase({ id: item.id });
      } catch {
        // already gone
      }
      if (res.duplicate) flash(null, "dup");
    }
    // 4RT not running / refused: the browser simply carries on with its own download.
  } catch {
    // never get in the way of a download
  }
});

// ───────────────────────────── keyboard shortcuts ─────────────────────────────

if (chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener(async (command) => {
    if (command === "toggle-intercept") {
      const now = FourRT.normalizeSettings(await chrome.storage.local.get(Object.keys(FourRT.DEFAULTS))).intercept;
      await chrome.storage.local.set({ intercept: !now });
      flash(null, !now ? "on" : "off");
      return;
    }
    if (command !== "send-page") return;
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const url = tab && tab.url;
    if (!url || !FourRT.isDownloadable(url)) return flash(null, "err");
    // A video or music page goes in at the best quality; anything else opens in the Add window.
    const media = FourRT.classify(url);
    const res = media
      ? await sendTo4RT({ url, referer: url, forceMedia: true, mediaOptions: FourRT.mediaOptions(media.audioFirst ? "audio" : "auto", media.audioFirst ? "192" : "best") })
      : await openIn4RT({ url });
    flash(tab.id, res && res.ok ? "ok" : res && res.duplicate ? "dup" : "err");
  });
}

// ───────────────────────────── messages from the popup and the page ─────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const reply = (promise) => {
    promise.then(sendResponse, (e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
    return true;
  };
  switch (msg && msg.type) {
    case "ping":
      return reply(findBridge().then((b) => (b ? { ok: true, port: b.port, version: b.version, bridge: b.bridge, theme: b.theme } : { ok: false, port: null })));
    case "downloads":
      return reply(bridgeGet("/downloads"));
    case "control":
      return reply(bridgePost("/control", { action: String(msg.action || ""), id: msg.id || null }));
    case "get-tab-media":
      return reply(sniffedLoaded.then(() => ({ items: sniffed.get(msg.tabId) || [] })));
    case "download":
      return reply(
        sendTo4RT({
          url: msg.url,
          filename: msg.filename || null,
          referer: msg.referer || (sender && sender.tab && sender.tab.url) || null,
          forceMedia: msg.forceMedia ?? null,
          mediaOptions: msg.mediaOptions || null,
        })
      );
    case "open-4rt":
      if (!msg.url || !FourRT.isDownloadable(msg.url)) return reply(Promise.resolve({ ok: false, error: "Not a link 4RT can open" }));
      return reply(TORRENT_RE.test(msg.url) && msg.fetchTorrent ? sendTorrentFile(msg.url, null) : openIn4RT({ url: msg.url }));
    case "probe":
      return reply(probeIn4RT(msg.url));
    case "collect-links":
      return reply(sendPageLinks(msg.tabId, msg.mode === "selection" ? "selection" : "files"));
    default:
      return false;
  }
});
