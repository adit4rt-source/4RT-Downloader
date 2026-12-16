// The options page: every control saves as soon as it changes (chrome.storage.local), and the
// service worker and the page scripts pick the new values up from there.
"use strict";

const FourRT = globalThis.FourRT;
const $ = (id) => document.getElementById(id);
const TEXT_KEYS = ["types", "excludeSites"];
const SWITCHES = ["intercept", "magnets", "videoButton"];

let savedTimer = null;
function flashSaved() {
  const s = $("saved");
  s.classList.add("show");
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => s.classList.remove("show"), 1400);
}

function save(patch) {
  chrome.storage.local.set(patch).then(flashSaved, () => {});
}

function fill(settings) {
  for (const k of SWITCHES) $(k).checked = settings[k];
  for (const k of TEXT_KEYS) $(k).value = settings[k];
  $("minSizeMB").value = String(settings.minSizeMB);
  for (const r of document.querySelectorAll('input[name="typeMode"]')) r.checked = r.value === settings.typeMode;
  syncRules(settings);
}

/** The type list only matters when a mode that uses it is chosen. */
function syncRules(settings) {
  $("types").disabled = settings.typeMode === "all";
  $("rules").style.opacity = settings.intercept ? "1" : "0.65";
}

async function current() {
  return FourRT.normalizeSettings(await chrome.storage.local.get(Object.keys(FourRT.DEFAULTS)));
}

async function showConnection() {
  const res = await FourRT.send({ type: "ping" });
  const pill = $("status");
  if (res && res.ok) {
    $("status-text").textContent = "Connected";
    pill.className = "pill online";
    $("conn-detail").textContent = `4RT ${res.version || ""} is running and answers on 127.0.0.1:${res.port}.`.replace("4RT  ", "4RT ");
    if (res.theme) FourRT.applyTheme(res.theme);
  } else {
    $("status-text").textContent = "App offline";
    pill.className = "pill offline";
    $("conn-detail").textContent = "4RT is not running. Start the app; this page finds it by itself (ports 17890–17899).";
  }
  const id = document.documentElement.dataset.theme || "dark";
  $("theme-name").textContent = (FourRT.THEMES[id] || FourRT.THEMES.dark).name;
}

async function showShortcuts() {
  const dl = $("shortcuts");
  let commands = [];
  try {
    commands = await chrome.commands.getAll();
  } catch {
    // not available
  }
  const rows = [];
  for (const c of commands) {
    if (!c.description) continue;
    const dt = FourRT.el("dt");
    if (c.shortcut) {
      for (const [i, part] of c.shortcut.split("+").entries()) {
        if (i) dt.append(document.createTextNode(" + "));
        dt.append(FourRT.el("kbd", null, part));
      }
    } else dt.append(FourRT.el("span", "muted", "not set"));
    rows.push(dt, FourRT.el("dd", null, c.description));
  }
  dl.replaceChildren(...rows);
  const firefox = /firefox/i.test(navigator.userAgent);
  $("shortcut-hint").textContent = firefox
    ? "To change a shortcut: open the add-ons page (about:addons), click the gear, then “Manage Extension Shortcuts”."
    : "To change a shortcut: open your browser's extensions page, then “Keyboard shortcuts” (chrome://extensions/shortcuts or edge://extensions/shortcuts).";
}

async function init() {
  await FourRT.wearSavedTheme();
  fill(await current());

  for (const k of SWITCHES) {
    $(k).addEventListener("change", async (e) => {
      save({ [k]: e.target.checked });
      syncRules({ ...(await current()), [k]: e.target.checked });
    });
  }
  for (const r of document.querySelectorAll('input[name="typeMode"]')) {
    r.addEventListener("change", async () => {
      if (!r.checked) return;
      save({ typeMode: r.value });
      syncRules({ ...(await current()), typeMode: r.value });
    });
  }
  for (const k of TEXT_KEYS) $(k).addEventListener("change", (e) => save({ [k]: e.target.value }));
  $("minSizeMB").addEventListener("change", (e) => {
    const n = FourRT.normalizeSettings({ minSizeMB: e.target.value }).minSizeMB;
    e.target.value = String(n);
    save({ minSizeMB: n });
  });
  $("reset").addEventListener("click", async () => {
    await chrome.storage.local.set({ ...FourRT.DEFAULTS });
    fill(await current());
    flashSaved();
  });
  $("retest").addEventListener("click", () => {
    $("status-text").textContent = "Checking…";
    showConnection();
  });

  if (!(await FourRT.hasSiteAccess())) {
    $("perm").hidden = false;
    $("grant").addEventListener("click", async () => {
      if (await FourRT.askSiteAccess()) $("perm").hidden = true;
    });
  }
  const manifest = chrome.runtime.getManifest();
  $("about").textContent = `4RT Downloader extension ${manifest.version}`;
  showShortcuts();
  showConnection();
}

init();
