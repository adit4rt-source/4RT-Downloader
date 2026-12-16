/* 4RT — shared state, backend access and small UI services (toasts, modals, menus). */
(function () {
  "use strict";

  const RT = (window.RT = window.RT || {});
  const U = RT.util;
  const $ = (id) => document.getElementById(id);
  RT.$ = $;

  // ───────────────────────────── backend ─────────────────────────────

  RT.isTauri = !!(window.__TAURI__ && window.__TAURI__.core);
  RT.invoke = (cmd, args) => (RT.isTauri ? window.__TAURI__.core.invoke(cmd, args || {}) : RT.mock.invoke(cmd, args || {}));
  RT.listen = (name, fn) => (RT.isTauri ? window.__TAURI__.event.listen(name, fn) : RT.mock.listen(name, fn));
  RT.errorText = (e) => (typeof e === "string" ? e : (e && e.message) || String(e));

  // ───────────────────────────── state ─────────────────────────────

  const store = {
    get(key, fallback) {
      try {
        return localStorage.getItem(key) ?? fallback;
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem(key, value);
      } catch {
        /* private mode: the choice just is not remembered */
      }
    },
  };
  RT.store = store;

  const HISTORY = 60;
  RT.state = {
    downloads: [],
    byId: new Map(),
    settings: {},
    bridgePort: null,
    totalSpeed: 0,
    netDown: 0,
    netUp: 0,
    version: "",
    tools: null,
    view: "all",
    search: "",
    sort: U.SORTS.some((s) => s.id === store.get("4rt-sort")) ? store.get("4rt-sort") : "added-desc",
    selected: new Set(),
    anchor: null,
    histDown: [],
    histUp: [],
    lastSample: 0,
  };
  const S = RT.state;

  const handlers = {};
  RT.on = (ev, fn) => (handlers[ev] = handlers[ev] || []).push(fn);
  RT.emit = (ev, ...args) =>
    (handlers[ev] || []).forEach((fn) => {
      try {
        fn(...args);
      } catch (e) {
        console.error(`[4RT] handler for "${ev}" failed`, e);
      }
    });

  RT.applySnapshot = function (snap) {
    if (!snap) return;
    S.downloads = Array.isArray(snap.downloads) ? snap.downloads : [];
    S.byId = new Map(S.downloads.map((d) => [d.id, d]));
    if (snap.settings) S.settings = snap.settings;
    S.bridgePort = snap.bridge_port == null ? null : snap.bridge_port;
    S.totalSpeed = snap.total_speed_bps || 0;
    S.netDown = snap.net_down_bps || 0;
    S.netUp = snap.net_up_bps || 0;
    if (snap.version) S.version = snap.version;
    S.afterAction = snap.after_action || "none";
    S.afterCountdown = snap.after_countdown || 0;

    let selectionChanged = false;
    for (const id of [...S.selected]) {
      if (!S.byId.has(id)) {
        S.selected.delete(id);
        selectionChanged = true;
      }
    }
    if (S.anchor && !S.byId.has(S.anchor)) S.anchor = null;

    const now = performance.now();
    if (now - S.lastSample >= 900) {
      S.lastSample = now;
      S.histDown.push(S.netDown);
      S.histUp.push(S.netUp);
      if (S.histDown.length > HISTORY) S.histDown.shift();
      if (S.histUp.length > HISTORY) S.histUp.shift();
    }
    RT.emit("state");
    if (selectionChanged) RT.emit("selection");
  };

  RT.selectedItems = () => [...S.selected].map((id) => S.byId.get(id)).filter(Boolean);

  // ───────────────────────────── theme ─────────────────────────────

  RT.applyTheme = function (theme) {
    const t = RT.util.themeInfo(theme);
    const html = document.documentElement;
    if (html.dataset.theme === t.id && html.dataset.base === t.base) return;
    html.dataset.theme = t.id;
    html.dataset.base = t.base;
    store.set("4rt-theme", t.id);
    RT.emit("theme", t.id);
  };

  // ───────────────────────────── icons / dom helpers ─────────────────────────────

  RT.icon = (name, cls) => `<svg class="ic${cls ? " " + cls : ""}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

  RT.el = function (tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };

  RT.setText = function (el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  };

  // ───────────────────────────── toasts ─────────────────────────────

  /** `action` (optional): { label, run } — a button inside the toast. */
  RT.toast = function (text, kind, ms, action) {
    const stack = $("toast-stack");
    if (!stack) return;
    const k = kind || "info";
    const el = RT.el("div", `toast toast-${k}`);
    el.setAttribute("role", k === "error" ? "alert" : "status");
    el.innerHTML = RT.icon(k === "error" ? "alert" : k === "success" ? "check" : "info");
    el.appendChild(RT.el("span", "toast-text", String(text)));
    if (action && action.label) {
      const btn = RT.el("button", "btn btn-sm btn-primary toast-action", action.label);
      btn.type = "button";
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        clearTimeout(timer);
        close();
        action.run();
      });
      el.appendChild(btn);
    }
    stack.appendChild(el);
    while (stack.children.length > 4) stack.firstElementChild.remove();
    const close = () => {
      el.classList.add("out");
      setTimeout(() => el.remove(), 200);
    };
    const timer = setTimeout(close, ms || 3200);
    el.addEventListener("click", () => {
      clearTimeout(timer);
      close();
    });
  };

  /** Runs a backend call and shows its error as a toast; resolves to `undefined` on failure. */
  RT.safe = async function (promise, successText) {
    try {
      const result = await promise;
      if (successText) RT.toast(successText, "success");
      return result === undefined ? null : result;
    } catch (e) {
      RT.toast(RT.errorText(e), "error", 5200);
      return undefined;
    }
  };

  RT.copyText = async function (text, doneText) {
    try {
      await navigator.clipboard.writeText(text);
      RT.toast(doneText || "Copied", "success", 1800);
    } catch {
      RT.toast("Could not copy to the clipboard", "error");
    }
  };

  // ───────────────────────────── modals ─────────────────────────────

  const modalStack = [];
  const closeHooks = new Map();
  const returnFocus = new Map();

  RT.openModal = function (id, focusId) {
    const m = $(id);
    if (!m) return;
    if (!modalStack.includes(id)) {
      modalStack.push(id);
      returnFocus.set(id, document.activeElement);
    }
    m.hidden = false;
    requestAnimationFrame(() => {
      const f = focusId ? $(focusId) : m.querySelector("input:not([readonly]):not([type=checkbox]), textarea, select, button");
      if (f && typeof f.focus === "function") {
        f.focus();
        if (typeof f.select === "function" && f.tagName === "INPUT" && f.type === "text") f.select();
      }
    });
  };

  RT.closeModal = function (id) {
    const m = $(id);
    if (!m || m.hidden) return;
    m.hidden = true;
    const i = modalStack.indexOf(id);
    if (i >= 0) modalStack.splice(i, 1);
    const hook = closeHooks.get(id);
    closeHooks.delete(id);
    if (hook) hook();
    const back = returnFocus.get(id);
    returnFocus.delete(id);
    if (back && typeof back.focus === "function" && document.contains(back)) back.focus();
  };

  RT.onModalClose = (id, fn) => closeHooks.set(id, fn);
  RT.topModal = () => modalStack[modalStack.length - 1] || null;
  RT.anyModalOpen = () => modalStack.length > 0;

  RT.confirm = function (opts) {
    return new Promise((resolve) => {
      $("confirm-title").textContent = opts.title || "Are you sure?";
      $("confirm-body").textContent = opts.body || "";
      const wrap = $("confirm-check-wrap");
      wrap.hidden = !opts.checkLabel;
      $("confirm-check").checked = !!opts.checked;
      $("confirm-check-label").textContent = opts.checkLabel || "";
      const ok = $("confirm-ok");
      ok.textContent = opts.okText || "OK";
      ok.classList.toggle("btn-danger", !!opts.danger);
      ok.classList.toggle("btn-primary", !opts.danger);
      let settled = false;
      const finish = (answer) => {
        if (settled) return;
        settled = true;
        ok.removeEventListener("click", onOk);
        $("confirm-cancel").removeEventListener("click", onCancel);
        closeHooks.delete("modal-confirm");
        RT.closeModal("modal-confirm");
        resolve(answer);
      };
      const onOk = () => finish({ ok: true, checked: $("confirm-check").checked });
      const onCancel = () => finish({ ok: false, checked: false });
      ok.addEventListener("click", onOk);
      $("confirm-cancel").addEventListener("click", onCancel);
      closeHooks.set("modal-confirm", () => finish({ ok: false, checked: false }));
      RT.openModal("modal-confirm", opts.danger ? "confirm-cancel" : "confirm-ok");
    });
  };

  // ───────────────────────────── menus ─────────────────────────────

  RT.closeMenus = function () {
    document.querySelectorAll(".menu:not([hidden])").forEach((m) => (m.hidden = true));
    document.querySelectorAll('[aria-haspopup][aria-expanded="true"]').forEach((b) => b.setAttribute("aria-expanded", "false"));
  };

  /** items: `{label, icon, kbd, danger, disabled, checked, action}` | `{sep:true}` | `{header:"text"}`. */
  RT.fillMenu = function (menu, items) {
    menu.textContent = "";
    for (const it of items) {
      if (it.sep) {
        menu.appendChild(RT.el("div", "menu-sep"));
        continue;
      }
      if (it.header) {
        menu.appendChild(RT.el("div", "menu-header", it.header));
        continue;
      }
      const b = RT.el("button", "menu-item" + (it.danger ? " danger" : "") + (it.checked ? " checked" : ""));
      b.type = "button";
      b.setAttribute("role", it.radio ? "menuitemradio" : "menuitem");
      if (it.radio) b.setAttribute("aria-checked", it.checked ? "true" : "false");
      b.disabled = !!it.disabled;
      if (it.id) b.dataset.id = it.id;
      // `swatch`: a theme name; the dot shows that theme's colours.
      b.innerHTML = it.swatch ? `<span class="theme-dot" data-theme-preview="${it.swatch}"></span>` : it.icon ? RT.icon(it.icon) : '<span class="ic-ph"></span>';
      b.appendChild(RT.el("span", "menu-text", it.label));
      if (it.kbd) b.appendChild(RT.el("kbd", "", it.kbd));
      if (it.checked) b.insertAdjacentHTML("beforeend", RT.icon("check", "menu-check"));
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        RT.closeMenus();
        if (it.action) it.action();
      });
      menu.appendChild(b);
    }
  };

  /** Opens `menu` below/above `trigger` (a button with aria-haspopup). */
  RT.toggleMenu = function (menu, trigger) {
    const wasOpen = !menu.hidden;
    RT.closeMenus();
    if (wasOpen) return false;
    menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    return true;
  };

  RT.openMenuAt = function (menu, x, y) {
    RT.closeMenus();
    menu.hidden = false;
    menu.style.left = "0px";
    menu.style.top = "0px";
    const r = menu.getBoundingClientRect();
    const left = U.clamp(x, 6, Math.max(6, window.innerWidth - r.width - 6));
    const top = U.clamp(y, 6, Math.max(6, window.innerHeight - r.height - 6));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    const first = menu.querySelector(".menu-item:not([disabled])");
    if (first) first.focus({ preventScroll: true });
  };

  document.addEventListener("mousedown", (e) => {
    if (!e.target.closest(".menu") && !e.target.closest("[aria-haspopup]")) RT.closeMenus();
  });
  window.addEventListener("blur", () => RT.closeMenus());
  window.addEventListener("resize", () => RT.closeMenus());

  // ───────────────────────────── backend actions ─────────────────────────────

  RT.act = {
    pause: (ids) => RT.safe(RT.invoke("pause_many", { ids })),
    resume: (ids) => RT.safe(RT.invoke("resume_many", { ids })),
    remove: (ids, deleteFiles) => RT.safe(RT.invoke("remove_many", { ids, deleteFiles: !!deleteFiles })),
    redownload: (id) => RT.safe(RT.invoke("redownload", { id })),
    open: (id) => RT.safe(RT.invoke("open_download", { id })),
    reveal: (id) => RT.safe(RT.invoke("reveal_download", { id })),
  };

  /** What "Copy link" copies: the magnet link for torrents, the address for everything else. */
  RT.linkOf = (item) => item.url;

  // ───────────────────────────── small shared helpers ─────────────────────────────

  RT.readFileAsBase64 = function (file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("Cannot read that file"));
      reader.onload = () => {
        const text = String(reader.result || "");
        resolve(text.slice(text.indexOf(",") + 1));
      };
      reader.readAsDataURL(file);
    });
  };

  RT.readFileAsText = function (file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("Cannot read that file"));
      reader.onload = () => resolve(String(reader.result || ""));
      reader.readAsText(file);
    });
  };

  RT.relativeTick = null; // set by list.js: re-render when time-based texts change
})();
