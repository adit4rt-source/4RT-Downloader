/* 4RT — "Add download": the dialog (direct / media / torrent / batch), the quick bar,
   paste and drag-and-drop. */
(function () {
  "use strict";

  const RT = window.RT;
  const U = RT.util;
  const $ = RT.$;
  const S = RT.state;
  const qsa = (sel, root) => [...(root || document).querySelectorAll(sel)];

  const TABS = ["direct", "media", "torrent", "batch"];
  const MAX_BATCH = 1000;

  const A = {
    tab: "direct",
    lastKind: null,
    seq: 0, // bumped whenever a running probe must be forgotten
    mediaMode: "auto",
    dir: null,
    busy: false,
    probeTimer: null,
    torrent: { b64: null, fileName: "", meta: null, selected: new Set(), state: "idle", error: "", t0: 0, timer: null },
  };

  // ───────────────────────────── small helpers ─────────────────────────────

  const single = () => $("add-url-single").value.trim();

  function showError(msg) {
    const e = $("add-error");
    e.textContent = msg || "";
    e.hidden = !msg;
  }

  function setPill(el, label) {
    el.hidden = !label;
    if (label) el.textContent = label;
  }

  function collectHeaders() {
    const h = {};
    const referer = $("add-referer").value.trim();
    const cookie = $("add-cookie").value.trim();
    const auth = $("add-auth").value.trim();
    const user = $("add-user").value.trim();
    const pass = $("add-pass").value;
    if (referer) h.referer = referer;
    if (cookie) h.cookie = cookie;
    if (auth) h.authorization = auth;
    else if (user) h.authorization = U.toBasicAuth(user, pass);
    return Object.keys(h).length ? h : null;
  }

  // ───────────────────────────── tabs ─────────────────────────────

  const LABELS = {
    direct: ["Link", "https://…", "Check link", "Start download"],
    media: ["Link of the video or audio", "https://www.youtube.com/watch?v=…", "Check link", "Start download"],
    torrent: ["Magnet link or .torrent link", "magnet:?xt=urn:btih:…", "Check torrent", "Start download"],
    batch: ["", "", "", "Add all"],
  };

  function setTab(tab, opts) {
    if (!TABS.includes(tab)) tab = "direct";
    A.tab = tab;
    qsa("[data-add-tab]").forEach((b) => {
      const on = b.dataset.addTab === tab;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    for (const t of ["direct", "media", "torrent"]) $(`panel-${t}`).hidden = t !== tab;
    $("add-single-url-wrap").hidden = tab === "batch";
    $("add-batch-url-wrap").hidden = tab !== "batch";
    const [label, placeholder, probeLabel] = LABELS[tab];
    RT.setText($("add-link-label"), label);
    $("add-url-single").placeholder = placeholder;
    RT.setText($("btn-probe"), probeLabel);
    $("probe-card").hidden = true;
    showError("");
    updateSubmit();
    updatePill();
    if (tab === "media") syncMediaUi();
    if (!(opts && opts.noProbe)) scheduleProbe(0);
  }

  function updatePill() {
    if (A.tab === "batch") return setPill($("add-detected-source"), "");
    const src = A.torrent.b64 && A.tab === "torrent" ? { label: "Torrent" } : U.detectSource(single());
    setPill($("add-detected-source"), src ? src.label : "");
  }

  function updateSubmit() {
    const btn = $("add-submit-btn");
    let label = LABELS[A.tab][3];
    if (A.tab === "torrent") {
      const t = A.torrent;
      if (t.state === "loading") label = "Add without waiting";
      else if (t.state === "error" && !t.hard) label = "Add anyway";
      else if (t.state === "ready" && t.selected.size < (t.meta ? t.meta.files.length : 0)) label = "Download selected";
    }
    if (A.tab === "batch") {
      const n = U.parseUrlList($("add-url-batch").value, MAX_BATCH).urls.length;
      label = n ? `Add ${n} ${n === 1 ? "download" : "downloads"}` : "Add all";
    }
    RT.setText(btn, label);
    const blocked = A.tab === "torrent" && A.torrent.state === "error" && A.torrent.hard;
    btn.disabled = A.busy || blocked;
    $("add-later-btn").disabled = A.busy || blocked;
  }

  // ───────────────────────────── opening ─────────────────────────────

  function resetForm() {
    A.seq++;
    clearInterval(A.torrent.timer);
    A.torrent = { b64: null, fileName: "", meta: null, selected: new Set(), state: "idle", error: "", hard: false, t0: 0, timer: null };
    A.lastKind = null;
    A.busy = false;
    A.dir = null;
    A.mediaMode = "auto";
    $("form-add").reset();
    $("add-url-single").value = "";
    $("add-url-batch").value = "";
    $("add-error").hidden = true;
    $("probe-card").hidden = true;
    $("torrent-card").hidden = true;
    RT.setText($("torrent-picked-name"), "");
    $("torrent-hint").hidden = false;
    $("add-filename").placeholder = "Detected automatically";
    const conns = String(S.settings.max_connections || 8);
    const sel = $("add-connections");
    if (![...sel.options].some((o) => o.value === conns)) sel.add(new Option(conns, conns));
    sel.value = conns;
    const q = S.settings.ytdlp_quality || "1080";
    $("media-quality").value = [...$("media-quality").options].some((o) => o.value === q) ? q : "1080";
    setMediaMode("auto");
    syncPresetsFromSelect();
    resetPresetInfo();
    refreshDirUi();
    updateBatchSummary();
  }

  /**
   * opts: `{ url }`, `{ urls }`, `{ torrentB64, torrentName }` or nothing.
   * Picks the right tab by itself and starts checking the link.
   */
  function open(opts) {
    const o = opts || {};
    resetForm();
    RT.openModal("modal-add", "add-url-single");
    if (o.torrentB64) {
      setTab("torrent", { noProbe: true });
      loadTorrentFile(o.torrentName || "file.torrent", o.torrentB64);
    } else if (o.urls && o.urls.length > 1) {
      $("add-url-batch").value = o.urls.join("\n");
      setTab("batch", { noProbe: true });
      updateBatchSummary();
      updateSubmit();
      $("add-url-batch").focus();
    } else {
      const url = (o.url || (o.urls && o.urls[0]) || "").trim();
      $("add-url-single").value = url;
      A.lastKind = null;
      setTab("direct", { noProbe: true });
      if (url) {
        autoTab(url);
        scheduleProbe(0);
      } else {
        $("add-url-single").focus();
      }
    }
    updatePill();
  }
  RT.openAdd = open;

  function autoTab(url) {
    const src = U.detectSource(url);
    if (!src) return;
    const kind = src.isTorrent ? "torrent" : src.isMedia ? "media" : "direct";
    const prev = A.lastKind;
    A.lastKind = kind;
    if (kind === "torrent" || kind === "media") {
      if (A.tab !== kind) setTab(kind, { noProbe: true });
      if (kind === "media") applySourceDefaults(src);
    } else if (A.tab === "torrent" || prev === "media" || prev === "torrent") {
      if (A.tab !== "direct") setTab("direct", { noProbe: true });
    }
  }

  qsa("[data-add-tab]").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.addTab)));

  // ───────────────────────────── probing ─────────────────────────────

  function scheduleProbe(delay) {
    clearTimeout(A.probeTimer);
    if (A.tab === "batch") return;
    A.probeTimer = setTimeout(runProbe, delay == null ? 450 : delay);
  }

  function runProbe() {
    const url = single();
    A.seq++;
    $("probe-card").hidden = true;
    showError("");
    if (A.tab === "torrent") {
      if (A.torrent.b64) return; // a picked file is probed when it is loaded
      if (!url) return resetTorrentCard();
      if (!U.isTorrentSource(url) && !U.isHttpUrl(url)) return resetTorrentCard();
      return probeTorrent(url, null);
    }
    if (!url || !U.isHttpUrl(url)) return;
    if (A.tab === "media") return probeMedia(url);
    return probeDirect(url);
  }

  function probeCard(o) {
    const card = $("probe-card");
    card.hidden = false;
    card.classList.toggle("loading", !!o.loading);
    const thumb = $("probe-thumb");
    thumb.hidden = !o.thumb;
    if (o.thumb) thumb.src = o.thumb;
    else thumb.removeAttribute("src");
    const badge = $("probe-badge");
    badge.hidden = !!o.thumb;
    badge.firstElementChild.textContent = o.badge || "FILE";
    RT.setText($("probe-title"), o.title || "");
    RT.setText($("probe-sub"), o.sub || "");
    const warn = $("probe-warn");
    warn.hidden = !o.warn;
    warn.textContent = o.warn || "";
  }

  async function probeDirect(url) {
    const seq = A.seq;
    probeCard({ loading: true, title: "Checking link…", sub: U.hostOf(url) });
    let r;
    try {
      r = await RT.invoke("probe_url", { url, headers: collectHeaders() });
    } catch (e) {
      if (seq !== A.seq) return;
      probeCard({ badge: "?", title: "Could not check this link", sub: "You can still try to download it.", warn: RT.errorText(e) });
      return;
    }
    if (seq !== A.seq) return;
    if (r.is_torrent) {
      setTab("torrent", { noProbe: true });
      probeTorrent(url, null);
      return;
    }
    const html = U.looksLikeHtml(r.content_type);
    probeCard({
      badge: U.fileExt(r.filename) || "FILE",
      title: r.filename || "Unknown file",
      sub: [U.formatBytes(r.total_bytes, "Size unknown"), r.supports_ranges ? "resumable · multi-connection" : "single connection", r.source_label && r.source_label !== "HTTP" ? r.source_label : ""].filter(Boolean).join(" · "),
      warn: html ? "This link opens a web page, not a file. If it is a video page, use the Media / social tab." : "",
    });
    if (!$("add-filename").value) $("add-filename").placeholder = r.filename || "Detected automatically";
  }

  const presetInfo = { video: {}, audio: {} };

  async function probeMedia(url) {
    const seq = A.seq;
    probeCard({ loading: true, title: "Reading the page…", sub: "This can take a few seconds" });
    resetPresetInfo();
    const cookies = $("media-cookies").value;
    let r;
    try {
      r = await RT.invoke("probe_media", { url, cookiesBrowser: cookies && cookies !== "none" ? cookies : null });
    } catch (e) {
      if (seq !== A.seq) return;
      probeCard({ badge: "!", title: "Could not read this link", sub: "You can still try: some sites only work when you start the download.", warn: RT.errorText(e) });
      return;
    }
    if (seq !== A.seq) return;
    const meta = [r.uploader, r.duration ? U.formatClock(r.duration) : "", r.extractor].filter(Boolean).join(" · ");
    const src = U.detectSource(url);
    probeCard({
      thumb: r.thumbnail || "",
      badge: src && src.audioFirst ? "AUDIO" : "VIDEO",
      title: r.title || "Untitled",
      sub: meta,
      warn: r.is_playlist ? "This is a playlist — tick “Whole playlist” to download all of it." : "",
    });
    for (const p of r.presets || []) {
      presetInfo[p.kind === "audio" ? "audio" : "video"][p.quality] = p;
    }
    applyPresetInfo();
  }

  // ───────────────────────────── media options ─────────────────────────────

  function applySourceDefaults(src) {
    if (src.audioFirst) setMediaMode("audio");
    else if (A.mediaMode === "audio" && !src.audioFirst) setMediaMode("auto");
    if (src.autoOriginal) {
      $("media-quality").value = "best";
      syncPresetsFromSelect();
    }
  }

  function setMediaMode(mode) {
    A.mediaMode = mode;
    qsa("[data-media-mode]").forEach((b) => b.classList.toggle("active", b.dataset.mediaMode === mode));
    syncMediaUi();
  }

  function syncMediaUi() {
    const audio = A.mediaMode === "audio";
    $("preset-video-group").hidden = audio;
    $("preset-audio-group").hidden = !audio;
    $("media-video-row").hidden = audio;
    $("media-audio-row").hidden = !audio;
  }

  function syncPresetsFromSelect() {
    const q = $("media-quality").value;
    qsa('[data-preset-kind="video"]').forEach((b) => b.classList.toggle("active", b.dataset.presetQ === q));
    const br = $("media-abitrate").value;
    qsa('[data-preset-kind="audio"]').forEach((b) => b.classList.toggle("active", b.dataset.presetQ === br));
  }

  function resetPresetInfo() {
    presetInfo.video = {};
    presetInfo.audio = {};
    qsa(".preset-btn").forEach((b) => {
      b.disabled = false;
      b.classList.remove("unavailable");
      const small = b.querySelector("small");
      if (small && small.dataset.base) small.textContent = small.dataset.base;
    });
  }

  function applyPresetInfo() {
    qsa(".preset-btn").forEach((b) => {
      const small = b.querySelector("small");
      if (small && !small.dataset.base) small.dataset.base = small.textContent;
      const p = presetInfo[b.dataset.presetKind][b.dataset.presetQ];
      if (!p) return;
      b.classList.toggle("unavailable", !p.available);
      b.title = p.available ? p.label : "Not offered by this video";
      if (small) small.textContent = p.available && p.est_bytes ? `~${U.formatBytes(p.est_bytes)}` : small.dataset.base;
    });
  }

  qsa("[data-media-mode]").forEach((b) => b.addEventListener("click", () => setMediaMode(b.dataset.mediaMode)));
  qsa(".preset-btn").forEach((b) =>
    b.addEventListener("click", () => {
      if (b.dataset.presetKind === "audio") {
        $("media-abitrate").value = b.dataset.presetQ;
        if (A.mediaMode !== "audio") setMediaMode("audio");
      } else {
        $("media-quality").value = b.dataset.presetQ;
        if (A.mediaMode === "audio") setMediaMode("auto");
      }
      syncPresetsFromSelect();
    })
  );
  $("media-quality").addEventListener("change", syncPresetsFromSelect);
  $("media-abitrate").addEventListener("change", syncPresetsFromSelect);
  $("media-cookies").addEventListener("change", () => A.tab === "media" && scheduleProbe(0));

  function mediaOptions() {
    const audio = A.mediaMode === "audio";
    const clean = (id) => $(id).value.trim() || null;
    const cookies = $("media-cookies").value;
    return {
      mode: A.mediaMode,
      quality: $("media-quality").value,
      video_format: $("media-vfmt").value,
      audio_format: $("media-afmt").value,
      audio_bitrate: $("media-abitrate").value,
      subtitles: $("media-subs").checked && !audio,
      playlist: $("media-playlist").checked,
      clip_start: clean("media-start"),
      clip_end: clean("media-end"),
      cookies_browser: cookies && cookies !== "none" ? cookies : null,
    };
  }

  // ───────────────────────────── torrent tab ─────────────────────────────

  // Problems with the link itself: adding it anyway would only fail the same way.
  // (A metadata time-out is different: the peers may show up later, so adding stays possible.)
  const HARD_TORRENT_ERROR = /not a valid|no info-?hash|is empty|too large|does not match|BitTorrent v2|DHT is not available|HTTP 4\d\d|web page|HTML/i;

  function resetTorrentCard() {
    A.torrent.meta = null;
    A.torrent.state = "idle";
    A.torrent.hard = false;
    A.torrent.selected = new Set();
    clearInterval(A.torrent.timer);
    $("torrent-card").hidden = true;
    $("torrent-hint").hidden = false;
    updateSubmit();
  }

  function torrentStatus(text, kind) {
    const el = $("torrent-status");
    el.hidden = !text;
    el.className = `torrent-status${kind ? " " + kind : ""}`;
    el.textContent = text || "";
  }

  async function probeTorrent(source, b64) {
    const seq = A.seq;
    const t = A.torrent;
    clearInterval(t.timer);
    t.meta = null;
    t.selected = new Set();
    t.state = "loading";
    t.hard = false;
    t.t0 = Date.now();
    $("torrent-hint").hidden = true;
    $("torrent-card").hidden = false;
    $("torrent-files-head").hidden = true;
    $("torrent-files").hidden = true;
    const name = b64 ? t.fileName : U.magnetName(source) || (U.isMagnet(source) ? "Magnet link" : U.hostOf(source));
    RT.setText($("torrent-name"), name || "Torrent");
    RT.setText($("torrent-meta"), U.isMagnet(source) ? (U.magnetHash(source) || "").slice(0, 16) : "");
    const tick = () => {
      const s = Math.round((Date.now() - t.t0) / 1000);
      torrentStatus(b64 || !U.isMagnet(source) ? "Reading the torrent…" : `Fetching the file list from peers… ${s}s — this can take up to a minute. You can also add it now and 4RT keeps looking.`, "loading");
    };
    tick();
    t.timer = setInterval(tick, 1000);
    updateSubmit();
    let r;
    try {
      r = await RT.invoke("probe_torrent", { source: source || "", torrentB64: b64 || null, headers: collectHeaders() });
    } catch (e) {
      if (seq !== A.seq) return;
      clearInterval(t.timer);
      t.state = "error";
      t.error = RT.errorText(e);
      t.hard = HARD_TORRENT_ERROR.test(t.error);
      const stop = /[.!?]$/.test(t.error) ? "" : ".";
      torrentStatus(t.hard ? t.error : `${t.error}${stop} You can still add it: 4RT keeps looking for peers in the background.`, "error");
      updateSubmit();
      return;
    }
    if (seq !== A.seq) return;
    clearInterval(t.timer);
    t.meta = r;
    t.state = "ready";
    t.selected = new Set(r.files.map((f) => f.index));
    torrentStatus(r.private ? "Private torrent — trackers are used, DHT and peer exchange are off for it." : "", r.private ? "info" : "");
    $("torrent-hint").hidden = true;
    RT.setText($("torrent-name"), r.name || "Torrent");
    renderTorrentFiles();
    updateSubmit();
  }

  function renderTorrentFiles() {
    const meta = A.torrent.meta;
    if (!meta) return;
    const list = $("torrent-files");
    list.textContent = "";
    const many = meta.files.length > 1;
    $("torrent-files-head").hidden = !many;
    list.hidden = !many;
    if (many) {
      const frag = document.createDocumentFragment();
      for (const f of meta.files) {
        const row = RT.el("label", "tf-row");
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.dataset.index = String(f.index);
        cb.checked = A.torrent.selected.has(f.index);
        const name = RT.el("span", "tf-name truncate");
        const slash = f.path.lastIndexOf("/");
        if (slash >= 0) name.appendChild(RT.el("span", "tf-dir", f.path.slice(0, slash + 1)));
        name.appendChild(document.createTextNode(f.path.slice(slash + 1)));
        name.title = f.path;
        row.append(cb, name, RT.el("span", "tf-size tabular", U.formatBytes(f.size)));
        frag.appendChild(row);
      }
      list.appendChild(frag);
    }
    updateTorrentSummary();
  }

  function updateTorrentSummary() {
    const meta = A.torrent.meta;
    if (!meta) return;
    const sel = meta.files.filter((f) => A.torrent.selected.has(f.index));
    const bytes = sel.reduce((s, f) => s + f.size, 0);
    RT.setText($("torrent-meta"), `${meta.files.length} ${meta.files.length === 1 ? "file" : "files"} · ${U.formatBytes(meta.total_bytes)}${meta.info_hash ? " · " + meta.info_hash.slice(0, 8) : ""}`);
    RT.setText($("torrent-selected"), `${sel.length} of ${meta.files.length} selected · ${U.formatBytes(bytes)}`);
    const all = $("torrent-all");
    all.checked = sel.length === meta.files.length;
    all.indeterminate = sel.length > 0 && sel.length < meta.files.length;
    updateSubmit();
  }

  $("torrent-files").addEventListener("change", (e) => {
    const cb = e.target.closest('input[type="checkbox"]');
    if (!cb) return;
    const i = Number(cb.dataset.index);
    if (cb.checked) A.torrent.selected.add(i);
    else A.torrent.selected.delete(i);
    updateTorrentSummary();
  });

  $("torrent-all").addEventListener("change", (e) => {
    const meta = A.torrent.meta;
    if (!meta) return;
    A.torrent.selected = new Set(e.target.checked ? meta.files.map((f) => f.index) : []);
    qsa('#torrent-files input[type="checkbox"]').forEach((cb) => (cb.checked = e.target.checked));
    updateTorrentSummary();
  });

  async function loadTorrentFile(name, b64) {
    A.seq++;
    A.torrent.b64 = b64;
    A.torrent.fileName = name;
    $("add-url-single").value = "";
    RT.setText($("torrent-picked-name"), name);
    updatePill();
    await probeTorrent("", b64);
  }

  $("btn-pick-torrent").addEventListener("click", async () => {
    const picked = await RT.safe(RT.invoke("pick_torrent_file"));
    if (picked) await loadTorrentFile(picked.name, picked.b64);
  });

  // ───────────────────────────── batch tab ─────────────────────────────

  function updateBatchSummary() {
    const r = U.parseUrlList($("add-url-batch").value, MAX_BATCH);
    const el = $("batch-summary");
    if (!$("add-url-batch").value.trim()) {
      el.innerHTML = "Tip: <code>[001-050]</code> in a link expands to 50 links. Direct files, media links and magnets can be mixed.";
      return;
    }
    const kinds = { torrent: 0, media: 0, direct: 0 };
    for (const u of r.urls) {
      const s = U.detectSource(u);
      kinds[s && s.isTorrent ? "torrent" : s && s.isMedia ? "media" : "direct"] += 1;
    }
    const parts = [];
    if (kinds.direct) parts.push(`${kinds.direct} ${kinds.direct === 1 ? "file" : "files"}`);
    if (kinds.media) parts.push(`${kinds.media} media`);
    if (kinds.torrent) parts.push(`${kinds.torrent} ${kinds.torrent === 1 ? "torrent (all files)" : "torrents (all files)"}`);
    let text = `${r.urls.length} ${r.urls.length === 1 ? "link" : "links"}${parts.length ? ": " + parts.join(", ") : ""}.`;
    if (r.expandedFrom) text += ` ${r.expandedFrom} pattern${r.expandedFrom === 1 ? "" : "s"} expanded.`;
    if (r.invalid) text += ` ${r.invalid} ${r.invalid === 1 ? "line" : "lines"} without a link ignored.`;
    if (r.tooMany) text += ` Only the first ${MAX_BATCH} are used.`;
    el.textContent = text;
  }

  $("add-url-batch").addEventListener("input", () => {
    updateBatchSummary();
    updateSubmit();
  });
  $("add-url-batch").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      $("form-add").requestSubmit();
    }
  });
  $("btn-load-txt").addEventListener("click", () => $("batch-file-input").click());
  $("batch-file-input").addEventListener("change", async (e) => {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file) return;
    try {
      const text = await RT.readFileAsText(file);
      const box = $("add-url-batch");
      box.value = (box.value.trim() ? box.value.trimEnd() + "\n" : "") + text.trim() + "\n";
      updateBatchSummary();
      updateSubmit();
    } catch (err) {
      RT.toast(RT.errorText(err), "error");
    }
  });

  // ───────────────────────────── folder ─────────────────────────────

  function refreshDirUi() {
    const custom = !!A.dir;
    $("add-dir").value = A.dir || "";
    $("add-dir").placeholder = S.settings.download_dir || "Default folder";
    $("add-reset-dir").hidden = !custom;
    RT.setText(
      $("add-dir-hint"),
      custom ? "Saved exactly here." : S.settings.auto_categorize ? "Saved in the default folder, sorted into Video, Music, Documents… sub-folders." : ""
    );
  }

  $("add-pick-dir").addEventListener("click", async () => {
    const dir = await RT.safe(RT.invoke("pick_folder"));
    if (dir) {
      A.dir = dir;
      refreshDirUi();
    }
  });
  $("add-reset-dir").addEventListener("click", () => {
    A.dir = null;
    refreshDirUi();
  });

  // ───────────────────────────── URL field ─────────────────────────────

  $("add-url-single").addEventListener("input", () => {
    const text = $("add-url-single").value;
    // A pasted list of links belongs in the Batch tab.
    const found = U.extractUrls(text);
    if (found.length > 1) {
      $("add-url-batch").value = found.join("\n");
      $("add-url-single").value = "";
      setTab("batch", { noProbe: true });
      updateBatchSummary();
      updateSubmit();
      return;
    }
    if (A.torrent.b64 && text.trim()) {
      A.torrent.b64 = null;
      A.torrent.fileName = "";
      RT.setText($("torrent-picked-name"), "");
    }
    A.seq++;
    showError("");
    updatePill();
    autoTab(text.trim());
    scheduleProbe(450);
  });
  $("btn-probe").addEventListener("click", () => scheduleProbe(0));

  // ───────────────────────────── submit ─────────────────────────────

  function buildRequest(later) {
    const base = {};
    if (A.dir) base.save_dir = A.dir;
    if (later) base.start_paused = true;
    const url = single();
    switch (A.tab) {
      case "direct": {
        if (!U.isHttpUrl(url)) throw new Error(url ? "That is not a valid link. It must start with http:// or https://" : "Paste a link first.");
        const name = $("add-filename").value.trim();
        return Object.assign({ url, filename: name || null, connections: Number($("add-connections").value) || null, headers: collectHeaders(), force_media: false }, base);
      }
      case "media": {
        if (!U.isHttpUrl(url)) throw new Error(url ? "That is not a valid link. It must start with http:// or https://" : "Paste a link first.");
        return Object.assign({ url, force_media: true, media_options: mediaOptions(), headers: collectHeaders() }, base);
      }
      case "torrent": {
        const t = A.torrent;
        const req = Object.assign({}, base);
        if (t.b64) req.torrent_b64 = t.b64;
        else if (U.isTorrentSource(url) || U.isHttpUrl(url)) {
          req.url = url;
          req.force_torrent = true;
          req.headers = collectHeaders();
        } else throw new Error(url ? "That is not a magnet link or the address of a .torrent file." : "Paste a magnet link, or choose a .torrent file.");
        if (t.meta) {
          if (t.selected.size === 0) throw new Error("Tick at least one file to download.");
          if (t.selected.size < t.meta.files.length) req.torrent_files = [...t.selected].sort((a, b) => a - b);
        }
        req.url = req.url || "";
        return req;
      }
      default:
        return null;
    }
  }

  async function submit(later) {
    if (A.busy) return;
    if (A.tab === "torrent" && A.torrent.state === "error" && A.torrent.hard) return;
    showError("");
    A.busy = true;
    updateSubmit();
    try {
      if (A.tab === "batch") {
        await submitBatch(later);
        return;
      }
      let req;
      try {
        req = buildRequest(later);
      } catch (e) {
        showError(e.message);
        return;
      }
      let item;
      try {
        item = await RT.invoke("add_download", { request: Object.assign({ interactive: true }, req) });
      } catch (e) {
        showError(RT.errorText(e));
        return;
      }
      RT.closeModal("modal-add");
      RT.toast(later ? `Added, not started: ${item.filename}` : `Added: ${item.filename}`, "success");
      focusNew(item);
    } finally {
      A.busy = false;
      updateSubmit();
    }
  }

  async function submitBatch(later) {
    const { urls } = U.parseUrlList($("add-url-batch").value, MAX_BATCH);
    if (!urls.length) {
      showError("Paste at least one link — one per line.");
      return;
    }
    let ok = 0;
    const failed = [];
    for (const url of urls) {
      const req = { url };
      if (A.dir) req.save_dir = A.dir;
      if (later) req.start_paused = true;
      try {
        await RT.invoke("add_download", { request: req });
        ok += 1;
      } catch (e) {
        failed.push(`${url.length > 60 ? url.slice(0, 57) + "…" : url} — ${RT.errorText(e)}`);
      }
    }
    if (!failed.length) {
      RT.closeModal("modal-add");
      RT.toast(`${ok} ${ok === 1 ? "download" : "downloads"} added${later ? " (not started)" : ""}`, "success");
      return;
    }
    if (ok) RT.toast(`${ok} added, ${failed.length} skipped`, "info");
    showError(`${failed.length} could not be added:\n${failed.slice(0, 5).join("\n")}${failed.length > 5 ? `\n… and ${failed.length - 5} more` : ""}`);
    // keep only the failed lines so the user can fix them and try again
    const failedUrls = new Set(failed.map((f) => f.split(" — ")[0]));
    const keep = urls.filter((u) => failedUrls.has(u.length > 60 ? u.slice(0, 57) + "…" : u));
    if (keep.length) {
      $("add-url-batch").value = keep.join("\n");
      updateBatchSummary();
    }
  }

  function focusNew(item) {
    if (!item || !item.id) return;
    if (!U.matchesView(item, S.view)) S.view = "all";
    RT.list.select(item.id);
  }

  $("form-add").addEventListener("submit", (e) => {
    e.preventDefault();
    submit(false);
  });
  $("add-later-btn").addEventListener("click", () => submit(true));

  // ───────────────────────────── quick bar ─────────────────────────────

  const quickUrl = $("quick-url");
  quickUrl.addEventListener("input", () => {
    const src = U.detectSource(quickUrl.value.trim());
    setPill($("quick-source"), src ? src.label : "");
  });

  async function quickAdd() {
    const text = quickUrl.value.trim();
    if (!text) return;
    const found = U.extractUrls(text);
    if (!found.length) {
      RT.toast("That does not look like a link.", "error");
      return;
    }
    if (found.length > 1) {
      open({ urls: found });
    } else if (U.isTorrentSource(found[0])) {
      open({ url: found[0] });
    } else {
      const item = await RT.safe(RT.invoke("add_download", { request: { url: found[0], interactive: true } }));
      if (!item) return;
      RT.toast(`Added: ${item.filename}`, "success");
      focusNew(item);
    }
    quickUrl.value = "";
    setPill($("quick-source"), "");
  }
  $("quick-form").addEventListener("submit", (e) => {
    e.preventDefault();
    quickAdd();
  });
  $("quick-options").addEventListener("click", () => {
    const text = quickUrl.value.trim();
    open(text ? { url: U.extractUrls(text)[0] || text } : {});
    quickUrl.value = "";
    setPill($("quick-source"), "");
  });

  $("btn-add").addEventListener("click", () => open({}));
  $("empty-add").addEventListener("click", () => open({}));

  // ───────────────────────────── paste & drop ─────────────────────────────

  function openForText(text) {
    const urls = U.extractUrls(text);
    if (!urls.length) return false;
    open(urls.length > 1 ? { urls } : { url: urls[0] });
    return true;
  }

  document.addEventListener("paste", (e) => {
    const t = document.activeElement && document.activeElement.tagName;
    if (t === "INPUT" || t === "TEXTAREA" || t === "SELECT" || RT.anyModalOpen()) return;
    const text = (e.clipboardData && e.clipboardData.getData("text")) || "";
    if (openForText(text)) e.preventDefault();
  });

  const overlay = $("drop-overlay");
  let dragDepth = 0;
  const hasPayload = (dt) => dt && [...dt.types].some((t) => t === "Files" || t === "text/uri-list" || t === "text/plain");

  window.addEventListener("dragenter", (e) => {
    if (!hasPayload(e.dataTransfer)) return;
    e.preventDefault();
    dragDepth += 1;
    overlay.hidden = false;
  });
  window.addEventListener("dragover", (e) => {
    if (!hasPayload(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  });
  window.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) overlay.hidden = true;
  });
  window.addEventListener("drop", async (e) => {
    e.preventDefault();
    dragDepth = 0;
    overlay.hidden = true;
    const dt = e.dataTransfer;
    if (!dt) return;
    const files = [...(dt.files || [])];
    if (files.length) {
      const torrents = files.filter((f) => /\.torrent$/i.test(f.name));
      const lists = files.filter((f) => /\.(txt|list|csv|m3u8?)$/i.test(f.name) || f.type === "text/plain");
      try {
        if (torrents.length === 1) {
          open({ torrentB64: await RT.readFileAsBase64(torrents[0]), torrentName: torrents[0].name });
          return;
        }
        if (torrents.length > 1) {
          let ok = 0;
          for (const f of torrents) {
            const item = await RT.safe(RT.invoke("add_download", { request: { url: "", torrent_b64: await RT.readFileAsBase64(f) } }));
            if (item) ok += 1;
          }
          RT.toast(`${ok} of ${torrents.length} torrents added (all files)`, ok ? "success" : "error");
          return;
        }
        if (lists.length) {
          const text = (await Promise.all(lists.map(RT.readFileAsText))).join("\n");
          const urls = U.parseUrlList(text, MAX_BATCH).urls;
          if (urls.length) {
            open(urls.length > 1 ? { urls } : { url: urls[0] });
            return;
          }
          RT.toast("No links found in that file.", "error");
          return;
        }
      } catch (err) {
        RT.toast(RT.errorText(err), "error");
        return;
      }
      RT.toast("Drop links, a .torrent file or a .txt list.", "error");
      return;
    }
    const text = dt.getData("text/uri-list") || dt.getData("text/plain") || "";
    if (!openForText(text)) RT.toast("No downloadable link in what you dropped.", "error");
  });

  // ───────────────────────────── from the browser extension / tray ─────────────────────────────

  RT.on("open-add", (payload) => {
    if (!payload) return open({});
    if (payload.torrent_b64) return open({ torrentB64: payload.torrent_b64, torrentName: payload.name || "file.torrent" });
    if (payload.urls && payload.urls.length) return open({ urls: payload.urls });
    open({ url: payload.url || "" });
  });
})();
