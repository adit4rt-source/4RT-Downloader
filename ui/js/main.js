/* 4RT — start-up, window controls, keyboard shortcuts and backend events. */
(function () {
  "use strict";

  const RT = window.RT;
  const U = RT.util;
  const $ = RT.$;
  const S = RT.state;

  // Dark by default; the saved choice is applied before anything is drawn.
  RT.applyTheme(RT.store.get("4rt-theme", "dark"));

  // The sidebar shrinks to icons in narrow windows: give every entry a name and a tooltip.
  document.querySelectorAll(".nav-item, .side-link").forEach((b) => {
    const label = b.querySelector(".nav-text") || b.querySelector("span:not(.nav-count)");
    const text = label ? label.textContent.trim() : "";
    if (text && !b.title) b.title = text;
    if (text) b.setAttribute("aria-label", text);
  });

  // ───────────────────────────── modals & menus ─────────────────────────────

  document.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", () => RT.closeModal(b.dataset.close)));
  document.querySelectorAll(".modal-backdrop").forEach((m) =>
    m.addEventListener("mousedown", (e) => {
      if (e.target === m) RT.closeModal(m.id);
    })
  );

  // ───────────────────────────── search ─────────────────────────────

  const search = $("search-input");
  const clear = $("search-clear");
  const applySearch = U.debounce(() => {
    S.search = search.value;
    RT.requestRender();
  }, 120);
  search.addEventListener("input", () => {
    clear.hidden = !search.value;
    applySearch();
  });
  clear.addEventListener("click", () => {
    search.value = "";
    clear.hidden = true;
    S.search = "";
    RT.requestRender();
    search.focus();
  });
  search.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && search.value) {
      e.stopPropagation();
      clear.click();
    }
  });

  // ───────────────────────────── keyboard ─────────────────────────────

  document.addEventListener("keydown", (e) => {
    const mod = e.ctrlKey || e.metaKey;
    const tag = e.target && e.target.tagName;
    const typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (e.target && e.target.isContentEditable);

    if (e.key === "Escape") {
      if (document.querySelector(".menu:not([hidden])")) {
        RT.closeMenus();
        return;
      }
      const top = RT.topModal();
      if (top) {
        RT.closeModal(top);
        return;
      }
      if (!typing && RT.list.handleKey(e)) e.preventDefault();
      return;
    }
    if (mod && e.key.toLowerCase() === "n") {
      e.preventDefault();
      if (!RT.anyModalOpen()) RT.openAdd({});
      return;
    }
    if (mod && e.key.toLowerCase() === "f") {
      e.preventDefault();
      if (!RT.anyModalOpen()) {
        search.focus();
        search.select();
      }
      return;
    }
    if (mod && e.key === ",") {
      e.preventDefault();
      if (!RT.anyModalOpen()) RT.openSettings("general");
      return;
    }
    if (typing || RT.anyModalOpen() || mod && e.key.toLowerCase() !== "a") return;
    // Space / Enter on a focused button must press that button, not act on the list.
    if ((e.key === " " || e.key === "Enter") && e.target.closest && e.target.closest("button, a, summary")) return;
    if (RT.list.handleKey(e)) e.preventDefault();
  });

  document.addEventListener("contextmenu", (e) => {
    if (!e.target.closest("input, textarea, .selectable")) e.preventDefault();
  });

  // ───────────────────────────── window controls ─────────────────────────────

  function bindWindowControls() {
    if (!RT.isTauri) {
      $("win-controls").hidden = true;
      $("preview-tag").hidden = false;
      return;
    }
    const win = window.__TAURI__.window.getCurrentWindow();
    const shell = $("app");
    const sync = async () => {
      try {
        shell.classList.toggle("maximized", await win.isMaximized());
      } catch {
        /* the permission is optional */
      }
    };
    $("win-min").addEventListener("click", () => win.minimize());
    $("win-max").addEventListener("click", () => win.toggleMaximize().then(sync, sync));
    $("win-close").addEventListener("click", () => win.close());
    if (typeof win.onResized === "function") win.onResized(sync);
    sync();
  }

  // ───────────────────────────── boot ─────────────────────────────

  async function listenToBackend() {
    await RT.listen("4rt:state", (ev) => RT.applySnapshot(ev.payload));
    await RT.listen("4rt:open-add", (ev) => RT.emit("open-add", ev.payload));
    await RT.listen("4rt:clipboard", (ev) => RT.emit("clipboard-links", ev.payload));
    await RT.listen("4rt:schedule", (ev) => RT.emit("schedule-event", ev.payload));
    await RT.listen("4rt:done", (ev) => {
      const d = ev.payload;
      if (d && d.filename) RT.toast(`Completed: ${d.filename}`, "success");
    });
    await RT.listen("4rt:failed", (ev) => {
      const d = ev.payload;
      if (d && d.filename) RT.toast(`Failed: ${d.filename}${d.error ? " — " + d.error : ""}`, "error", 6500);
    });
  }

  async function boot() {
    bindWindowControls();
    let showTimer = null;
    if (RT.isTauri) showTimer = setTimeout(() => RT.invoke("app_ready").catch(() => {}), 4000);
    try {
      const snap = await RT.invoke("get_state");
      RT.applySnapshot(snap);
      if (snap && snap.settings && snap.settings.theme) RT.applyTheme(snap.settings.theme);
      await listenToBackend();
      RT.refreshTools();
    } catch (e) {
      console.error("[4RT] start-up failed", e);
      RT.toast(`Could not start: ${RT.errorText(e)}`, "error", 8000);
    }
    RT.requestRender();
    // Draw once, then let the window appear: no blank flash.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        clearTimeout(showTimer);
        if (RT.isTauri) RT.invoke("app_ready").catch(() => {});
      })
    );
    RT.state.ready = true;
  }

  // Countdown texts ("Retrying in 12s") need a re-render even when nothing else changed.
  setInterval(() => {
    if (RT.list.hasTimeBasedText()) RT.requestRender();
  }, 1000);

  window.addEventListener("unhandledrejection", (e) => console.error("[4RT] unhandled rejection", e.reason));

  boot();
})();
