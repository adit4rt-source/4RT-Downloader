/* 4RT — the small download windows: New download, progress, Download complete.
   The backend sets window.__4RT_POPUP = { kind: "start" | "progress", id } before this runs. */
(function () {
  "use strict";

  const U = window.RT.util;
  const T = window.__TAURI__;
  const $ = (id) => document.getElementById(id);
  const invoke = (cmd, args) => T.core.invoke(cmd, args || {});
  const win = T.window.getCurrentWindow();
  const LogicalSize = (T.dpi && T.dpi.LogicalSize) || T.window.LogicalSize;
  const errText = (e) => (typeof e === "string" ? e : (e && e.message) || String(e));
  const conf = window.__4RT_POPUP || {};

  const CAT_FOLDER = { compressed: "Compressed", documents: "Documents", music: "Music", programs: "Programs", video: "Video", images: "Images" };
  const CAT_ICON = { compressed: "zip", documents: "doc", music: "music", programs: "app", video: "film", images: "image", other: "file" };

  let settings = {};
  let lastTitle = "";

  /** Like Firefox's download dialog: the window comes to the front by itself, so its main buttons
      wait a moment — an Enter or click meant for another program must not start or open anything. */
  const GUARD_MS = 700;
  function holdButtons(ids, then) {
    ids.forEach((id) => {
      $(id).disabled = true;
      $(id).classList.add("held");
    });
    setTimeout(() => {
      ids.forEach((id) => {
        if ($(id).dataset.off) return; // switched off for good (the request is gone)
        $(id).disabled = false;
        $(id).classList.remove("held");
      });
      if (then) then();
    }, GUARD_MS);
  }

  /** The window's own title (taskbar, Alt+Tab) and the short label in the 4RT title bar. */
  function setTitle(t) {
    if (t === lastTitle) return;
    lastTitle = t;
    document.title = t;
    win.setTitle(t).catch(() => {});
  }
  const setHeader = (t) => {
    if ($("pop-title").textContent !== t) $("pop-title").textContent = t;
  };
  const resize = (w, h) => win.setSize(new LogicalSize(w, h)).catch(() => {});
  const close = () => win.close().catch(() => {});
  const joinPath = (dir, name) => (dir ? dir.replace(/[\\/]+$/, "") + (dir.includes("/") && !dir.includes("\\") ? "/" : "\\") + name : name);

  /** The window has no frame of its own, so it is as tall as its title bar plus the card on show.
      Anything that changes that height (an error line, the details, another theme's fonts) makes
      the window follow. */
  let lastHeight = 0;
  let fitQueued = false;
  function fit() {
    if (fitQueued) return;
    fitQueued = true;
    requestAnimationFrame(() => {
      fitQueued = false;
      const view = document.querySelector(".view:not([hidden])");
      const head = document.querySelector(".pop-head");
      if (!view || !head) return;
      // + the frame's two 1 px borders + 1 px of slack (display scaling such as 125 % rounds the window size)
      const h = Math.ceil(head.offsetHeight + view.offsetHeight) + 3;
      if (Math.abs(h - lastHeight) > 1) {
        lastHeight = h;
        resize(Math.round(window.innerWidth), h);
      }
    });
  }
  if (window.ResizeObserver) {
    const watcher = new ResizeObserver(fit);
    document.querySelectorAll(".pop-head, .view").forEach((el) => watcher.observe(el));
  }
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(fit);

  function applyTheme(name) {
    const t = U.themeInfo(name === undefined ? settings.theme : name);
    document.documentElement.dataset.theme = t.id;
    document.documentElement.dataset.base = t.base;
  }
  // The main window keeps the last theme in localStorage: use it before the settings arrive.
  try {
    applyTheme(localStorage.getItem("4rt-theme") || "dark");
  } catch {
    applyTheme("dark");
  }

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      if (conf.kind === "start") $("st-cancel").click();
      else close();
    }
  });
  document.addEventListener("contextmenu", (e) => {
    if (!(e.target instanceof HTMLInputElement)) e.preventDefault();
  });
  // Title-bar buttons. On the start window "close" means "Cancel": nothing is downloaded.
  $("pop-close").addEventListener("click", () => (conf.kind === "start" ? $("st-cancel").click() : close()));
  $("pop-min").addEventListener("click", () => win.minimize().catch(() => {}));

  /** The coloured file-type tile: its icon and colour follow the category. */
  function paintBadge(el, category, torrent) {
    const known = !!CAT_ICON[category];
    el.querySelector("use").setAttribute("href", `#i-${torrent ? "magnet" : known ? CAT_ICON[category] : "file"}`);
    el.style.setProperty("--cat", `var(--c-${known ? category : "other"})`);
  }

  // ───────────────────────────── New download ─────────────────────────────

  async function startView(token) {
    $("view-start").hidden = false;
    setTitle("New download");
    setHeader("New download");
    holdButtons(["st-start", "st-later"]);
    // Cancel, Escape and the title bar's × all end here, so they must work even when the request is
    // already gone (this window has no native close button to fall back on).
    $("st-cancel").addEventListener("click", async () => {
      await invoke("discard_pending", { token }).catch(() => {});
      close();
    });
    let info;
    try {
      info = await invoke("pending_info", { token });
    } catch (e) {
      $("st-size").textContent = "";
      showStartError(errText(e));
      ["st-start", "st-later"].forEach((id) => {
        $(id).disabled = true;
        $(id).dataset.off = "1";
      });
      return;
    }
    let nameEdited = false;
    let dirEdited = false;
    const base = info.base_dir;

    $("st-url").value = info.url;
    $("st-url").title = info.url;
    $("st-name").value = info.filename;
    $("st-dir").value = info.save_dir;
    $("st-cat").value = CAT_FOLDER[info.category] ? info.category : "other";
    badge(info.filename);
    $("st-name").select();
    $("st-name").focus();

    function folderFor(cat) {
      return CAT_FOLDER[cat] ? joinPath(base, CAT_FOLDER[cat]) : base;
    }
    $("st-name").addEventListener("input", () => {
      nameEdited = true;
      badge($("st-name").value);
    });
    $("st-dir").addEventListener("input", () => (dirEdited = true));
    $("st-cat").addEventListener("change", () => {
      $("st-dir").value = folderFor($("st-cat").value);
      dirEdited = true;
      badge($("st-name").value);
    });
    $("st-browse").addEventListener("click", async () => {
      const dir = await invoke("pick_folder").catch(() => null);
      if (dir) {
        $("st-dir").value = dir;
        dirEdited = true;
      }
    });

    // Size, real file name and resume support, as the server reports them.
    invoke("probe_pending", { token })
      .then((p) => {
        $("st-size").textContent = p.total_bytes ? U.formatBytes(p.total_bytes) : "Size unknown";
        $("st-resume").textContent = p.supports_ranges ? "Resumable" : "No resume";
        if (!nameEdited && p.filename && p.filename !== $("st-name").value) {
          $("st-name").value = p.filename;
          badge(p.filename);
          if (!dirEdited && CAT_FOLDER[p.category] !== undefined && info.auto_categorize) {
            $("st-cat").value = p.category;
            $("st-dir").value = folderFor(p.category);
          } else if (!dirEdited) {
            $("st-cat").value = CAT_FOLDER[p.category] ? p.category : "other";
          }
          badge(p.filename);
        }
      })
      .catch(() => {
        $("st-size").textContent = "Size unknown";
      });

    async function answer(later) {
      const name = $("st-name").value.trim();
      if (!name) {
        showStartError("Enter a file name.");
        return;
      }
      ["st-start", "st-later", "st-cancel"].forEach((id) => ($(id).disabled = true));
      try {
        await invoke("confirm_pending", {
          token,
          filename: nameEdited || name !== info.filename ? name : null,
          saveDir: dirEdited ? $("st-dir").value.trim() : null,
          description: $("st-desc").value.trim() || null,
          later,
        });
        close();
      } catch (e) {
        showStartError(errText(e));
        ["st-start", "st-later", "st-cancel"].forEach((id) => ($(id).disabled = false));
      }
    }
    $("view-start").addEventListener("submit", (e) => {
      e.preventDefault();
      answer(false);
    });
    $("st-later").addEventListener("click", () => answer(true));
  }

  /** File-type tile for the chosen category; the extension is its tooltip. */
  function badge(name) {
    paintBadge($("st-badge"), $("st-cat").value, false);
    $("st-badge").title = U.fileExt(name) || "";
  }
  function showStartError(msg) {
    $("st-error").textContent = msg;
    $("st-error").hidden = !msg; // the window grows to fit it
  }

  // ───────────────────────────── progress / complete ─────────────────────────────

  let item = null;
  let detailsOpen = false;
  let shownComplete = false;
  try {
    detailsOpen = localStorage.getItem("4rt-pg-details") === "1";
  } catch {
    /* no storage: start folded */
  }

  function showDetails(open) {
    detailsOpen = open;
    $("pg-more").hidden = !open;
    $("pg-details").setAttribute("aria-expanded", String(open));
    try {
      localStorage.setItem("4rt-pg-details", open ? "1" : "0");
    } catch {
      /* not remembered */
    }
  }

  async function progressView(id) {
    $("view-progress").hidden = false;
    $("pop-min").hidden = false;
    showDetails(detailsOpen);
    $("pg-details").addEventListener("click", () => showDetails(!detailsOpen));
    $("pg-pause").addEventListener("click", () => {
      if (!item) return;
      if (U.canResume(item)) invoke("resume_download", { id }).catch(() => {});
      else invoke("pause_download", { id }).catch(() => {});
    });
    // Cancel stops the download (it stays in the list, paused) and closes the window.
    $("pg-cancel").addEventListener("click", async () => {
      if (item && U.canPause(item)) await invoke("pause_download", { id }).catch(() => {});
      close();
    });
    $("dc-open").addEventListener("click", async () => {
      await rememberChoice();
      invoke("open_download", { id }).then(close, (e) => alertInline(errText(e)));
    });
    $("dc-folder").addEventListener("click", async () => {
      await rememberChoice();
      invoke("reveal_download", { id }).then(close, (e) => alertInline(errText(e)));
    });
    $("dc-close").addEventListener("click", async () => {
      await rememberChoice();
      close();
    });

    const snap = await invoke("get_state");
    onState(snap, id);
    T.event.listen("4rt:state", (ev) => onState(ev.payload, id));
  }

  function alertInline(msg) {
    $("dc-size").textContent = msg;
    $("dc-size").style.color = "var(--danger)";
  }

  async function rememberChoice() {
    if (!$("dc-never").checked) return;
    const s = await invoke("get_settings").catch(() => null);
    if (s) await invoke("save_settings", { settings: Object.assign({}, s, { show_complete_dialog: false }) }).catch(() => {});
  }

  function onState(snap, id) {
    if (!snap) return;
    if (snap.settings) {
      settings = snap.settings;
      applyTheme();
    }
    const next = (snap.downloads || []).find((d) => d.id === id);
    if (!next) {
      close(); // removed from the list
      return;
    }
    item = next;
    if (item.status === "completed") {
      if (settings.show_complete_dialog === false && !shownComplete) {
        close();
        return;
      }
      showComplete();
      return;
    }
    if (shownComplete) {
      // Downloaded again ("Redownload"): back to the progress view.
      shownComplete = false;
      $("view-complete").hidden = true;
      $("view-progress").hidden = false;
      $("pop-min").hidden = false;
    }
    renderProgress();
  }

  // The speed of the last 20 seconds or so (48 samples, one per ~0.45 s), drawn behind the "Speed" figure.
  const SPARK_POINTS = 48;
  const spark = { points: [], at: 0 };
  function sampleSpeed(d) {
    const now = performance.now();
    if (now - spark.at < 450) return;
    spark.at = now;
    spark.points.push(d.status === "downloading" ? d.speed_bps || 0 : 0);
    if (spark.points.length > SPARK_POINTS) spark.points.shift();
    const W = 100;
    const H = 24;
    const step = W / (SPARK_POINTS - 1);
    const left = W - (spark.points.length - 1) * step;
    const top = Math.max(1, ...spark.points) * 1.12;
    const xy = spark.points.map((v, i) => `${(left + i * step).toFixed(2)},${(H - 1 - (v / top) * (H - 3)).toFixed(2)}`);
    const svg = $("pg-spark");
    svg.querySelector(".line").setAttribute("d", `M${xy.join(" L")}`);
    svg.querySelector(".area").setAttribute("d", `M${left.toFixed(2)},${H} L${xy.join(" L")} L${W},${H} Z`);
  }

  const HEADER_BY_STATUS = { queued: "Waiting in queue", paused: "Paused", pausing: "Pausing", error: "Download failed" };

  function renderProgress() {
    const d = item;
    const pct = U.pct(d);
    const known = !!d.total_bytes;
    const st = statusText(d);
    setTitle(`${known && d.status === "downloading" ? Math.floor(pct) + "% " : ""}${d.filename}`);
    setHeader(HEADER_BY_STATUS[d.status] || "Downloading");

    $("view-progress").dataset.state = d.status;
    $("pg-name").textContent = d.filename;
    $("pg-name").title = d.filename;
    paintBadge($("pg-badge"), U.categoryOf(d), d.is_torrent);
    $("pg-pct").textContent = known ? `${Math.floor(pct)}%` : "…";
    $("pg-url").textContent = d.url;
    $("pg-url").title = d.url;
    $("pg-status").textContent = st.text;
    $("pg-status").className = `status ${st.cls}`;
    $("pg-dot").className = `dot ${d.status === "downloading" || d.status === "probing" ? "run" : st.cls}`;
    $("pg-size").textContent = known ? U.formatBytes(d.total_bytes) : "Unknown";
    $("pg-size").title = !known && d.is_media ? "The site decides the size" : "";
    $("pg-done").textContent = U.formatBytes(d.downloaded_bytes);
    $("pg-rate").textContent = d.status === "downloading" ? U.formatSpeed(d.speed_bps) : "--";
    $("pg-left").textContent = d.status === "downloading" && d.eta_seconds != null ? U.formatDuration(d.eta_seconds) : "--";
    if (d.is_torrent) {
      $("pg-resume-label").textContent = "Peers";
      $("pg-resume").textContent = `${d.peers || 0} connected · ${d.seeds || 0} seeds`;
    } else {
      $("pg-resume-label").textContent = "Resume capability";
      $("pg-resume").textContent = d.is_media ? "Yes (yt-dlp)" : d.supports_ranges ? "Yes" : d.status === "queued" || d.status === "probing" ? "Checking…" : "No";
    }

    const bar = $("pg-bar");
    bar.setAttribute("aria-valuenow", String(Math.round(pct)));
    bar.classList.toggle("running", d.status === "downloading");
    bar.classList.toggle("paused", d.status === "paused" || d.status === "pausing");
    bar.classList.toggle("failed", d.status === "error");
    bar.classList.toggle("busy", !known && U.isRunning(d));
    $("pg-fill").style.width = `${known ? pct : 0}%`;

    const pause = $("pg-pause");
    const action = d.status === "error" ? "Retry" : U.canResume(d) ? "Resume" : "Pause";
    $("pg-pause-label").textContent = action;
    pause.querySelector("use").setAttribute("href", action === "Retry" ? "#i-retry" : action === "Resume" ? "#i-play" : "#i-pause");
    pause.disabled = d.status === "pausing";

    sampleSpeed(d);
    renderConnections(d);
  }

  function statusText(d) {
    const s = U.statusInfo(d);
    switch (d.status) {
      case "downloading":
        // The engine's live note wins ("Finishing the file…" while Windows still holds the part file).
        return { text: d.note || "Receiving data…", cls: "" };
      case "probing":
        return { text: d.note || "Connecting…", cls: "" };
      case "queued":
        return { text: s.text, cls: "wait" };
      case "paused":
        return { text: "Paused", cls: "wait" };
      case "error":
        return { text: d.error || "Failed", cls: "bad" };
      default:
        return { text: s.text, cls: "" };
    }
  }

  function renderConnections(d) {
    const segs = $("pg-segments");
    const body = $("pg-conns");
    const blocks = Array.isArray(d.blocks) ? d.blocks.slice().sort((a, b) => a.start - b.start) : [];
    const total = d.total_bytes || 0;
    const caption = $("pg-seg-caption");

    segs.replaceChildren();
    body.replaceChildren();

    if (d.is_torrent || d.is_media || !blocks.length || !total) {
      caption.textContent = d.is_torrent ? "Pieces come from many peers at once" : d.is_media ? "Downloaded by yt-dlp" : "One connection";
      const tr = document.createElement("tr");
      tr.className = U.isRunning(d) ? "active" : d.status === "completed" ? "done" : "";
      [
        "1",
        U.formatBytes(d.downloaded_bytes),
        d.is_torrent ? `${d.peers || 0} peers` : U.isRunning(d) ? "Receiving data…" : statusText(d).text,
      ].forEach((t) => {
        const td = document.createElement("td");
        td.textContent = t;
        tr.appendChild(td);
      });
      body.appendChild(tr);
      if (total) {
        const seg = document.createElement("div");
        seg.className = "seg";
        seg.style.left = "0";
        seg.style.width = "100%";
        const got = document.createElement("div");
        got.className = "got";
        got.style.width = `${U.pct(d)}%`;
        seg.appendChild(got);
        segs.appendChild(seg);
      }
      return;
    }

    caption.textContent = "Start positions and download progress by connections";
    const running = d.status === "downloading";
    blocks.forEach((b, i) => {
      const len = Math.max(1, b.end - b.start + 1);
      const done = Math.min(len, Math.max(0, b.cursor - b.start));
      const seg = document.createElement("div");
      seg.className = `seg${b.done ? " done" : ""}`;
      seg.style.left = `${(b.start / total) * 100}%`;
      seg.style.width = `${(len / total) * 100}%`;
      const got = document.createElement("div");
      got.className = "got";
      got.style.width = `${(done / len) * 100}%`;
      seg.appendChild(got);
      if (!b.done && running) {
        const head = document.createElement("div");
        head.className = "head";
        head.style.left = `calc(${(done / len) * 100}% - 1px)`;
        seg.appendChild(head);
      }
      segs.appendChild(seg);

      const tr = document.createElement("tr");
      tr.className = b.done ? "done" : running ? "active" : "";
      [String(i + 1), `${Math.round(done / 1024).toLocaleString()} KB`, b.done ? "Complete" : running ? "Receiving data…" : "Waiting"].forEach((t) => {
        const td = document.createElement("td");
        td.textContent = t;
        tr.appendChild(td);
      });
      body.appendChild(tr);
    });
  }

  function showComplete() {
    const d = item;
    if (!shownComplete) {
      shownComplete = true;
      $("view-progress").hidden = true;
      $("view-complete").hidden = false;
      $("pop-min").hidden = true;
      holdButtons(["dc-open", "dc-folder"], () => $("dc-open").focus());
      win.setFocus().catch(() => {});
      $("dc-close").focus(); // "Open" takes over once it is enabled
    }
    setTitle("Download complete");
    setHeader("Download complete");
    const bytes = d.total_bytes || d.downloaded_bytes || 0;
    $("dc-name").textContent = d.filename;
    $("dc-name").title = d.filename;
    $("dc-size").textContent = `${U.formatBytes(bytes)} · ${bytes.toLocaleString()} bytes`;
    $("dc-url").value = d.url;
    $("dc-url").title = d.url;
    $("dc-path").value = d.save_path;
    $("dc-path").title = d.save_path;
  }

  // ───────────────────────────── start ─────────────────────────────

  invoke("get_settings")
    .then((s) => {
      settings = s || {};
      applyTheme();
    })
    .catch(() => {});
  if (conf.kind === "start") startView(conf.id);
  else if (conf.kind === "progress") progressView(conf.id);
})();
