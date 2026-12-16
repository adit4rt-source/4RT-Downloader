/* 4RT — the details panel on the right (one selected download). */
(function () {
  "use strict";

  const RT = window.RT;
  const U = RT.util;
  const $ = RT.$;
  const S = RT.state;

  const panel = $("inspector");
  const cache = {};
  const files = { id: null, status: null, seq: 0, timer: null, data: null, key: "", rows: [] };

  const show = (id, on) => {
    const el = $(id);
    if (el && el.hidden === on) el.hidden = !on;
  };
  const text = (id, value) => {
    const el = $(id);
    if (el && cache[id] !== value) {
      cache[id] = value;
      el.textContent = value;
    }
  };

  function current() {
    if (S.selected.size !== 1) return null;
    return S.byId.get([...S.selected][0]) || null;
  }

  function update() {
    const d = current();
    if (!d) {
      if (!panel.hidden) panel.hidden = true;
      stopDetails();
      return;
    }
    if (panel.hidden) panel.hidden = false;
    const now = Math.floor(Date.now() / 1000);
    const info = U.statusInfo(d, now);
    const done = d.status === "completed";
    const running = d.status === "downloading";
    const pct = U.pct(d);

    text("ins-source", d.source_label || "HTTP");
    text("ins-filename", d.filename || "…");
    $("ins-filename").title = d.filename || "";
    text("ins-pct", `${pct >= 99.95 || done ? Math.round(pct) : pct.toFixed(1)}%`);
    const fill = $("ins-fill");
    const width = `${pct.toFixed(2)}%`;
    if (cache.fill !== width || cache.fillId !== d.id) {
      // Another download was selected: jump to its value instead of sliding from the old one.
      const jump = cache.fillId !== d.id;
      if (jump) {
        fill.style.transition = "none";
        const body = panel.querySelector(".inspector-body");
        if (body) body.scrollTop = 0;
      }
      cache.fill = width;
      cache.fillId = d.id;
      fill.style.width = width;
      if (jump) {
        void fill.offsetWidth;
        fill.style.transition = "";
      }
    }
    text("ins-size", done ? U.formatBytes(d.total_bytes || d.downloaded_bytes, "") : U.sizeText(d));

    let statusText = info.text;
    if (d.note && U.isActive(d) && d.status !== "queued") statusText = d.note;
    text("ins-status", statusText);
    $("ins-status").className = `st-${info.cls}`;
    let speed = running && d.speed_bps ? `↓ ${U.formatSpeed(d.speed_bps)}` : "—";
    if (d.is_torrent && running && d.upload_bps) speed += `   ↑ ${U.formatSpeed(d.upload_bps)}`;
    text("ins-speed", speed);
    text("ins-eta", running && d.eta_seconds != null && d.speed_bps > 0 ? U.formatDuration(d.eta_seconds) : "—");
    text("ins-mode", U.modeTag(d));
    text("ins-cat", d.is_torrent ? "Torrent" : U.categoryOf(d).replace(/^./, (c) => c.toUpperCase()));
    text("ins-added", U.formatWhen(d.created_at));

    show("ins-done-row", done && !!d.completed_at);
    text("ins-done", U.formatWhen(d.completed_at));
    const avgRow = done && d.active_ms > 1500 && (d.total_bytes || d.downloaded_bytes);
    show("ins-avg-row", !!avgRow);
    if (avgRow) text("ins-avg", U.formatSpeed(((d.total_bytes || d.downloaded_bytes) * 1000) / d.active_ms));

    // torrent-only rows
    show("ins-peers-row", d.is_torrent);
    show("ins-uploaded-row", d.is_torrent);
    show("ins-hash-row", d.is_torrent && !!d.info_hash);
    if (d.is_torrent) {
      text("ins-peers", running ? `${d.peers} connected · ${d.seeds} ${d.seeds === 1 ? "seed" : "seeds"}` : "—");
      text("ins-uploaded", d.uploaded_bytes ? U.formatBytes(d.uploaded_bytes) : "—");
      text("ins-hash", d.info_hash || "");
    }

    const err = d.status === "error" ? d.error || "Unknown error" : d.status === "queued" && d.retries > 0 ? d.error || "" : "";
    show("ins-err-row", !!err);
    text("ins-err", err);
    text("ins-url", d.url || "");
    const finalDiffers = !!d.final_url && d.final_url !== d.url && !d.is_torrent;
    show("ins-final-row", finalDiffers);
    if (finalDiffers) text("ins-final", d.final_url);
    text("ins-path", d.save_path || d.save_dir || "—");

    // actions
    $("ins-open").disabled = !done;
    $("ins-redownload").disabled = ["downloading", "probing", "pausing"].includes(d.status);
    const copyLabel = d.is_torrent ? "Copy magnet link" : "Copy URL";
    text("ins-copy-url-label", copyLabel);
    $("ins-open").querySelector("span").textContent = d.is_torrent && d.file_count > 1 ? "Open folder" : "Open file";

    // chart + connections
    const showChart = !d.is_torrent || d.speed_history.length > 1;
    show("ins-chart-section", showChart && !done);
    if (showChart && !done) drawChart(d);
    const showBlocks = !d.is_media && !d.is_torrent && d.blocks.length > 1 && !done;
    show("ins-blocks-section", showBlocks);
    drawSegments(d, showBlocks);
    if (showBlocks) renderBlocks(d);

    // torrent file list
    show("ins-files-section", d.is_torrent && d.file_count > 0);
    if (d.is_torrent) ensureDetails(d);
    else stopDetails();
  }

  // ───────────────────────────── chart ─────────────────────────────

  function drawChart(d) {
    const h = d.speed_history || [];
    const peak = Math.max(1, ...h);
    const key = `${d.id}|${h.length}|${h[h.length - 1]}|${panel.clientWidth}`;
    text("ins-peak", `peak ${U.formatSpeed(peak > 1 ? peak : 0)}`);
    if (cache.chartKey === key) return;
    cache.chartKey = key;
    RT.drawSeries($("ins-chart"), [{ values: h, color: RT.cssVar("--accent"), alpha: 0.18 }], peak * 1.1);
  }

  // The progress bar of the panel also shows which parts of the file are already there.
  function drawSegments(d, enabled) {
    const canvas = $("ins-segs");
    const key = enabled ? `${d.id}|${d.blocks.map((b) => b.cursor + (b.done ? "d" : "")).join(",")}|${panel.clientWidth}` : "";
    if (cache.segKey === key) return;
    cache.segKey = key;
    const { ctx, w, h } = RT.fitCanvas(canvas);
    if (!enabled || !d.total_bytes) return;
    ctx.fillStyle = "rgba(255,255,255,0.26)";
    for (const b of d.blocks) {
      const have = b.done ? b.end + 1 - b.start : Math.max(0, b.cursor - b.start);
      if (have <= 0) continue;
      const x0 = (b.start / d.total_bytes) * w;
      const x1 = ((b.start + have) / d.total_bytes) * w;
      ctx.fillRect(x0, 0, Math.max(1, x1 - x0), h);
    }
    ctx.fillStyle = "rgba(0,0,0,0.35)";
    for (const b of d.blocks) {
      const x = (b.start / d.total_bytes) * w;
      if (x > 0.5) ctx.fillRect(Math.round(x), 0, 1, h);
    }
  }

  function renderBlocks(d) {
    const grid = $("ins-blocks");
    const blocks = d.blocks;
    text("ins-blocks-count", `${blocks.length} ${blocks.length === 1 ? "block" : "blocks"} · ${d.active_connections} active`);
    while (grid.children.length < blocks.length) grid.appendChild(RT.el("span", "block-cell"));
    while (grid.children.length > blocks.length) grid.lastElementChild.remove();
    blocks.forEach((b, i) => {
      const size = b.end - b.start + 1;
      const pct = b.done ? 100 : size > 0 ? Math.min(100, Math.max(0, ((b.cursor - b.start) / size) * 100)) : 0;
      const el = grid.children[i];
      const v = `${Math.round(pct)}`;
      if (el.dataset.p !== v) {
        el.dataset.p = v;
        el.style.setProperty("--p", `${v}%`);
        el.title = `Block ${i + 1}: ${v}%`;
      }
      el.classList.toggle("done", b.done);
    });
  }

  // ───────────────────────────── torrent files ─────────────────────────────

  function stopDetails() {
    clearInterval(files.timer);
    files.timer = null;
    files.id = null;
    files.data = null;
    files.key = "";
  }

  function ensureDetails(d) {
    const changed = files.id !== d.id;
    if (changed) {
      stopDetails();
      files.id = d.id;
      files.status = null;
      $("ins-files").textContent = "";
      files.rows = [];
    }
    const live = d.status === "downloading" || d.status === "probing" || d.status === "queued";
    if (files.status !== d.status) {
      files.status = d.status;
      fetchDetails(d.id);
    }
    if (live && !files.timer) files.timer = setInterval(() => fetchDetails(files.id), 1500);
    if (!live && files.timer) {
      clearInterval(files.timer);
      files.timer = null;
    }
  }

  async function fetchDetails(id) {
    if (!id) return;
    const seq = ++files.seq;
    let data;
    try {
      data = await RT.invoke("torrent_details", { id });
    } catch {
      return;
    }
    if (seq !== files.seq || files.id !== id) return;
    files.data = data;
    renderFiles(data);
  }

  function renderFiles(data) {
    const list = $("ins-files");
    const fl = data.files || [];
    const picked = fl.filter((f) => f.selected);
    text("ins-files-count", picked.length === fl.length ? `${fl.length} ${fl.length === 1 ? "file" : "files"}` : `${picked.length} of ${fl.length} files`);
    const key = fl.map((f) => `${f.index}:${f.path}`).join("|");
    if (files.key !== key) {
      files.key = key;
      list.textContent = "";
      files.rows = fl.map((f) => {
        const row = RT.el("div", "ins-file");
        row.innerHTML = '<span class="ins-file-name truncate"></span><span class="ins-file-size tabular"></span><div class="ins-file-bar"><div></div></div>';
        row.querySelector(".ins-file-name").textContent = f.path;
        row.querySelector(".ins-file-name").title = f.path;
        list.appendChild(row);
        return row;
      });
    }
    fl.forEach((f, i) => {
      const row = files.rows[i];
      if (!row) return;
      const pct = f.size > 0 ? Math.min(100, (f.done / f.size) * 100) : f.selected ? 100 : 0;
      row.classList.toggle("skipped", !f.selected);
      row.classList.toggle("complete", f.selected && f.done >= f.size);
      const size = row.querySelector(".ins-file-size");
      const label = !f.selected ? "skipped" : f.done >= f.size ? U.formatBytes(f.size) : `${U.formatBytes(f.done)} / ${U.formatBytes(f.size)}`;
      if (size.textContent !== label) size.textContent = label;
      row.querySelector(".ins-file-bar > div").style.width = `${pct.toFixed(1)}%`;
    });
  }

  // ───────────────────────────── buttons ─────────────────────────────

  $("ins-close").addEventListener("click", () => RT.list.clearSelection());
  $("ins-open").addEventListener("click", () => current() && RT.act.open(current().id));
  $("ins-reveal").addEventListener("click", () => current() && RT.act.reveal(current().id));
  $("ins-copy-url").addEventListener("click", () => {
    const d = current();
    if (d) RT.copyText(RT.linkOf(d), d.is_torrent ? "Magnet link copied" : "Link copied");
  });
  $("ins-redownload").addEventListener("click", async () => {
    const d = current();
    if (!d) return;
    const res = await RT.confirm({
      title: "Download again?",
      body: `“${d.filename}” will be downloaded from the start. ${d.status === "completed" ? "The existing file is replaced when the new download finishes." : "What was downloaded so far is discarded."}`,
      okText: "Download again",
    });
    if (res.ok) RT.act.redownload(d.id);
  });

  // The label span next to the copy icon needs an id so it can change for torrents.
  const copyLabel = $("ins-copy-url").querySelector("span");
  if (copyLabel) copyLabel.id = "ins-copy-url-label";

  RT.on("rendered", update);
  RT.on("selection", () => {
    cache.chartKey = "";
    cache.segKey = "";
    RT.requestRender();
  });
  window.addEventListener("resize", () => {
    cache.chartKey = "";
    cache.segKey = "";
  });

  RT.inspector = { update };
})();
