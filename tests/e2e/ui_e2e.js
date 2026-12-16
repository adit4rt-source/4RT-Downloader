// UI end-to-end run of the real 4RT executable: the actual window (WebView2) is driven through
// the DOM like a user would — Add dialog, probing, torrent file picking, list, inspector, settings.
// Isolated profile + loopback seeder: nothing touches the user's data or the internet.
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, execSync } = require('child_process');

const common = require('./common');
const ROOT = common.WORK;
const EXE = common.appExe();
const TEST_EXE = common.testExe();
const DATA = path.join(ROOT, 'u_data');
const DL = path.join(ROOT, 'u_dl');
const WV2 = path.join(ROOT, 'u_wv2');
const SRC = path.join(ROOT, 'u_src');
const TOR = path.join(ROOT, 'u_torrents');
const SHOTS = path.join(ROOT, 'shots');
const CDP_PORT = 9334;
const HTTP_PORT = 18091;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
let fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log(`  PASS  ${name}`);
  } else {
    fail++;
    failures.push(name);
    console.log(`  FAIL  ${name}${detail !== undefined ? '  -> ' + JSON.stringify(detail) : ''}`);
  }
}
const section = (t) => console.log(`\n== ${t}`);
async function waitFor(fn, timeout = 30000, every = 150, what = 'condition') {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timeout waiting for ${what}`);
    await sleep(every);
  }
}
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
function listFiles(dir, prefix = '') {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFiles(path.join(dir, e.name), rel));
    else out.push(rel);
  }
  return out.sort();
}

// ───────────── app process + CDP ─────────────
let app = null;
let ws = null;
let msgId = 0;
const pending = new Map();
const consoleProblems = [];
let peerList = '';

function launch() {
  const out = fs.openSync(path.join(ROOT, 'app_ui.log'), 'a');
  app = spawn(EXE, [], {
    env: {
      ...process.env,
      FOURRT_DATA_DIR: DATA,
      FOURRT_TORRENT_LOOPBACK: '1',
      FOURRT_TORRENT_PEERS: peerList,
      WEBVIEW2_USER_DATA_FOLDER: WV2,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT}`,
    },
    stdio: ['ignore', out, out],
  });
}
const cdp = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, (m) => (m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result)));
    ws.send(JSON.stringify({ id, method, params }));
  });
async function connect() {
  const target = await waitFor(
    async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
        const list = await r.json();
        return list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      } catch {
        return null;
      }
    },
    40000, 300, 'webview debug target'
  );
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = () => rej(new Error('ws error'));
  });
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id)(m);
      pending.delete(m.id);
      return;
    }
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      consoleProblems.push(`exception: ${d.text} ${(d.exception && d.exception.description) || ''}`.slice(0, 300));
    } else if (m.method === 'Runtime.consoleAPICalled' && (m.params.type === 'error' || m.params.type === 'assert')) {
      consoleProblems.push(`console.${m.params.type}: ${m.params.args.map((a) => a.value ?? a.description).join(' ')}`.slice(0, 300));
    } else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
      consoleProblems.push(`log: ${m.params.entry.text} ${m.params.entry.url || ''}`.slice(0, 300));
    }
  };
  await cdp('Runtime.enable');
  await cdp('Log.enable');
  await waitFor(async () => (await evalJs('typeof window.__TAURI__ !== "undefined" && typeof window.RT !== "undefined"')) === true, 30000, 200, 'RT + __TAURI__');
}
function evalJs(expression) {
  return cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }).then((r) => {
    if (r.exceptionDetails) {
      const ex = r.exceptionDetails;
      const v = ex.exception && (ex.exception.value ?? ex.exception.description);
      throw new Error(typeof v === 'string' ? v : ex.text);
    }
    return r.result.value;
  });
}
const invoke = (cmd, args) => evalJs(`window.__TAURI__.core.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args || {})})`);
async function shot(name) {
  const r = await cdp('Page.captureScreenshot', { format: 'png' });
  fs.mkdirSync(SHOTS, { recursive: true });
  fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(r.data, 'base64'));
}
function killApp() {
  if (app) {
    try {
      execSync(`taskkill /F /T /PID ${app.pid}`, { stdio: 'ignore' });
    } catch {}
  }
  if (ws) try { ws.close(); } catch {}
  ws = null;
}

// ───────────── seeder ─────────────
const seeders = [];
function startSeeder(label, content, output) {
  return new Promise((resolve, reject) => {
    const torrentOut = path.join(TOR, `${label}.torrent`);
    const env = { ...process.env, SEED_CONTENT: content, SEED_OUTPUT: output, SEED_TORRENT_OUT: torrentOut };
    const p = spawn(TEST_EXE, ['--ignored', 'dev_seeder', '--nocapture', '--test-threads=1'], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    seeders.push(p);
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`seeder ${label} did not start: ${buf.slice(-400)}`)), 60000);
    p.stdout.on('data', (d) => {
      buf += d;
      const m = /SEEDER_READY addr=(\S+) hash=(\S+) torrent=(.+)/.exec(buf);
      if (m) {
        clearTimeout(timer);
        resolve({ label, addr: m[1], hash: m[2], torrent: torrentOut });
      }
    });
    p.stderr.on('data', (d) => (buf += d));
    p.on('exit', (c) => reject(new Error(`seeder ${label} exited early (${c}): ${buf.slice(-400)}`)));
  });
}
function killSeeders() {
  for (const p of seeders) {
    try {
      execSync(`taskkill /F /T /PID ${p.pid}`, { stdio: 'ignore' });
    } catch {}
  }
}

function noise(size, seed) {
  const buf = Buffer.alloc(size);
  let x = (BigInt(seed) * 0x9e3779b97f4a7c15n) | 1n;
  const mask = (1n << 64n) - 1n;
  for (let i = 0; i < size; i++) {
    x ^= (x << 13n) & mask;
    x ^= x >> 7n;
    x ^= (x << 17n) & mask;
    buf[i] = Number((x >> 24n) & 0xffn);
  }
  return buf;
}

// DOM helpers (run inside the webview)
const dom = {
  text: (sel) => evalJs(`(document.querySelector(${JSON.stringify(sel)}) || {}).textContent || ''`),
  exists: (sel) => evalJs(`!!document.querySelector(${JSON.stringify(sel)})`),
  visible: (sel) => evalJs(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return !!e && !e.hidden && e.getClientRects().length > 0; })()`),
  click: (sel) => evalJs(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) throw new Error('no element ${sel.replace(/'/g, '')}'); e.click(); return true; })()`),
  count: (sel) => evalJs(`document.querySelectorAll(${JSON.stringify(sel)}).length`),
  rows: () => evalJs(`[...document.querySelectorAll('#download-list .row')].map((r) => ({ name: r.querySelector('.row-name')?.textContent, status: r.dataset.status, torrent: !!r.querySelector('.chip-src') && /Torrent/.test(r.querySelector('.chip-src').textContent), selected: r.classList.contains('selected') }))`),
};

(async () => {
  setTimeout(() => {
    console.error('\nWATCHDOG: run took too long, aborting');
    killApp();
    killSeeders();
    process.exit(3);
  }, 8 * 60 * 1000).unref();
  for (const d of [DATA, DL, WV2, SRC, TOR]) fs.rmSync(d, { recursive: true, force: true });
  for (const d of [DATA, DL, WV2, SRC, TOR]) fs.mkdirSync(d, { recursive: true });
  fs.rmSync(path.join(ROOT, 'app_ui.log'), { force: true });

  const pack = path.join(SRC, 'Pack');
  fs.mkdirSync(path.join(pack, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(pack, 'a.bin'), noise(600_000, 11));
  fs.writeFileSync(path.join(pack, 'sub', 'b.bin'), noise(250_000, 12));
  fs.writeFileSync(path.join(pack, 'c.txt'), 'hello from pack');
  fs.writeFileSync(path.join(pack, 'd.dat'), noise(100_000, 13));
  const fileBuf = noise(3_000_000, 99);

  const seeder = await startSeeder('pack', pack, pack);
  peerList = seeder.addr;

  fs.writeFileSync(
    path.join(DATA, 'settings.json'),
    JSON.stringify({ show_start_dialog: false, show_progress_window: false, show_complete_dialog: false, auto_categorize: false, download_dir: DL, max_connections: 8, max_concurrent_downloads: 5, speed_limit_kbps: 0, theme: 'dark', bridge_port: 17890, auto_retries: 0 }, null, 2)
  );

  const web = http.createServer((req, res) => {
    if (req.url === '/file.bin') {
      const total = fileBuf.length;
      const range = req.headers.range;
      if (range) {
        const m = /bytes=(\d+)-(\d*)/.exec(range);
        const s = Number(m[1]);
        const e = m[2] ? Number(m[2]) : total - 1;
        res.writeHead(206, { 'content-type': 'application/octet-stream', 'content-range': `bytes ${s}-${e}/${total}`, 'content-length': e - s + 1, 'accept-ranges': 'bytes' });
        return req.method === 'HEAD' ? res.end() : res.end(fileBuf.subarray(s, e + 1));
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': total, 'accept-ranges': 'bytes' });
      return req.method === 'HEAD' ? res.end() : res.end(fileBuf);
    }
    res.writeHead(404);
    res.end('nope');
  });
  await new Promise((r) => web.listen(HTTP_PORT, '127.0.0.1', r));

  try {
    launch();
    await connect();

    // ───────────── 1. boot ─────────────
    section('1. the window starts cleanly');
    // `RT.state.ready` is set at the end of boot, after the first snapshot from the backend.
    // The empty state alone is not enough: applying the saved theme draws it a moment earlier,
    // while version and bridge port are still unknown.
    await waitFor(() => evalJs('RT.state.ready === true && document.querySelectorAll("#download-list .row").length === 0 && !!document.getElementById("empty-state") && !document.getElementById("empty-state").hidden'), 15000, 200, 'empty state');
    check('runs inside Tauri with the real backend', (await evalJs('RT.isTauri === true && !!RT.state.version')) === true);
    check('no preview tag and window controls are shown in the real app', (await evalJs('(() => { const t = document.querySelector(".preview-tag"); const w = document.querySelector(".win-controls"); return (!t || t.hidden || t.getClientRects().length === 0) && !!w && !w.hidden && w.getClientRects().length > 0; })()')) === true);
    check('empty state is shown for a new profile', await dom.visible('#empty-state'));
    check('sidebar has the Torrents entry', await dom.exists('[data-view="src:torrent"]'));
    check('bridge status is filled in', /127\.0\.0\.1:\d+/.test(await dom.text('#bridge-status')), await dom.text('#bridge-status'));
    check('the status bar has no "Media engine" item', !(await dom.exists('#tools-status')) && !/media engine/i.test(await dom.text('.statusbar')), await dom.text('.statusbar'));
    await shot('01-empty-dark');

    // ───────────── 2. direct file through the Add dialog ─────────────
    section('2. direct file through the Add dialog');
    const fileUrl = `http://127.0.0.1:${HTTP_PORT}/file.bin`;
    await evalJs(`RT.openAdd({ url: ${JSON.stringify(fileUrl)} }); true`);
    check('dialog opens on the Direct tab for a plain link', (await evalJs('document.querySelector("[data-add-tab].active").dataset.addTab')) === 'direct');
    await waitFor(async () => /MB/.test(await dom.text('#probe-sub')) || /MB/.test(await dom.text('#probe-card')), 10000, 200, 'probe card size');
    const probeCard = await dom.text('#probe-card');
    check('probe card shows the file name and size', /file\.bin/.test(probeCard) && /2\.9 MB|3\.0 MB|2\.86 MB/.test(probeCard), probeCard);
    await dom.click('#add-submit-btn');
    await waitFor(async () => (await dom.rows()).some((r) => r.name === 'file.bin'), 10000, 150, 'row appears');
    await waitFor(async () => (await dom.rows()).some((r) => r.name === 'file.bin' && r.status === 'completed'), 30000, 200, 'file.bin completed');
    check('dialog closed after adding', !(await dom.visible('#modal-add')));
    const got = fs.existsSync(path.join(DL, 'file.bin')) ? sha256(fs.readFileSync(path.join(DL, 'file.bin'))) : null;
    check('downloaded file is byte-identical', got === sha256(fileBuf), got);
    check('row shows Completed and a green progress state', /Completed/.test(await evalJs('document.querySelector("#download-list .row .row-status")?.textContent || ""')));

    // ───────────── 3. torrent through the Add dialog (magnet, pick files) ─────────────
    section('3. magnet link: file list, pick files, download');
    const magnet = `magnet:?xt=urn:btih:${seeder.hash}&dn=Pack`;
    await evalJs(`RT.openAdd({ url: ${JSON.stringify(magnet)} }); true`);
    check('a magnet switches the dialog to the Torrent tab', (await evalJs('document.querySelector("[data-add-tab].active").dataset.addTab')) === 'torrent');
    await waitFor(async () => (await dom.count('#torrent-files .tf-row')) === 4, 25000, 200, 'torrent file list');
    check('file list shows 4 files and the torrent name', /Pack/.test(await dom.text('#torrent-name')) && (await dom.count('#torrent-files .tf-row')) === 4);
    check('size summary is filled in', /4 of 4 selected/.test(await dom.text('#torrent-selected')), await dom.text('#torrent-selected'));
    await shot('02-torrent-dialog');
    // untick sub/b.bin
    await evalJs(`(() => { const row = [...document.querySelectorAll('#torrent-files .tf-row')].find((r) => r.querySelector('.tf-name').title === 'sub/b.bin'); row.querySelector('input').click(); return true; })()`);
    check('unticking a file updates the summary and the button', /3 of 4 selected/.test(await dom.text('#torrent-selected')) && /Download selected/.test(await dom.text('#add-submit-btn')), [await dom.text('#torrent-selected'), await dom.text('#add-submit-btn')]);
    await dom.click('#add-submit-btn');
    await waitFor(async () => (await dom.rows()).some((r) => r.name === 'Pack'), 10000, 150, 'torrent row appears');
    check('torrent row is marked as Torrent', (await dom.rows()).some((r) => r.name === 'Pack' && r.torrent));
    await waitFor(async () => (await dom.rows()).some((r) => r.name === 'Pack' && r.status === 'completed'), 60000, 250, 'torrent completed');
    const tree = listFiles(path.join(DL, 'Pack'));
    check('only the ticked files were downloaded', JSON.stringify(tree) === JSON.stringify(['a.bin', 'c.txt', 'd.dat']), tree);
    check('a.bin is byte-identical', sha256(fs.readFileSync(path.join(DL, 'Pack', 'a.bin'))) === sha256(fs.readFileSync(path.join(pack, 'a.bin'))));

    // ───────────── 4. list, inspector, filters ─────────────
    section('4. list, inspector and filters');
    await evalJs(`[...document.querySelectorAll('#download-list .row')].find((r) => r.querySelector('.row-name').textContent === 'Pack').click(); true`);
    await waitFor(() => dom.visible('#inspector'), 5000, 100, 'inspector');
    await sleep(800);
    check('inspector shows the torrent with its hash', (await dom.text('#ins-filename')) === 'Pack' && (await dom.text('#ins-hash')).toLowerCase() === seeder.hash.toLowerCase(), [await dom.text('#ins-filename'), await dom.text('#ins-hash')]);
    await waitFor(async () => (await dom.count('#ins-files .ins-file')) >= 3, 8000, 200, 'inspector file list');
    check('inspector lists the torrent files', (await dom.count('#ins-files .ins-file')) >= 3, await dom.count('#ins-files .ins-file'));
    check('copy button says "Copy magnet link"', /magnet/i.test(await dom.text('#ins-copy-url-label')));
    await shot('03-inspector-torrent');
    await dom.click('[data-view="src:torrent"]');
    await sleep(300);
    const torrentRows = await dom.rows();
    check('Torrents filter shows only the torrent', torrentRows.length === 1 && torrentRows[0].name === 'Pack', torrentRows);
    check('sidebar counts are right (1 torrent, 2 total)', (await dom.text('#count-torrent')).trim() === '1' && (await dom.text('#count-all')).trim() === '2', [await dom.text('#count-torrent'), await dom.text('#count-all')]);
    await dom.click('[data-view="all"]');
    await sleep(300);
    check('search filters the list', await (async () => {
      await evalJs(`(() => { const i = document.getElementById('search-input'); i.value = 'file.bin'; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      await sleep(500);
      const r = await dom.rows();
      await evalJs(`(() => { const i = document.getElementById('search-input'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
      await sleep(400);
      return r.length === 1 && r[0].name === 'file.bin';
    })());
    // context menu
    await evalJs(`(() => { const row = [...document.querySelectorAll('#download-list .row')].find((r) => r.querySelector('.row-name').textContent === 'Pack'); const b = row.getBoundingClientRect(); row.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: b.left + 40, clientY: b.top + 10 })); return true; })()`);
    await sleep(300);
    const menuItems = await evalJs(`[...document.querySelectorAll('#ctx-menu .menu-item')].map((e) => e.textContent.trim().replace(/\\s+/g, ' '))`);
    check('right-click menu offers magnet copy, redownload and remove', menuItems.some((t) => /Copy magnet link/.test(t)) && menuItems.some((t) => /Download again/.test(t)) && menuItems.some((t) => /Remove from list/.test(t)), menuItems);
    await shot('04-context-menu');
    await evalJs('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); true');

    // ───────────── 5. settings dialog ─────────────
    section('5. settings');
    // The speed-limit menu opens above the status bar. It was once clipped by the bar (invisible, so the
    // limit could not be turned on): every entry must be what the pointer would really hit.
    await dom.click('#btn-limit');
    await waitFor(() => dom.visible('#limit-menu'), 3000, 100, 'speed limit menu');
    check('the speed limit menu is really visible, not clipped by the status bar', await evalJs(`(() => { const items = [...document.querySelectorAll('#limit-menu [role=menuitemradio]')]; return items.length >= 5 && items.every((it) => { const r = it.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!hit && it.contains(hit); }); })()`));
    await evalJs(`[...document.querySelectorAll('#limit-menu [role=menuitemradio]')].find((b) => b.textContent.trim() === '1 MB/s').click(); true`);
    await waitFor(async () => /1 MB\/s/.test(await dom.text('#limit-label')), 4000, 100, 'limit label from the menu');
    check('picking a limit in the menu turns it on (saved by the backend)', (await invoke('get_settings')).speed_limit_kbps === 1024, (await invoke('get_settings')).speed_limit_kbps);
    await dom.click('#btn-settings');
    await waitFor(() => dom.visible('#modal-settings'), 4000, 100, 'settings dialog');
    check('General tab shows the isolated download folder', (await evalJs('document.getElementById("set-dir").value')) === DL, await evalJs('document.getElementById("set-dir").value'));
    await evalJs(`document.querySelector('[data-stab="network"]').click(); true`);
    await evalJs(`(() => { const el = document.getElementById('set-limit'); el.value = '2048'; el.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);
    check('an unrounded limit like 2048 KB/s is accepted by the form', await evalJs('document.getElementById("form-settings").checkValidity()'));
    await dom.click('#form-settings button[type=submit]');
    await waitFor(async () => !(await dom.visible('#modal-settings')), 5000, 100, 'settings closed');
    const saved = await invoke('get_settings');
    check('speed limit was saved by the backend', saved.speed_limit_kbps === 2048, saved.speed_limit_kbps);
    await waitFor(async () => /2 MB\/s/.test(await dom.text('#limit-label')), 4000, 100, 'status bar label');
    check('status bar shows the new limit', /2 MB\/s/.test(await dom.text('#limit-label')), await dom.text('#limit-label'));

    // ───────────── 6. themes ─────────────
    section('6. themes');
    const themeNow = () => evalJs('[document.documentElement.dataset.theme, document.documentElement.dataset.base].join("/")');
    const pickFromMenu = async (id) => {
      await dom.click('#btn-theme');
      await waitFor(() => dom.visible('#theme-menu'), 3000, 100, 'theme menu');
      await dom.click(`#theme-menu .menu-item[data-id="${id}"]`);
    };
    await dom.click('#btn-theme');
    await waitFor(() => dom.visible('#theme-menu'), 3000, 100, 'theme menu');
    const menuThemes = await evalJs(`[...document.querySelectorAll('#theme-menu .menu-item[data-id]')].map((b) => b.dataset.id)`);
    check('the palette menu lists all 10 themes', menuThemes.join(',') === 'dark,light,modern,clean,classic,elegant,retro,pixel,chibi,hacker', menuThemes);
    await evalJs('RT.closeMenus(); true');
    await sleep(200);
    await pickFromMenu('light');
    // A state update that arrives before the (delayed) save carries the old settings; it must not
    // bring the old theme back into what gets saved.
    await evalJs(`(async () => { RT.applySnapshot(await window.__TAURI__.core.invoke('get_state')); return true; })()`);
    await sleep(600);
    check('theme switches to light', (await themeNow()) === 'light/light', await themeNow());
    await shot('05-light');
    await sleep(900);
    check('the choice is stored by the backend, also when a state update arrives in between', (await invoke('get_settings')).theme === 'light');
    // Pixel brings its own font inside the exe (ui/fonts): it must really load in the window.
    await pickFromMenu('pixel');
    await sleep(500);
    const pixelFont = await evalJs(`(async () => {
      const faces = await document.fonts.load('400 16px "4RT Pixel"');
      const brand = document.querySelector('.brand-name');
      const title = document.getElementById('view-title');
      return {
        loaded: faces.length > 0 && faces.every((f) => f.status === 'loaded'),
        brand: getComputedStyle(brand).fontFamily,
        pageTitle: getComputedStyle(title).fontFamily,
        theme: document.documentElement.dataset.theme,
      };
    })()`);
    // The pixel font is for the brand and fixed titles; page titles and file names stay readable.
    check('Pixel theme: its bundled font (Pixelify Sans) loads and is used for the brand, not for page titles', pixelFont.theme === 'pixel' && pixelFont.loaded && /4RT Pixel/.test(pixelFont.brand) && !/4RT Pixel/.test(pixelFont.pageTitle), pixelFont);
    await shot('06a-pixel');
    await pickFromMenu('hacker');
    await sleep(1200);
    check('Hacker theme: dark base and a monospace font', (await themeNow()) === 'hacker/dark' && /Cascadia Mono|Consolas/.test(await evalJs('getComputedStyle(document.body).fontFamily')), [await themeNow(), await evalJs('getComputedStyle(document.body).fontFamily')]);
    check('Hacker theme is saved by the backend', (await invoke('get_settings')).theme === 'hacker');
    await shot('06-hacker');
    // Settings → Appearance: a gallery with a live preview; Cancel goes back, Save keeps it.
    await dom.click('#btn-settings');
    await waitFor(() => dom.visible('#modal-settings'), 4000, 100, 'settings dialog');
    await evalJs(`document.querySelector('[data-stab="appearance"]').click(); true`);
    await sleep(300);
    check('Appearance shows a card per theme, the current one chosen', (await dom.count('#set-theme .theme-card')) === 10 && (await evalJs(`document.querySelector('#set-theme input:checked').value`)) === 'hacker', [await dom.count('#set-theme .theme-card'), await evalJs(`(document.querySelector('#set-theme input:checked') || {}).value`)]);
    await evalJs(`document.querySelector('#set-theme .theme-card[data-theme-id="classic"]').click(); true`);
    await sleep(300);
    check('choosing a card previews it at once', (await themeNow()) === 'classic/light', await themeNow());
    await shot('07-settings-appearance-classic');
    await evalJs(`document.querySelector('#modal-settings [data-close="modal-settings"].btn').click(); true`);
    await waitFor(async () => !(await dom.visible('#modal-settings')), 4000, 100, 'settings closed');
    check('Cancel brings the old theme back', (await themeNow()) === 'hacker/dark' && (await invoke('get_settings')).theme === 'hacker', [await themeNow(), (await invoke('get_settings')).theme]);
    await dom.click('#btn-settings');
    await waitFor(() => dom.visible('#modal-settings'), 4000, 100, 'settings dialog');
    await evalJs(`document.querySelector('[data-stab="appearance"]').click(); document.querySelector('#set-theme .theme-card[data-theme-id="retro"]').click(); true`);
    await dom.click('#form-settings button[type=submit]');
    await waitFor(async () => !(await dom.visible('#modal-settings')), 5000, 100, 'settings closed');
    check('Save keeps the chosen theme (Retro), on screen and in the backend', (await themeNow()) === 'retro/light' && (await invoke('get_settings')).theme === 'retro', [await themeNow(), (await invoke('get_settings')).theme]);
    const unknown = await invoke('save_settings', { settings: Object.assign({}, await invoke('get_settings'), { theme: 'no-such-theme' }) });
    check('the backend turns an unknown theme name into Dark', unknown && unknown.theme === 'dark', unknown && unknown.theme);
    await invoke('save_settings', { settings: Object.assign({}, await invoke('get_settings'), { theme: 'retro' }) });
    await shot('08-retro');

    // ───────────── 7. remove ─────────────
    section('7. removing');
    await evalJs(`[...document.querySelectorAll('#download-list .row')].find((r) => r.querySelector('.row-name').textContent === 'file.bin').click(); true`);
    // The toolbar buttons are enabled by the next render (a frame later): clicking a button that is
    // still disabled does nothing, so wait for it, and then for the row to go (not a fixed pause).
    await waitFor(() => evalJs('!document.getElementById("tb-remove").disabled'), 5000, 50, 'the Remove button to be enabled');
    await evalJs('document.getElementById("tb-remove").click(); true');
    await waitFor(async () => (await dom.rows()).every((r) => r.name !== 'file.bin'), 5000, 100, 'the row to be removed').catch(() => {});
    check('removing a completed download needs no confirmation and keeps the file', (await dom.rows()).every((r) => r.name !== 'file.bin') && fs.existsSync(path.join(DL, 'file.bin')), await dom.rows());

    check('no console errors or exceptions during the whole run', consoleProblems.length === 0, consoleProblems.slice(0, 5));
  } catch (e) {
    fail++;
    failures.push(`exception: ${e.message}`);
    console.log(`\nEXCEPTION: ${e.stack || e}`);
    try { await shot('99-failure'); } catch {}
  } finally {
    killApp();
    killSeeders();
    await new Promise((r) => web.close(r));
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  if (failures.length) console.log('failures:\n  - ' + failures.join('\n  - '));
  process.exit(fail ? 1 : 0);
})();
