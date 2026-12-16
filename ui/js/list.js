/* 4RT — sidebar, download list (keyed reconciliation), selection, toolbar, menus, status bar. */
(function () {
  "use strict";

  const RT = window.RT;
  const U = RT.util;
  const $ = RT.$;
  const S = RT.state;

  const listEl = $("download-list");
  const rows = new Map(); // id -> { el, refs, v }
  let visible = [];
  let renderQueued = false;
  let cursorId = null;

  const VIEW_TITLES = {
    all: "All downloads",
    active: "Active",
    paused: "Paused / failed",
    completed: "Completed",
    "src:direct": "Direct files",
    "src:media": "Media & social",
    "src:torrent": "Torrents",
    "cat:compressed": "Compressed",
    "cat:documents": "Documents",
    "cat:music": "Music",
    "cat:programs": "Programs",
    "cat:video": "Video",
    "cat:images": "Images",
    "cat:other": "Other",
  };

  // ───────────────────────────── canvas helpers (shared) ─────────────────────────────

  const colorCache = {};
  RT.cssVar = function (name) {
    if (!colorCache[name]) colorCache[name] = getComputedStyle(document.documentElement).getPropertyValue(name).trim() || "#888";
    return colorCache[name];
  };
  RT.on("theme", () => {
    for (const k of Object.keys(colorCache)) delete colorCache[k];
    lastSparkKey = "";
    RT.requestRender();
  });

  /** Sizes a canvas to its CSS box (crisp on HiDPI screens) and returns a ready 2d context. */
  RT.fitCanvas = function (canvas) {
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    return { ctx, w, h };
  };

  /** Filled line charts (oldest sample first) sharing one scale: `series = [{values, color, alpha}]`. */
  RT.drawSeries = function (canvas, series, max) {
    const { ctx, w, h } = RT.fitCanvas(canvas);
    if (w < 4) return;
    const peak = Math.max(max || 0, 1);
    for (const s of series) {
      const values = s.values;
      if (!values || !values.length) continue;
      const step = values.length > 1 ? w / (values.length - 1) : w;
      const y = (v) => h - 2 - (Math.min(v, peak) / peak) * (h - 4);
      ctx.beginPath();
      values.forEach((v, i) => (i ? ctx.lineTo(i * step, y(v)) : ctx.moveTo(0, y(v))));
      ctx.strokeStyle = s.color;
      ctx.lineWidth = 1.5;
      ctx.lineJoin = "round";
      ctx.stroke();
      ctx.lineTo((values.length - 1) * step, h);
      ctx.lineTo(0, h);
      ctx.closePath();
      ctx.globalAlpha = s.alpha == null ? 0.16 : s.alpha;
      ctx.fillStyle = s.color;
      ctx.fill();
      ctx.globalAlpha = 1;
    }
  };

  // ───────────────────────────── rendering ─────────────────────────────

  RT.requestRender = function () {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      render();
    });
  };
  RT.on("state", RT.requestRender);
  RT.on("selection", RT.requestRender);

  // Compact = one-line table rows like IDM; "detailed" = the two-line cards.
  let compact = RT.store.get("4rt-density", "compact") !== "detailed";
  function applyDensity() {
    listEl.classList.toggle("compact", compact);
    $("list-pane").classList.toggle("compact", compact);
    $("density-label").textContent = compact ? "Detailed" : "Compact";
    $("btn-density").title = compact ? "Show the detailed list" : "Show the compact table";
    for (const row of rows.values()) row.v = {}; // repaint every cell
  }
  $("btn-density").addEventListener("click", () => {
    compact = !compact;
    RT.store.set("4rt-density", compact ? "compact" : "detailed");
    applyDensity();
    RT.requestRender();
  });
  $("list-head").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-sort]");
    if (!b) return;
    const id = b.dataset.sort;
    const opposite = { "name-asc": "name-asc", "added-desc": "added-asc", "added-asc": "added-desc" };
    S.sort = S.sort === id && opposite[id] && opposite[id] !== id ? opposite[id] : id;
    RT.store.set("4rt-sort", S.sort);
    RT.requestRender();
  });
  applyDensity();

  function render() {
    const now = Math.floor(Date.now() / 1000);
    const sortKey = S.sort === "added-asc" ? "added-desc" : S.sort;
    for (const b of $("list-head").querySelectorAll("button[data-sort]")) b.classList.toggle("sorted", b.dataset.sort === sortKey);
    const filtered = S.downloads.filter((d) => U.matchesView(d, S.view) && U.matchesSearch(d, S.search));
    visible = U.sortItems(filtered, S.sort);

    // Rows: create, update, put in order, drop the ones that left.
    let ref = listEl.firstElementChild;
    for (const item of visible) {
      let row = rows.get(item.id);
      if (!row) {
        row = createRow(item);
        rows.set(item.id, row);
      }
      updateRow(row, item, now);
      if (row.el === ref) ref = ref.nextElementSibling;
      else listEl.insertBefore(row.el, ref);
    }
    if (rows.size > visible.length) {
      const keep = new Set(visible.map((d) => d.id));
      for (const [id, row] of rows) {
        if (!keep.has(id)) {
          row.el.remove();
          rows.delete(id);
        }
      }
    }

    renderSidebar();
    renderToolbar();
    renderEmpty();
    renderStatusBar();
    renderSparkline();
    RT.emit("rendered");
  }

  // ───────────────────────────── rows ─────────────────────────────

  const BADGE_ICONS = { compressed: "zip", documents: "doc", music: "music", programs: "app", video: "film", images: "image", other: "file", torrent: "magnet" };

  function createRow(item) {
    const el = RT.el("div", "row");
    el.setAttribute("role", "option");
    el.dataset.id = item.id;
    el.innerHTML =
      '<span class="row-badge"><svg class="ic badge-ic" aria-hidden="true"><use href="#i-file"/></svg></span>' +
      '<div class="row-main">' +
      '<div class="row-top"><span class="row-name truncate"></span><span class="chip chip-src" hidden></span><span class="chip chip-mode" hidden></span></div>' +
      '<div class="progress-track"><div class="progress-fill"></div></div>' +
      '<div class="row-sub tabular"><span class="row-status"></span><span class="row-size"></span><span class="row-speed"></span><span class="row-eta"></span><span class="row-extra truncate"></span></div>' +
      "</div>" +
      '<span class="cell c-size tabular"></span><span class="cell c-status tabular"></span><span class="cell c-left tabular"></span>' +
      '<span class="cell c-rate tabular"></span><span class="cell c-last tabular col-last"></span><span class="cell c-desc col-desc"></span>' +
      '<div class="row-actions">' +
      '<button type="button" class="icon-btn row-act" data-act="toggle"></button>' +
      '<button type="button" class="icon-btn row-act" data-act="folder" title="Show in folder" aria-label="Show in folder">' +
      RT.icon("folder") +
      "</button>" +
      '<button type="button" class="icon-btn row-act" data-act="remove" title="Remove" aria-label="Remove">' +
      RT.icon("trash") +
      "</button>" +
      "</div>";
    const q = (s) => el.querySelector(s);
    return {
      el,
      v: {},
      refs: {
        badge: q(".row-badge"),
        badgeUse: q(".badge-ic use"),
        name: q(".row-name"),
        src: q(".chip-src"),
        mode: q(".chip-mode"),
        track: q(".progress-track"),
        fill: q(".progress-fill"),
        status: q(".row-status"),
        size: q(".row-size"),
        speed: q(".row-speed"),
        eta: q(".row-eta"),
        extra: q(".row-extra"),
        toggle: q('[data-act="toggle"]'),
        cSize: q(".c-size"),
        cStatus: q(".c-status"),
        cLeft: q(".c-left"),
        cRate: q(".c-rate"),
        cLast: q(".c-last"),
        cDesc: q(".c-desc"),
      },
    };
  }

  /** Sets `el.textContent` only when the value changed. */
  function put(row, key, el, value) {
    if (row.v[key] !== value) {
      row.v[key] = value;
      el.textContent = value;
    }
  }

  function updateRow(row, d, now) {
    const r = row.refs;
    const v = row.v;
    const info = U.statusInfo(d, now);
    const running = d.status === "downloading";
    const pct = U.pct(d);

    // selection / status styling
    const sel = S.selected.has(d.id);
    if (v.sel !== sel) {
      v.sel = sel;
      row.el.classList.toggle("selected", sel);
      row.el.setAttribute("aria-selected", sel ? "true" : "false");
    }
    if (v.status !== d.status) {
      v.status = d.status;
      row.el.dataset.status = d.status;
    }
    const kind = d.is_torrent ? "torrent" : U.categoryOf(d);
    if (v.cat !== kind) {
      v.cat = kind;
      row.el.style.setProperty("--cat", `var(--c-${kind})`);
    }

    // name, badges
    put(row, "name", r.name, d.filename || "…");
    if (v.nameTitle !== d.filename) {
      v.nameTitle = d.filename;
      r.name.title = d.filename || "";
    }
    // File-type icon (the extension is in its tooltip).
    if (v.badgeIcon !== kind) {
      v.badgeIcon = kind;
      r.badgeUse.setAttribute("href", `#i-${BADGE_ICONS[kind] || "file"}`);
    }
    const ext = U.badgeText(d);
    if (v.badgeTitle !== ext) {
      v.badgeTitle = ext;
      r.badge.title = ext;
    }

    const label = d.source_label && d.source_label !== "HTTP" ? d.source_label : "";
    if (v.srcLabel !== label) {
      v.srcLabel = label;
      r.src.textContent = label;
      r.src.hidden = !label;
    }
    const mode = d.is_media || d.is_torrent || (d.supports_ranges && d.connections > 1) ? U.modeTag(d) : "";
    if (v.modeLabel !== mode) {
      v.modeLabel = mode;
      r.mode.textContent = mode;
      r.mode.hidden = !mode;
      r.mode.title = d.is_media || d.is_torrent ? "" : "Connections";
    }

    // progress bar
    const unknown = d.status === "probing" || (running && !d.total_bytes && !d.is_torrent) || (d.is_torrent && /metadata/i.test(d.note || ""));
    if (v.indet !== unknown) {
      v.indet = unknown;
      r.track.classList.toggle("indeterminate", unknown);
    }
    const width = `${pct.toFixed(1)}%`;
    if (v.width !== width) {
      v.width = width;
      r.fill.style.width = unknown ? "" : width;
    }

    // status line
    let statusText = info.text;
    if (d.note && d.status !== "queued" && d.status !== "paused" && d.status !== "completed" && d.status !== "error") statusText = d.note;
    put(row, "statusText", r.status, statusText);
    if (v.statusCls !== info.cls) {
      v.statusCls = info.cls;
      r.status.className = `row-status st-${info.cls}`;
    }
    const sizeTxt = d.status === "completed" ? U.formatBytes(d.total_bytes || d.downloaded_bytes, "") : U.sizeText(d);
    put(row, "size", r.size, sizeTxt + (d.total_bytes && d.status !== "completed" ? ` · ${Math.floor(pct)}%` : ""));

    let speedTxt = "";
    if (running && d.speed_bps > 0) speedTxt = `↓ ${U.formatSpeed(d.speed_bps)}`;
    if (d.is_torrent && d.status === "downloading" && d.upload_bps > 0) speedTxt += `${speedTxt ? "  " : ""}↑ ${U.formatSpeed(d.upload_bps)}`;
    put(row, "speed", r.speed, speedTxt);
    put(row, "eta", r.eta, running && d.eta_seconds != null && d.speed_bps > 0 ? `${U.formatDuration(d.eta_seconds)} left` : "");

    let extra = "";
    let extraErr = false;
    if (d.status === "error") {
      extra = d.error || "Failed";
      extraErr = true;
    } else if (d.status === "queued" && d.retries > 0 && d.error) {
      extra = d.error;
      extraErr = true;
    } else if (d.is_torrent && running) {
      extra = `${d.peers} ${d.peers === 1 ? "peer" : "peers"} · ${d.seeds} ${d.seeds === 1 ? "seed" : "seeds"}`;
    } else if (!d.is_media && !d.is_torrent && running && d.supports_ranges && d.active_connections > 0) {
      extra = `${d.active_connections} ${d.active_connections === 1 ? "connection" : "connections"}`;
    } else if (d.status === "completed" && d.completed_at) {
      extra = U.formatWhen(d.completed_at);
    }
    put(row, "extra", r.extra, extra);
    if (v.extraErr !== extraErr) {
      v.extraErr = extraErr;
      r.extra.classList.toggle("err", extraErr);
    }
    if (v.extraTitle !== extra) {
      v.extraTitle = extra;
      r.extra.title = extraErr ? extra : "";
    }

    // the table columns (compact view)
    if (compact) {
      put(row, "cSize", r.cSize, d.total_bytes ? U.formatBytes(d.total_bytes) : d.downloaded_bytes ? U.formatBytes(d.downloaded_bytes) : "");
      let st;
      if (d.status === "completed") st = "Complete";
      else if (running && d.note && (!d.is_torrent || /metadata|checking/i.test(d.note))) st = d.note;
      else if (running) st = d.total_bytes ? `${pct.toFixed(2)}%` : "Receiving…";
      else if ((d.status === "paused" || d.status === "error") && d.total_bytes && d.downloaded_bytes) st = `${info.text} · ${Math.floor(pct)}%`;
      else st = statusText;
      put(row, "cStatus", r.cStatus, st);
      if (v.cStatusCls !== info.cls) {
        v.cStatusCls = info.cls;
        r.cStatus.className = `cell c-status tabular st-${info.cls}`;
      }
      const bar = d.status !== "completed" && d.total_bytes ? `${pct.toFixed(1)}%` : "0%";
      if (v.cBar !== bar) {
        v.cBar = bar;
        r.cStatus.style.setProperty("--pct", bar);
      }
      put(row, "cLeft", r.cLeft, running && d.eta_seconds != null && d.speed_bps > 0 ? U.formatDuration(d.eta_seconds) : "");
      put(row, "cRate", r.cRate, running && d.speed_bps > 0 ? U.formatSpeed(d.speed_bps) : "");
      const last = d.last_try || d.completed_at || d.created_at;
      put(row, "cLast", r.cLast, last ? U.formatWhen(last) : "");
      const desc = d.status === "error" ? d.error || "Failed" : d.description || (d.is_torrent && running ? extra : "");
      put(row, "cDesc", r.cDesc, desc);
      if (v.cDescErr !== (d.status === "error")) {
        v.cDescErr = d.status === "error";
        r.cDesc.classList.toggle("err", v.cDescErr);
      }
      if (v.cDescTitle !== desc) {
        v.cDescTitle = desc;
        r.cDesc.title = desc;
      }
    }

    // the one-click action
    const act = d.status === "completed" ? "open" : U.canResume(d) ? "resume" : d.status === "pausing" ? "wait" : "pause";
    if (v.act !== act) {
      v.act = act;
      const label = act === "open" ? "Open" : act === "resume" ? "Resume" : act === "wait" ? "Pausing…" : "Pause";
      r.toggle.dataset.mode = act;
      r.toggle.title = label;
      r.toggle.setAttribute("aria-label", label);
      r.toggle.disabled = act === "wait";
      r.toggle.innerHTML = RT.icon(act === "open" ? "open" : act === "resume" ? "play" : "pause");
    }
  }

  // ───────────────────────────── selection ─────────────────────────────

  function setSelection(ids, anchor, cursor) {
    S.selected = new Set(ids);
    if (anchor !== undefined) S.anchor = anchor;
    if (cursor !== undefined) cursorId = cursor;
    RT.emit("selection");
  }

  function clickRow(id, e) {
    const idx = (x) => visible.findIndex((d) => d.id === x);
    if (e.shiftKey && S.anchor && idx(S.anchor) >= 0) {
      const a = idx(S.anchor);
      const b = idx(id);
      const [lo, hi] = a < b ? [a, b] : [b, a];
      const range = visible.slice(lo, hi + 1).map((d) => d.id);
      setSelection(e.ctrlKey || e.metaKey ? [...S.selected, ...range] : range, undefined, id);
    } else if (e.ctrlKey || e.metaKey) {
      const next = new Set(S.selected);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      setSelection(next, id, id);
    } else {
      setSelection([id], id, id);
    }
  }

  function selectAll() {
    setSelection(visible.map((d) => d.id), S.anchor || (visible[0] && visible[0].id), cursorId);
  }

  function clearSelection() {
    setSelection([], null, null);
  }

  function move(delta, extend) {
    if (!visible.length) return;
    let i = visible.findIndex((d) => d.id === cursorId);
    if (i < 0) i = delta > 0 ? -1 : visible.length;
    const next = U.clamp(delta === Infinity ? visible.length - 1 : delta === -Infinity ? 0 : i + delta, 0, visible.length - 1);
    const id = visible[next].id;
    if (extend && S.anchor) {
      const a = visible.findIndex((d) => d.id === S.anchor);
      const [lo, hi] = a < next ? [a, next] : [next, a];
      setSelection(visible.slice(lo, hi + 1).map((d) => d.id), undefined, id);
    } else {
      setSelection([id], id, id);
    }
    const row = rows.get(id);
    if (row) row.el.scrollIntoView({ block: "nearest" });
  }

  // ───────────────────────────── actions ─────────────────────────────

  function pauseSelected() {
    const ids = RT.selectedItems().filter(U.canPause).map((d) => d.id);
    if (ids.length) RT.act.pause(ids);
  }
  function resumeSelected() {
    const ids = RT.selectedItems().filter(U.canResume).map((d) => d.id);
    if (ids.length) RT.act.resume(ids);
  }
  /** Space bar: pause what runs, otherwise resume what is stopped. */
  function toggleSelected() {
    const items = RT.selectedItems();
    if (items.some(U.canPause)) pauseSelected();
    else resumeSelected();
  }

  function primary(item) {
    if (!item) return;
    if (item.status === "completed") RT.act.open(item.id);
    else if (U.canResume(item)) RT.act.resume([item.id]);
    else if (U.canPause(item)) RT.act.pause([item.id]);
  }

  async function removeItems(items, deleteFiles) {
    if (!items.length) return;
    const ids = items.map((d) => d.id);
    if (!deleteFiles && items.every((d) => d.status === "completed")) {
      await RT.act.remove(ids, false);
      RT.toast(items.length === 1 ? "Removed from the list — the file stays on your disk" : `${items.length} downloads removed from the list — files stay on your disk`, "info");
      return;
    }
    const one = items.length === 1 ? items[0] : null;
    const torrents = items.some((d) => d.is_torrent);
    const what = one ? `“${one.filename}”` : `${items.length} downloads`;
    const res = await RT.confirm({
      title: deleteFiles ? "Remove and delete files?" : one ? "Remove this download?" : `Remove ${items.length} downloads?`,
      body: deleteFiles
        ? `${what} will be removed from the list and ${torrents ? "the downloaded data" : "the files"} deleted from your disk. This cannot be undone.`
        : `${what} will be removed from the list.${items.some((d) => d.status !== "completed") ? " Unfinished data is not kept." : ""}`,
      okText: deleteFiles ? "Delete" : "Remove",
      danger: true,
      checkLabel: deleteFiles ? null : torrents && !items.some((d) => !d.is_torrent) ? "Also delete the downloaded data" : "Also delete the downloaded files",
    });
    if (!res.ok) return;
    await RT.act.remove(ids, deleteFiles || res.checked);
  }

  const removeSelected = (deleteFiles) => removeItems(RT.selectedItems(), deleteFiles);

  // ───────────────────────────── list events ─────────────────────────────

  listEl.addEventListener("click", (e) => {
    const rowEl = e.target.closest(".row");
    if (!rowEl) return;
    const id = rowEl.dataset.id;
    const actBtn = e.target.closest(".row-act");
    if (actBtn) {
      e.stopPropagation();
      const item = S.byId.get(id);
      if (!item) return;
      const act = actBtn.dataset.act;
      if (act === "toggle") primary(item);
      else if (act === "folder") RT.act.reveal(id);
      else if (act === "remove") removeItems([item], false);
      return;
    }
    clickRow(id, e);
    listEl.focus({ preventScroll: true });
  });

  listEl.addEventListener("dblclick", (e) => {
    const rowEl = e.target.closest(".row");
    if (!rowEl || e.target.closest(".row-act")) return;
    const item = S.byId.get(rowEl.dataset.id);
    // Like IDM: double-clicking an unfinished download shows its progress window.
    if (item && item.status !== "completed" && RT.isTauri) RT.safe(RT.invoke("show_progress", { id: item.id }));
    else primary(item);
  });

  listEl.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    const rowEl = e.target.closest(".row");
    if (!rowEl) return;
    const id = rowEl.dataset.id;
    if (!S.selected.has(id)) setSelection([id], id, id);
    openContextMenu(e.clientX, e.clientY);
  });

  $("list-pane").addEventListener("mousedown", (e) => {
    if (e.target === $("list-pane") || e.target === listEl) {
      if (S.selected.size && !e.ctrlKey && !e.shiftKey) clearSelection();
    }
  });

  // ───────────────────────────── context menu ─────────────────────────────

  function openContextMenu(x, y) {
    const items = RT.selectedItems();
    if (!items.length) return;
    const menu = $("ctx-menu");
    const list = [];
    if (items.length === 1) {
      const d = items[0];
      const done = d.status === "completed";
      const multiFile = d.is_torrent && d.file_count > 1;
      if (done) list.push({ label: multiFile ? "Open folder" : "Open file", icon: "open", kbd: "Enter", action: () => RT.act.open(d.id) });
      list.push({ label: "Show in folder", icon: "folder", action: () => RT.act.reveal(d.id) });
      if (!done) list.push({ label: "Show progress window", icon: "open", action: () => RT.safe(RT.invoke("show_progress", { id: d.id })) });
      if (done && !d.is_torrent) list.push({ label: "Verify checksum…", icon: "check", action: () => RT.emit("verify-checksum", d.id) });
      list.push({ label: d.is_torrent ? "Copy magnet link" : "Copy link", icon: "copy", action: () => RT.copyText(RT.linkOf(d), d.is_torrent ? "Magnet link copied" : "Link copied") });
      list.push({ sep: true });
      if (U.canPause(d)) list.push({ label: "Pause", icon: "pause", kbd: "Space", action: () => RT.act.pause([d.id]) });
      if (U.canResume(d)) list.push({ label: d.status === "error" ? "Retry" : "Resume", icon: d.status === "error" ? "retry" : "play", kbd: done ? "" : "Space", action: () => RT.act.resume([d.id]) });
      if (!d.status || !["downloading", "probing", "pausing"].includes(d.status)) {
        list.push({ label: "Download again", icon: "retry", action: () => RT.act.redownload(d.id) });
      }
    } else {
      const n = items.length;
      const canR = items.filter(U.canResume).length;
      const canP = items.filter(U.canPause).length;
      list.push({ header: `${n} downloads selected` });
      list.push({ label: `Resume ${canR}`, icon: "play", disabled: !canR, action: resumeSelected });
      list.push({ label: `Pause ${canP}`, icon: "pause", disabled: !canP, action: pauseSelected });
      list.push({ label: "Copy links", icon: "copy", action: () => RT.copyText(items.map(RT.linkOf).join("\n"), `${n} links copied`) });
    }
    list.push({ sep: true });
    list.push({ label: "Remove from list", icon: "x", kbd: "Del", action: () => removeSelected(false) });
    list.push({ label: "Remove and delete files…", icon: "trash", kbd: "Shift+Del", danger: true, action: () => removeSelected(true) });
    RT.fillMenu(menu, list);
    RT.openMenuAt(menu, x, y);
  }

  // ───────────────────────────── keyboard (called by main.js) ─────────────────────────────

  function handleKey(e) {
    const k = e.key;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && k.toLowerCase() === "a") {
      selectAll();
      return true;
    }
    if (mod) return false;
    switch (k) {
      case "ArrowDown":
        move(1, e.shiftKey);
        return true;
      case "ArrowUp":
        move(-1, e.shiftKey);
        return true;
      case "Home":
        move(-Infinity, e.shiftKey);
        return true;
      case "End":
        move(Infinity, e.shiftKey);
        return true;
      case " ":
        if (!S.selected.size) return false;
        toggleSelected();
        return true;
      case "Enter":
        if (!S.selected.size) return false;
        primary(RT.selectedItems()[0]);
        return true;
      case "Delete":
        if (!S.selected.size) return false;
        removeSelected(e.shiftKey);
        return true;
      case "Escape":
        if (S.selected.size) {
          clearSelection();
          return true;
        }
        return false;
      default:
        return false;
    }
  }

  // ───────────────────────────── sidebar ─────────────────────────────

  function renderSidebar() {
    const counts = { all: 0, active: 0, paused: 0, completed: 0, direct: 0, media: 0, torrent: 0 };
    const cats = {};
    for (const d of S.downloads) {
      counts.all += 1;
      if (U.isActive(d)) counts.active += 1;
      if (d.status === "paused" || d.status === "error") counts.paused += 1;
      if (d.status === "completed") counts.completed += 1;
      if (d.is_torrent) counts.torrent += 1;
      else if (d.is_media) counts.media += 1;
      else counts.direct += 1;
      const c = U.categoryOf(d);
      cats[c] = (cats[c] || 0) + 1;
    }
    for (const k of Object.keys(counts)) RT.setText($(`count-${k}`), String(counts[k]));
    for (const c of U.CATEGORIES) RT.setText($(`count-cat-${c}`), String(cats[c] || 0));
    RT.setText($("view-title"), VIEW_TITLES[S.view] || "Downloads");
    document.querySelectorAll(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.view === S.view));
  }

  document.querySelector(".side-scroll").addEventListener("click", (e) => {
    const b = e.target.closest(".nav-item");
    if (!b) return;
    S.view = b.dataset.view;
    RT.requestRender();
  });

  // ───────────────────────────── toolbar / sort ─────────────────────────────

  function renderToolbar() {
    const items = RT.selectedItems();
    $("tb-resume").disabled = !items.some(U.canResume);
    $("tb-pause").disabled = !items.some(U.canPause);
    $("tb-remove").disabled = !items.length;
    $("btn-resume-all").disabled = !S.downloads.some(U.canResume);
    $("btn-pause-all").disabled = !S.downloads.some(U.isActive);
    $("btn-clear-done").disabled = !S.downloads.some((d) => d.status === "completed");

    const size = visible.reduce((sum, d) => sum + (d.total_bytes || d.downloaded_bytes || 0), 0);
    RT.setText($("summary-stats"), `${visible.length} ${visible.length === 1 ? "item" : "items"}${size ? ` · ${U.formatBytes(size)}` : ""}`);

    const def = U.SORTS.find((s) => s.id === S.sort) || U.SORTS[0];
    RT.setText($("sort-label"), def.label);

    const multi = $("multi-card");
    if (items.length > 1) {
      multi.hidden = false;
      RT.setText($("multi-count"), `${items.length} selected`);
      const total = items.reduce((s, d) => s + (d.total_bytes || d.downloaded_bytes || 0), 0);
      const speed = items.reduce((s, d) => s + (d.status === "downloading" ? d.speed_bps : 0), 0);
      RT.setText($("multi-detail"), `${U.formatBytes(total, "—")}${speed ? ` · ↓ ${U.formatSpeed(speed)}` : ""}`);
    } else {
      multi.hidden = true;
    }
  }

  $("tb-resume").addEventListener("click", resumeSelected);
  $("tb-pause").addEventListener("click", pauseSelected);
  $("tb-remove").addEventListener("click", (e) => removeSelected(e.shiftKey));
  $("btn-resume-all").addEventListener("click", () => RT.safe(RT.invoke("resume_all")));
  $("btn-pause-all").addEventListener("click", () => RT.safe(RT.invoke("pause_all")));
  $("btn-clear-done").addEventListener("click", async () => {
    const n = S.downloads.filter((d) => d.status === "completed").length;
    if (!n) return;
    await RT.safe(RT.invoke("clear_completed"));
    RT.toast(`${n} completed ${n === 1 ? "download" : "downloads"} cleared — files stay on your disk`, "info");
  });

  $("btn-sort").addEventListener("click", () => {
    const menu = $("sort-menu");
    RT.fillMenu(
      menu,
      U.SORTS.map((s) => ({
        label: s.label,
        radio: true,
        checked: s.id === S.sort,
        action: () => {
          S.sort = s.id;
          RT.store.set("4rt-sort", s.id);
          RT.requestRender();
        },
      }))
    );
    RT.toggleMenu(menu, $("btn-sort"));
  });

  // ───────────────────────────── empty state ─────────────────────────────

  const emptyDefaultSub = $("empty-sub").innerHTML;
  const EMPTY_BY_VIEW = {
    active: ["Nothing is downloading", "Active and queued downloads show up here."],
    paused: ["Nothing paused or failed", "Paused downloads and the ones that failed show up here."],
    completed: ["No finished downloads yet", "Completed downloads stay here until you clear them."],
  };

  function renderEmpty() {
    const empty = visible.length === 0;
    $("empty-state").hidden = !empty;
    listEl.hidden = empty;
    if (!empty) return;
    const title = $("empty-title");
    const sub = $("empty-sub");
    const add = $("empty-add");
    if (S.search.trim()) {
      RT.setText(title, "No matches");
      sub.textContent = `Nothing in “${VIEW_TITLES[S.view] || "this view"}” matches “${S.search.trim()}”.`;
      add.hidden = true;
    } else if (S.view === "all") {
      RT.setText(title, "Nothing here yet");
      if (sub.dataset.mode !== "default") sub.innerHTML = emptyDefaultSub;
      sub.dataset.mode = "default";
      add.hidden = false;
      return;
    } else {
      const [t, s] = EMPTY_BY_VIEW[S.view] || [`No ${String(VIEW_TITLES[S.view] || "downloads").toLowerCase()} yet`, "Downloads of this kind show up here."];
      RT.setText(title, t);
      sub.textContent = s;
      add.hidden = true;
    }
    sub.dataset.mode = "custom";
  }

  // ───────────────────────────── status bar ─────────────────────────────

  function renderStatusBar() {
    const total = S.downloads.length;
    const active = S.downloads.filter((d) => d.status === "downloading" || d.status === "probing").length;
    const queued = S.downloads.filter((d) => d.status === "queued").length;
    let summary = `${total} ${total === 1 ? "download" : "downloads"}`;
    if (active) summary += ` · ${active} active`;
    if (queued) summary += ` · ${queued} waiting`;
    RT.setText($("st-summary"), summary);
    RT.setText($("st-speed-val"), U.formatSpeed(S.totalSpeed));
    const kbps = S.settings.speed_limit_kbps || 0;
    RT.setText($("limit-label"), kbps ? `Speed limit: ${limitText(kbps)}` : "Speed limit: off");
    RT.setText($("bridge-status"), S.bridgePort ? `Browser bridge: 127.0.0.1:${S.bridgePort}` : "Browser bridge: unavailable");
    RT.setText($("app-version"), S.version ? `4RT ${S.version}` : "4RT");
    RT.setText($("net-down"), U.formatSpeed(S.netDown));
    RT.setText($("net-up"), U.formatSpeed(S.netUp));
    const t = S.tools;
    RT.setText($("tools-status"), t ? `Media engine: ${t.ytdlp ? "yt-dlp ✓" : "yt-dlp ✗"} · ${t.ffmpeg ? "ffmpeg ✓" : "ffmpeg ✗"}` : "Media engine: checking…");
    $("tools-status").classList.toggle("warn", !!t && (!t.ytdlp || !t.ffmpeg));
    document.title = active ? `4RT — ${U.formatSpeed(S.totalSpeed)}` : "4RT";
  }

  function limitText(kbps) {
    return kbps >= 1024 && kbps % 1024 === 0 ? `${kbps / 1024} MB/s` : `${kbps} KB/s`;
  }

  // The speed-limit popover in the status bar.
  const LIMIT_PRESETS = [0, 256, 512, 1024, 2048, 5120, 10240];
  $("btn-limit").addEventListener("click", () => {
    const menu = $("limit-menu");
    const cur = S.settings.speed_limit_kbps || 0;
    const items = [{ header: "Total download speed" }].concat(
      LIMIT_PRESETS.map((k) => ({
        label: k ? limitText(k) : "No limit",
        radio: true,
        checked: k === cur,
        action: () => setLimit(k),
      }))
    );
    if (cur && !LIMIT_PRESETS.includes(cur)) items.splice(1, 0, { label: limitText(cur), radio: true, checked: true });
    items.push({ sep: true });
    items.push({ label: "Custom in Settings…", icon: "gear", action: () => RT.emit("open-settings", "network") });
    RT.fillMenu(menu, items);
    RT.toggleMenu(menu, $("btn-limit"));
  });

  async function setLimit(kbps) {
    const next = Object.assign({}, S.settings, { speed_limit_kbps: kbps });
    const saved = await RT.safe(RT.invoke("save_settings", { settings: next }));
    if (saved) {
      S.settings = saved;
      RT.toast(kbps ? `Speed limit set to ${limitText(kbps)}` : "Speed limit removed", "success", 1800);
      RT.requestRender();
    }
  }

  $("btn-folder").addEventListener("click", () => RT.safe(RT.invoke("open_downloads_folder")));

  // ───────────────────────────── sidebar sparkline ─────────────────────────────

  let lastSparkKey = "";
  function renderSparkline() {
    const key = `${S.lastSample}|${S.histDown.length}`;
    if (key === lastSparkKey) return;
    lastSparkKey = key;
    const peak = Math.max(1, ...S.histDown, ...S.histUp);
    RT.drawSeries(
      $("global-sparkline"),
      [
        { values: S.histUp, color: RT.cssVar("--success"), alpha: 0.1 },
        { values: S.histDown, color: RT.cssVar("--accent"), alpha: 0.16 },
      ],
      peak
    );
  }

  // ───────────────────────────── public API ─────────────────────────────

  RT.list = {
    visible: () => visible,
    selectAll,
    clearSelection,
    handleKey,
    pauseSelected,
    resumeSelected,
    removeSelected,
    removeItems,
    primary,
    select: (id) => setSelection([id], id, id),
    focus: () => listEl.focus({ preventScroll: true }),
    hasTimeBasedText: () => S.downloads.some((d) => d.status === "queued" && d.retries > 0),
  };
})();
