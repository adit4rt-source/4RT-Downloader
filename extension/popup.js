// The toolbar popup. Every piece of text that comes from a page or from the network (page titles,
// file names, sizes) is put in place with textContent — nothing here is ever parsed as HTML.
"use strict";

const FourRT = globalThis.FourRT;
const $ = (id) => document.getElementById(id);

let currentTab = null;
const pageUrl = () => (currentTab && currentTab.url) || "";
const isWebPage = () => /^https?:\/\//i.test(pageUrl());

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function formatBytes(bytes) {
  if (!bytes) return "";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let val = bytes / 1024;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i += 1;
  }
  return `${val.toFixed(val >= 100 ? 0 : 1)} ${units[i]}`;
}

/** chrome.runtime.sendMessage as a promise; resolves to null when the service worker cannot be reached. */
function send(message) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (res) => resolve(chrome.runtime.lastError ? null : res));
    } catch {
      resolve(null);
    }
  });
}

const timers = new Map();
function say(target, text, bad = false) {
  target.textContent = text;
  target.classList.toggle("bad", bad);
  clearTimeout(timers.get(target));
  if (text) timers.set(target, setTimeout(() => (target.textContent = ""), 3500));
}

function verdict(res, okText) {
  if (res && res.ok) return [okText, false];
  if (res && res.duplicate) return ["Already in your 4RT list", false];
  return [(res && res.error) || "4RT did not answer", true];
}

// ───────────────────────────── connection and settings ─────────────────────────────

async function showConnection() {
  const status = $("status");
  const notice = $("notice");
  const res = await send({ type: "ping" });
  if (res && res.ok) {
    status.textContent = `Connected :${res.port}`;
    status.className = "status online";
    $("version").textContent = res.version ? `v${res.version}` : "";
    if ((res.bridge || 1) < 2) {
      notice.textContent = "This 4RT is older than the extension. Update the app to use magnet links and \"send all links\".";
      notice.hidden = false;
    }
  } else {
    status.textContent = "App offline";
    status.className = "status offline";
    notice.textContent = "4RT is not running. Start the app, then open this popup again.";
    notice.hidden = false;
  }
}

async function bindToggles() {
  const { intercept, magnets } = await chrome.storage.local.get(["intercept", "magnets"]);
  $("intercept").checked = Boolean(intercept);
  $("magnets").checked = magnets !== false;
  $("intercept").addEventListener("change", (e) => chrome.storage.local.set({ intercept: e.target.checked }));
  $("magnets").addEventListener("change", (e) => chrome.storage.local.set({ magnets: e.target.checked }));
}

// ───────────────────────────── media pages ─────────────────────────────

const VIDEO_DEFAULT = [
  ["360", "360p"],
  ["720", "720p"],
  ["1080", "1080p"],
  ["1440", "2K"],
  ["2160", "4K"],
  ["best", "Best"],
];
const AUDIO_DEFAULT = [
  ["128", "128 kbps"],
  ["192", "192 kbps"],
  ["320", "320 kbps"],
];

function mediaOptions(mode, quality) {
  return {
    mode,
    quality: mode === "audio" ? "best" : quality,
    video_format: "mp4",
    audio_format: "mp3",
    audio_bitrate: mode === "audio" ? quality : "192",
    subtitles: false,
    playlist: false,
  };
}

async function sendMedia(mode, quality) {
  if (!isWebPage()) return;
  const res = await send({ type: "download", url: pageUrl(), referer: pageUrl(), forceMedia: true, mediaOptions: mediaOptions(mode, quality) });
  const [text, bad] = verdict(res, "Added to 4RT");
  say($("feedback"), text, bad);
}

function openInApp(url, target) {
  return send({ type: "open-4rt", url }).then((res) => {
    if (res && res.ok) window.close();
    else say(target, (res && res.error) || "4RT did not answer", true);
  });
}

function qButton(mode, quality, label) {
  const b = el("button", "q-btn", label);
  b.addEventListener("click", () => sendMedia(mode, quality));
  return b;
}

function group(title, buttons) {
  const box = el("div");
  const head = el("div", "kicker", title);
  head.style.margin = "2px 0 4px";
  const grid = el("div", "grid");
  grid.style.marginBottom = "8px";
  grid.append(...buttons);
  box.append(head, grid);
  return box;
}

/** `probe` is what 4RT reported for the page (or null while it is still being asked). */
function renderPresets(info, probe) {
  const box = $("presets");
  const known = new Map();
  for (const p of (probe && probe.presets) || []) known.set(`${p.kind}:${p.quality}`, p);

  const videoButtons = [];
  for (const [q, short] of VIDEO_DEFAULT) {
    const p = known.get(`video:${q}`);
    if (p && !p.available) continue;
    videoButtons.push(qButton("auto", q, p && p.est_bytes ? `${short} · ${formatBytes(p.est_bytes)}` : short));
  }
  const audioButtons = AUDIO_DEFAULT.map(([q, short]) => {
    const p = known.get(`audio:${q}`);
    return qButton("audio", q, p && p.est_bytes ? `${q}k · ${formatBytes(p.est_bytes)}` : short);
  });

  const video = group("Video (MP4)", videoButtons);
  const audio = group("Audio (MP3)", audioButtons);
  const more = el("button", "ghost-btn", "Check sizes & options in 4RT");
  more.addEventListener("click", () => openInApp(pageUrl(), $("feedback")));

  // Music sites have no video to choose a resolution for: only the audio quality is offered.
  box.replaceChildren(...(info.audioFirst ? [audio] : [video, audio]), more);
}

function renderOriginalOnly(info) {
  const box = $("presets");
  const main = el("button", "primary-btn", `Download original (MP4)`);
  main.addEventListener("click", () => sendMedia("auto", "best"));
  const audio = el("button", "ghost-btn", "Audio only (MP3)");
  audio.style.marginTop = "6px";
  audio.addEventListener("click", () => sendMedia("audio", "192"));
  const more = el("button", "ghost-btn", "More options in 4RT…");
  more.style.marginTop = "6px";
  more.addEventListener("click", () => openInApp(pageUrl(), $("feedback")));
  box.replaceChildren(main, audio, more);
  void info;
}

async function showMediaPage(info) {
  $("page-section").hidden = false;
  $("site-badge").textContent = info.site;
  $("page-title").textContent = (currentTab && currentTab.title) || pageUrl();

  if (info.autoOriginal) return renderOriginalOnly(info);

  renderPresets(info, null);
  say($("feedback"), "Checking formats…");
  const res = await send({ type: "probe", url: pageUrl() });
  $("feedback").textContent = "";
  if (res && res.ok && res.data) {
    if (res.data.title) $("page-title").textContent = res.data.title;
    renderPresets(info, res.data);
  }
}

// ───────────────────────────── what the page loaded ─────────────────────────────

async function showSniffed() {
  const res = await send({ type: "get-tab-media", tabId: currentTab.id });
  const items = (res && res.items) || [];
  if (!items.length) return;
  $("sniff-section").hidden = false;
  $("sniff-count").textContent = String(items.length);

  const rows = items.map((item) => {
    const row = el("div", "sniff-item");
    const meta = el("div", "sniff-meta");
    const name = el("div", "sniff-name", item.filename);
    name.title = item.filename;
    meta.append(name, el("div", "sniff-sub", `${item.kind}${item.size ? ` · ${formatBytes(item.size)}` : ""}`));
    const get = el("button", "dl-mini", "Get");
    get.addEventListener("click", async () => {
      get.disabled = true;
      const r = await send({
        type: "download",
        url: item.url,
        filename: item.filename,
        referer: pageUrl(),
        forceMedia: item.isStream ? true : null,
      });
      get.textContent = r && r.ok ? "Sent" : r && r.duplicate ? "In list" : "Error";
      get.title = r && !r.ok && !r.duplicate && r.error ? r.error : "";
      if (!(r && (r.ok || r.duplicate))) get.disabled = false;
    });
    row.append(meta, get);
    return row;
  });
  $("sniff-list").replaceChildren(...rows);
}

// ───────────────────────────── buttons ─────────────────────────────

function bindActions() {
  const msg = $("action-msg");
  for (const id of ["send-links", "send-selection", "send-page"]) $(id).disabled = !isWebPage();

  $("send-links").addEventListener("click", async () => {
    const res = await send({ type: "collect-links", tabId: currentTab.id, mode: "files" });
    const [text, bad] = verdict(res, `Sent ${res && res.count} link${res && res.count === 1 ? "" : "s"} to 4RT`);
    say(msg, text, bad);
  });
  $("send-selection").addEventListener("click", async () => {
    const res = await send({ type: "collect-links", tabId: currentTab.id, mode: "selection" });
    const [text, bad] = verdict(res, `Sent ${res && res.count} link${res && res.count === 1 ? "" : "s"} to 4RT`);
    say(msg, text, bad);
  });
  $("send-page").addEventListener("click", () => openInApp(pageUrl(), msg));
}

// ───────────────────────────── start ─────────────────────────────

async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tab || null;
  bindActions();
  bindToggles();
  showConnection();

  if (!isWebPage()) return;
  const info = FourRT.classify(pageUrl());
  if (info) showMediaPage(info);
  showSniffed();
}

init();
