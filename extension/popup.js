// The toolbar popup. Every piece of text that comes from a page or from the network (page titles,
// file names, sizes) is put in place with textContent — nothing here is ever parsed as HTML.
"use strict";

const FourRT = globalThis.FourRT;
const { el, icon, button, send, say, verdict, formatBytes } = FourRT;
const $ = (id) => document.getElementById(id);

let currentTab = null;
let bridgeVersion = 0;
const pageUrl = () => (currentTab && currentTab.url) || "";
const isWebPage = () => /^https?:\/\//i.test(pageUrl());

const tabMsg = () => ($("tab-downloads").hidden ? $("action-msg") : $("dl-msg"));

// ───────────────────────────── connection ─────────────────────────────

async function showConnection() {
  const pill = $("status");
  const notice = $("notice");
  const res = await send({ type: "ping" });
  if (res && res.ok) {
    $("status-text").textContent = `Connected`;
    pill.className = "pill online";
    pill.title = `127.0.0.1:${res.port}`;
    $("version").textContent = res.version ? `4RT ${res.version}` : "Browser bridge";
    bridgeVersion = res.bridge || 1;
    if (res.theme) FourRT.applyTheme(res.theme);
    if (bridgeVersion < 2) {
      notice.textContent = "This 4RT is older than the extension. Update the app to use magnet links and \"send all links\".";
      notice.hidden = false;
    }
  } else {
    $("status-text").textContent = "App offline";
    pill.className = "pill offline";
    pill.title = "";
    notice.textContent = "4RT is not running. Start the app, then open this popup again.";
    notice.hidden = false;
  }
  return Boolean(res && res.ok);
}

async function showSiteAccess() {
  if (await FourRT.hasSiteAccess()) return;
  $("perm").hidden = false;
  $("grant").addEventListener("click", async () => {
    if (await FourRT.askSiteAccess()) $("perm").hidden = true;
  });
}

async function bindToggles() {
  const s = FourRT.normalizeSettings(await chrome.storage.local.get(Object.keys(FourRT.DEFAULTS)));
  $("intercept").checked = s.intercept;
  $("magnets").checked = s.magnets;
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

async function sendMedia(mode, quality) {
  if (!isWebPage()) return;
  const res = await send({ type: "download", url: pageUrl(), referer: pageUrl(), forceMedia: true, mediaOptions: FourRT.mediaOptions(mode, quality) });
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
  b.type = "button";
  b.addEventListener("click", () => sendMedia(mode, quality));
  return b;
}

function group(title, buttons) {
  const box = el("div");
  const grid = el("div", "grid");
  grid.append(...buttons);
  box.append(el("div", "group-title", title), grid);
  return box;
}

/** `probe` is what 4RT reported for the page (or null while it is still being asked). */
function renderPresets(info, probe) {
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

  const more = button("btn small", "open", "Sizes and options in 4RT");
  more.addEventListener("click", () => openInApp(pageUrl(), $("feedback")));

  const stack = el("div", "stack");
  // Music sites have no video to choose a resolution for: only the audio quality is offered.
  stack.append(...(info.audioFirst ? [group("Audio (MP3)", audioButtons)] : [group("Video (MP4)", videoButtons), group("Audio (MP3)", audioButtons)]), more);
  $("presets").replaceChildren(stack);
}

function renderOriginalOnly() {
  const main = button("btn primary", "download", "Download original (MP4)");
  main.addEventListener("click", () => sendMedia("auto", "best"));
  const audio = button("btn", "film", "Audio only (MP3)");
  audio.addEventListener("click", () => sendMedia("audio", "192"));
  const more = button("btn", "open", "More options in 4RT…");
  more.addEventListener("click", () => openInApp(pageUrl(), $("feedback")));
  const stack = el("div", "stack");
  stack.append(main, audio, more);
  $("presets").replaceChildren(stack);
}

async function showMediaPage(info) {
  $("page-section").hidden = false;
  $("site-badge").textContent = info.site;
  $("page-title").textContent = (currentTab && currentTab.title) || pageUrl();

  if (info.autoOriginal) return renderOriginalOnly();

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
  if (!items.length) return false;
  $("sniff-section").hidden = false;
  $("sniff-count").textContent = String(items.length);

  const rows = items.map((item) => {
    const row = el("div", "sniff-item");
    const meta = el("div", "sniff-meta");
    const name = el("div", "sniff-name", item.filename);
    name.title = item.filename;
    meta.append(name, el("div", "sniff-sub", `${item.kind}${item.size ? ` · ${formatBytes(item.size)}` : ""}`));
    const get = button("btn small", "download", "Get");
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
  return true;
}

// ───────────────────────────── page actions ─────────────────────────────

function bindActions() {
  const msg = $("action-msg");
  const defs = [
    ["link", "Send the file links of this page", () => send({ type: "collect-links", tabId: currentTab.id, mode: "files" })],
    ["text", "Send the links in the selected text", () => send({ type: "collect-links", tabId: currentTab.id, mode: "selection" })],
  ];
  const nodes = [];
  for (const [ic, label, run] of defs) {
    const b = button("btn action", ic, label);
    b.disabled = !isWebPage();
    b.addEventListener("click", async () => {
      const res = await run();
      const n = res && res.count;
      const [text, bad] = verdict(res, `Sent ${n} link${n === 1 ? "" : "s"} to 4RT`);
      say(msg, text, bad);
    });
    nodes.push(b);
  }
  const open = button("btn action", "globe", "Open this page in 4RT");
  open.disabled = !isWebPage();
  open.addEventListener("click", () => openInApp(pageUrl(), msg));
  $("actions").replaceChildren(...nodes, open);
}

// ───────────────────────────── the downloads tab ─────────────────────────────

const rows = new Map(); // id → { node, parts }
let polling = null;
let lastList = null;

function statusIcon(d) {
  if (d.status === "completed") return "check";
  if (d.status === "error") return "alert";
  if (d.status === "paused" || d.status === "pausing") return "pause";
  if (d.status === "queued") return "clock";
  if (d.torrent) return "magnet";
  return d.media ? "film" : "download";
}

function control(action, id, done) {
  send({ type: "control", action, id }).then((res) => {
    if (!(res && res.ok)) say(tabMsg(), (res && res.error) || "4RT did not answer", true);
    refreshDownloads();
    if (done) done(res);
  });
}

function buildRow(d) {
  const node = el("div", "dl");
  const ic = el("div", "dl-ic");
  const main = el("div", "dl-main");
  const name = el("div", "dl-name");
  const bar = el("div", "dl-bar");
  const fill = el("div", "dl-fill");
  bar.append(fill);
  const sub = el("div", "dl-sub");
  main.append(name, bar, sub);
  const actions = el("div", "dl-actions");
  node.append(ic, main, actions);
  return { node, ic, name, bar, fill, sub, actions, sig: "", id: d.id };
}

function paintRow(r, d) {
  r.node.dataset.status = d.status;
  r.name.textContent = d.filename || "download";
  r.name.title = d.filename || "";
  const pct = d.status === "completed" ? 100 : d.total > 0 ? Math.min(100, (d.done / d.total) * 100) : 0;
  r.fill.style.width = `${pct}%`;
  r.bar.hidden = d.status === "completed" || !(d.total > 0);
  const text = FourRT.describeDownload(d);
  r.sub.textContent = text;
  r.sub.title = text;

  const sig = `${d.status}|${statusIcon(d)}`;
  if (sig === r.sig) return;
  r.sig = sig;
  r.ic.replaceChildren(icon(statusIcon(d)));
  const buttons = [];
  if (d.status === "completed") {
    buttons.push(button("icon-btn", "file", "", "Open file"), button("icon-btn", "folder", "", "Show in folder"));
    buttons[0].addEventListener("click", () => control("open", d.id, (res) => res && res.ok && window.close()));
    buttons[1].addEventListener("click", () => control("reveal", d.id, (res) => res && res.ok && window.close()));
  } else {
    const resumable = d.status === "paused" || d.status === "error";
    const toggle = button("icon-btn", resumable ? "play" : "pause", "", resumable ? "Resume" : "Pause");
    toggle.disabled = d.status === "pausing";
    toggle.addEventListener("click", () => control(resumable ? "resume" : "pause", d.id));
    const folder = button("icon-btn", "folder", "", "Show in folder");
    folder.addEventListener("click", () => control("reveal", d.id));
    buttons.push(toggle, folder);
  }
  r.actions.replaceChildren(...buttons);
}

function renderDownloads(res) {
  const list = $("dl-list");
  const items = res.items || [];
  const active = res.active || 0;
  $("dl-count").textContent = active ? String(active) : "";
  $("sum-speed").textContent = res.speed > 0 ? `↓ ${FourRT.formatSpeed(res.speed)}` : active ? "Starting…" : "Idle";
  $("sum-sub").textContent = `${active} active · ${res.total} in your list`;
  $("pause-all").disabled = !active;
  $("resume-all").disabled = !items.some((d) => d.status === "paused" || d.status === "error");

  const seen = new Set();
  const ordered = [];
  for (const d of items) {
    seen.add(d.id);
    let r = rows.get(d.id);
    if (!r) {
      r = buildRow(d);
      rows.set(d.id, r);
    }
    paintRow(r, d);
    ordered.push(r.node);
  }
  for (const [id, r] of rows) {
    if (!seen.has(id)) {
      r.node.remove();
      rows.delete(id);
    }
  }
  // keep the on-screen order the app's order (active first) without rebuilding the rows
  ordered.forEach((node, i) => {
    if (list.children[i] !== node) list.insertBefore(node, list.children[i] || null);
  });
  showEmpty(items.length ? null : "Nothing downloaded yet.\nRight-click a link and choose “Download with 4RT”.");
}

function showEmpty(text) {
  const empty = $("dl-empty");
  empty.hidden = text == null;
  $("dl-list").hidden = text != null;
  if (text != null) {
    const lines = text.split("\n");
    empty.replaceChildren(icon("download"), el("div", null, lines[0]), ...(lines[1] ? [el("div", null, lines[1])] : []));
  }
}

async function refreshDownloads() {
  if (bridgeVersion && bridgeVersion < 3) {
    $("sum-speed").textContent = "–";
    $("sum-sub").textContent = "";
    $("pause-all").disabled = $("resume-all").disabled = true;
    showEmpty("Update the 4RT app to see your downloads here.");
    return;
  }
  const res = await send({ type: "downloads" });
  if (!res || !res.ok) {
    $("sum-speed").textContent = "–";
    $("sum-sub").textContent = "";
    $("pause-all").disabled = $("resume-all").disabled = true;
    showEmpty(res && res.offline ? "4RT is not running.\nStart the app to see your downloads." : (res && res.error) || "4RT did not answer.");
    return;
  }
  lastList = res;
  renderDownloads(res);
}

function startPolling() {
  refreshDownloads();
  clearInterval(polling);
  polling = setInterval(refreshDownloads, 1000);
}

function selectTab(name) {
  for (const t of ["page", "downloads"]) {
    $(`tab-${t}`).hidden = t !== name;
    $(`tab-btn-${t}`).setAttribute("aria-selected", String(t === name));
  }
  chrome.storage.local.set({ popupTab: name }).catch(() => {});
  if (name === "downloads") startPolling();
  else {
    clearInterval(polling);
    polling = null;
  }
}

// ───────────────────────────── start ─────────────────────────────

async function init() {
  await FourRT.wearSavedTheme();
  $("open-app").append(icon("open"));
  $("open-options").append(icon("sliders"));
  $("open-options").addEventListener("click", () => {
    chrome.runtime.openOptionsPage();
    window.close();
  });
  $("open-app").addEventListener("click", () =>
    send({ type: "control", action: "show" }).then((res) => (res && res.ok ? window.close() : say(tabMsg(), (res && res.error) || "4RT did not answer", true)))
  );
  for (const t of ["page", "downloads"]) $(`tab-btn-${t}`).addEventListener("click", () => selectTab(t));
  $("pause-all").addEventListener("click", () => control("pause_all", null));
  $("resume-all").addEventListener("click", () => control("resume_all", null));

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tab || null;
  bindActions();
  bindToggles();
  showSiteAccess();
  const online = await showConnection();

  let pageHasStuff = false;
  if (isWebPage()) {
    const info = FourRT.classify(pageUrl());
    if (info) {
      showMediaPage(info);
      pageHasStuff = true;
    }
    pageHasStuff = (await showSniffed()) || pageHasStuff;
  }
  // The tab last used wins; on a first visit the downloads are the more useful view when the page has nothing to offer.
  const saved = (await chrome.storage.local.get("popupTab")).popupTab;
  selectTab(saved || (pageHasStuff || !online ? "page" : "downloads"));
  if ($("tab-downloads").hidden) refreshCount();
}

/** The number on the Downloads tab, even while the other tab is showing. */
async function refreshCount() {
  if (bridgeVersion && bridgeVersion < 3) return;
  const res = await send({ type: "downloads" });
  if (res && res.ok) $("dl-count").textContent = res.active ? String(res.active) : "";
}

init();
