/* 4RT — settings dialog, theme switch and the media-tool check. */
(function () {
  "use strict";

  const RT = window.RT;
  const U = RT.util;
  const $ = RT.$;
  const S = RT.state;
  const qsa = (sel, root) => [...(root || document).querySelectorAll(sel)];

  let themeAtOpen = null;
  let saved = false;

  // ───────────────────────────── theme gallery (Settings → Appearance) ─────────────────────────────

  /** One card per theme; the small picture is drawn with that theme's own colours and fonts. */
  function buildThemeGrid() {
    const grid = $("set-theme");
    grid.textContent = "";
    for (const t of U.THEMES) {
      const card = RT.el("label", "theme-card");
      card.dataset.themeId = t.id;
      card.innerHTML =
        `<input type="radio" name="theme" value="${t.id}" />` +
        `<span class="theme-thumb" data-theme-preview="${t.id}" aria-hidden="true">` +
        `<span class="tt-bar"><i></i></span><span class="tt-side"><i></i><i></i><i></i></span>` +
        `<span class="tt-main"><span class="tt-aa">Aa</span><b></b><b></b><span class="tt-track"><span></span></span><span class="tt-btn"></span></span>` +
        `</span>`;
      card.appendChild(RT.el("span", "theme-name", t.name));
      card.appendChild(RT.el("small", "theme-note", t.note));
      grid.appendChild(card);
    }
  }
  buildThemeGrid();
  const themeChoice = () => {
    const c = document.querySelector('#set-theme input[name="theme"]:checked');
    return c ? c.value : U.themeInfo(S.settings.theme).id;
  };
  function setThemeChoice(theme) {
    const id = U.themeInfo(theme).id;
    qsa('#set-theme input[name="theme"]').forEach((r) => (r.checked = r.value === id));
  }

  // ───────────────────────────── tools (yt-dlp / ffmpeg) ─────────────────────────────

  RT.refreshTools = async function () {
    const t = await RT.safe(RT.invoke("check_tools"));
    if (t) {
      S.tools = t;
      RT.requestRender();
      fillTools();
    }
  };

  function fillTools() {
    const t = S.tools;
    const row = (id, v) => {
      const el = $(id);
      el.textContent = !t ? "checking…" : v ? v : "not found";
      el.classList.toggle("ok", !!(t && v));
      el.classList.toggle("bad", !!(t && !v));
    };
    row("tool-ytdlp", t && t.ytdlp);
    row("tool-ffmpeg", t && t.ffmpeg);
  }

  // ───────────────────────────── open / fill ─────────────────────────────

  function showTab(name) {
    qsa(".stab").forEach((b) => b.classList.toggle("active", b.dataset.stab === name));
    qsa(".spanel").forEach((p) => (p.hidden = p.dataset.spanel !== name));
  }
  qsa(".stab").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.stab)));

  function fill() {
    const s = S.settings;
    $("set-dir").value = s.download_dir || "";
    $("set-categorize").checked = !!s.auto_categorize;
    $("set-tray").checked = s.close_to_tray !== false;
    $("set-startup").checked = !!s.launch_at_startup;
    $("set-notify").checked = s.notify_on_complete !== false;
    $("set-start-dialog").checked = s.show_start_dialog !== false;
    $("set-progress-window").checked = s.show_progress_window !== false;
    $("set-complete-dialog").checked = s.show_complete_dialog !== false;
    $("set-clipboard").checked = !!s.clipboard_watch;
    $("set-sched").checked = !!s.schedule_enabled;
    $("set-sched-start").value = s.schedule_start || "02:00";
    $("set-sched-stop").value = s.schedule_stop || "07:00";
    const days = s.schedule_days == null ? 0x7f : s.schedule_days;
    qsa("#set-sched-days input").forEach((c) => (c.checked = !!(days & (1 << Number(c.value)))));
    // The theme on screen: a choice from the title-bar menu may not be saved yet.
    setThemeChoice(document.documentElement.dataset.theme || s.theme);
    $("set-conns").value = s.max_connections || 8;
    $("set-concurrent").value = s.max_concurrent_downloads || 3;
    $("set-limit").value = s.speed_limit_kbps || 0;
    $("set-retries").value = s.auto_retries == null ? 3 : s.auto_retries;
    $("set-proxy").value = s.proxy || "";
    const q = s.ytdlp_quality || "1080";
    $("set-quality").value = [...$("set-quality").options].some((o) => o.value === q) ? q : "1080";
    $("set-port").value = s.bridge_port || 17890;
    $("set-error").hidden = true;
    $("about-version").textContent = S.version ? `version ${S.version}` : "";
    $("set-bridge-state").textContent = S.bridgePort ? `Listening on 127.0.0.1:${S.bridgePort}` : "Not running — the port may be in use";
    $("set-bridge-state").classList.toggle("ok", !!S.bridgePort);
    $("set-bridge-state").classList.toggle("bad", !S.bridgePort);
    fillTools();
  }

  function open(tab) {
    fill();
    showTab(tab || "general");
    themeAtOpen = document.documentElement.dataset.theme;
    saved = false;
    // Closing without saving (Cancel, ×, Esc, click outside) forgets the theme that was only previewed.
    RT.onModalClose("modal-settings", () => {
      if (!saved && themeAtOpen) RT.applyTheme(themeAtOpen);
    });
    RT.openModal("modal-settings", "set-dir");
    RT.refreshTools();
  }
  RT.openSettings = open;
  RT.on("open-settings", open);
  $("btn-settings").addEventListener("click", () => open("general"));
  $("btn-scheduler").addEventListener("click", () => open("schedule"));

  // Choosing a card shows the theme at once; Cancel brings the old one back.
  $("set-theme").addEventListener("change", () => RT.applyTheme(themeChoice()));

  $("set-pick-dir").addEventListener("click", async () => {
    const dir = await RT.safe(RT.invoke("pick_folder"));
    if (dir) $("set-dir").value = dir;
  });

  // ───────────────────────────── save ─────────────────────────────

  const num = (id, lo, hi, fallback) => {
    const v = Math.round(Number($(id).value));
    return Number.isFinite(v) ? U.clamp(v, lo, hi) : fallback;
  };

  function showError(msg) {
    const e = $("set-error");
    e.textContent = msg;
    e.hidden = !msg;
    if (msg) showTab(/schedule|time like|day/i.test(msg) ? "schedule" : "network");
  }

  $("form-settings").addEventListener("submit", async (e) => {
    e.preventDefault();
    const proxy = $("set-proxy").value.trim();
    if (proxy && !/^(https?|socks5h?|socks4):\/\/[^\s/]+/i.test(proxy)) {
      showError("The proxy must look like http://host:port or socks5://host:port.");
      return;
    }
    showError("");
    const next = Object.assign({}, S.settings, {
      download_dir: $("set-dir").value.trim() || S.settings.download_dir,
      auto_categorize: $("set-categorize").checked,
      close_to_tray: $("set-tray").checked,
      launch_at_startup: $("set-startup").checked,
      notify_on_complete: $("set-notify").checked,
      show_start_dialog: $("set-start-dialog").checked,
      show_progress_window: $("set-progress-window").checked,
      show_complete_dialog: $("set-complete-dialog").checked,
      clipboard_watch: $("set-clipboard").checked,
      schedule_enabled: $("set-sched").checked,
      schedule_start: $("set-sched-start").value || "02:00",
      schedule_stop: $("set-sched-stop").value || "07:00",
      schedule_days: qsa("#set-sched-days input").reduce((m, c) => (c.checked ? m | (1 << Number(c.value)) : m), 0),
      theme: themeChoice(),
      max_connections: num("set-conns", 1, 32, 8),
      max_concurrent_downloads: num("set-concurrent", 1, 10, 3),
      speed_limit_kbps: num("set-limit", 0, 10000000, 0),
      auto_retries: num("set-retries", 0, 20, 3),
      proxy,
      ytdlp_quality: $("set-quality").value,
      bridge_port: num("set-port", 1024, 65535, 17890),
    });
    let result;
    clearTimeout(themeSaveTimer); // this save carries the theme too
    try {
      result = await RT.invoke("save_settings", { settings: next });
    } catch (err) {
      showError(RT.errorText(err));
      return;
    }
    saved = true;
    S.settings = result || next;
    RT.applyTheme(S.settings.theme);
    RT.closeModal("modal-settings");
    RT.toast("Settings saved", "success", 1800);
    if (next.bridge_port !== (S.bridgePort || next.bridge_port)) RT.toast("The browser bridge port changes when 4RT restarts.", "info", 4500);
    RT.requestRender();
  });

  // ───────────────────────────── theme menu in the title bar ─────────────────────────────

  let themeSaveTimer = null;
  function chooseTheme(next) {
    RT.applyTheme(next);
    clearTimeout(themeSaveTimer);
    // Saved a moment later, so quick changes make one write. The settings are read when the timer
    // fires: a state update arriving in between carries the old theme and must not be saved.
    themeSaveTimer = setTimeout(async () => {
      const saved = await RT.safe(RT.invoke("save_settings", { settings: Object.assign({}, S.settings, { theme: next }) }));
      if (saved) S.settings = saved;
    }, 400);
  }
  $("btn-theme").addEventListener("click", () => {
    const menu = $("theme-menu");
    const current = document.documentElement.dataset.theme;
    RT.fillMenu(menu, [
      { header: "Theme" },
      ...U.THEMES.map((t) => ({ id: t.id, label: t.name, swatch: t.id, radio: true, checked: t.id === current, action: () => chooseTheme(t.id) })),
      { sep: true },
      { label: "More in Settings…", icon: "gear", action: () => open("appearance") },
    ]);
    RT.toggleMenu(menu, $("btn-theme"));
  });

  // ───────────────────────────── quit ─────────────────────────────

  $("btn-quit").addEventListener("click", async () => {
    const running = S.downloads.filter((d) => U.isActive(d)).length;
    const res = await RT.confirm({
      title: "Quit 4RT?",
      body: running ? `${running} ${running === 1 ? "download is" : "downloads are"} still running. They are paused and continue the next time you start 4RT.` : "The browser extension needs 4RT to be running.",
      okText: "Quit",
      danger: true,
    });
    if (res.ok) RT.invoke("quit_app").catch(() => {});
  });
})();
