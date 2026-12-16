// End-to-end run of the IDM-style features on the real 4RT executable:
// "New download" before a browser download, the progress window, "Download complete",
// the compact list, checksums, the scheduler and "When done" (sleep / quit).
// Isolated profile, loopback web server; sleep / shut down are dry runs (FOURRT_DRY_POWER=1),
// and the clipboard is not touched (it is shared with the rest of the computer).
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn } = require('child_process');
const common = require('./common');

const ROOT = common.WORK;
const EXE = common.appExe();
const DATA = path.join(ROOT, 'i_data');
const DL = path.join(ROOT, 'i_dl');
const WV2 = path.join(ROOT, 'i_wv2');
const CDP_PORT = 9336;
const HTTP_PORT = 18093;
const BRIDGE = 'http://127.0.0.1:17890';
const ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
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
    console.log(`  FAIL  ${name}${detail !== undefined ? '  -> ' + JSON.stringify(detail).slice(0, 400) : ''}`);
  }
}
const section = (t) => console.log(`\n== ${t}`);
async function waitFor(fn, timeout = 30000, every = 150, what = 'condition') {
  const t0 = Date.now();
  for (;;) {
    let v;
    try {
      v = await fn();
    } catch {
      v = null;
    }
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timeout waiting for ${what}`);
    await sleep(every);
  }
}
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const md5 = (buf) => crypto.createHash('md5').update(buf).digest('hex');

// ───────────── files served over loopback (with Range support; /slow/ is throttled) ─────────────

function makeFile(n, seed) {
  const b = Buffer.alloc(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    b[i] = x >> 16;
  }
  return b;
}
const FILES = {
  'report.pdf': makeFile(300 * 1024, 1),
  'movie.mp4': makeFile(200 * 1024, 2),
  'setup.exe': makeFile(400 * 1024, 3),
  'big.zip': makeFile(6 * 1024 * 1024, 4),
  'tiny.zip': makeFile(64 * 1024, 5),
  'night.iso': makeFile(256 * 1024, 6),
  'last.7z': makeFile(128 * 1024, 7),
};

function serve(req, res) {
  const url = new URL(req.url, 'http://x');
  const slow = url.pathname.startsWith('/slow/');
  const name = path.basename(url.pathname);
  const buf = FILES[name];
  if (!buf) {
    res.writeHead(404);
    return res.end('missing');
  }
  let start = 0;
  let end = buf.length - 1;
  const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  const headers = { 'Accept-Ranges': 'bytes', 'Content-Type': 'application/octet-stream' };
  if (m) {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), end) : end;
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${buf.length}`, 'Content-Length': end - start + 1 });
  } else {
    res.writeHead(200, { ...headers, 'Content-Length': buf.length });
  }
  if (req.method === 'HEAD') return res.end();
  if (!slow) return res.end(buf.subarray(start, end + 1));
  // ~150 KB/s per connection.
  let pos = start;
  const timer = setInterval(() => {
    if (res.destroyed) return clearInterval(timer);
    const next = Math.min(end + 1, pos + 6 * 1024);
    res.write(buf.subarray(pos, next));
    pos = next;
    if (pos > end) {
      clearInterval(timer);
      res.end();
    }
  }, 40);
  res.on('close', () => clearInterval(timer));
}

// ───────────── app process + CDP (main window and popup windows) ─────────────

let app = null;
let appExited = false;
function launch() {
  const out = fs.openSync(path.join(ROOT, 'app_idm.log'), 'a');
  appExited = false;
  app = spawn(EXE, [], {
    env: {
      ...process.env,
      FOURRT_DATA_DIR: DATA,
      FOURRT_AFTER_DELAY_SECS: '3',
      FOURRT_DRY_POWER: '1',
      WEBVIEW2_USER_DATA_FOLDER: WV2,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT}`,
    },
    stdio: ['ignore', out, out],
  });
  app.on('exit', () => (appExited = true));
}

async function targets() {
  const r = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`);
  return (await r.json()).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
}

class Page {
  constructor(target) {
    this.target = target;
    this.id = 0;
    this.pending = new Map();
    this.problems = [];
  }
  async open() {
    this.ws = new WebSocket(this.target.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('ws open timeout')), 4000);
      this.ws.onopen = () => {
        clearTimeout(t);
        res();
      };
      this.ws.onerror = () => {
        clearTimeout(t);
        rej(new Error('ws error'));
      };
    });
    this.ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        this.pending.get(m.id)(m);
        this.pending.delete(m.id);
      } else if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params.exceptionDetails;
        this.problems.push(`exception: ${d.text} ${(d.exception && d.exception.description) || ''}`.slice(0, 300));
      } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
        this.problems.push(`console.error: ${m.params.args.map((a) => a.value ?? a.description).join(' ')}`.slice(0, 300));
      } else if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
        this.problems.push(`log: ${m.params.entry.text}`.slice(0, 300));
      }
    };
    this.ws.onclose = () => {
      for (const fn of this.pending.values()) fn({ error: { message: 'closed' } });
      this.pending.clear();
    };
    await this.cdp('Runtime.enable');
    await this.cdp('Log.enable');
    return this;
  }
  cdp(method, params = {}, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: no answer`));
      }, timeoutMs);
      this.pending.set(id, (m) => {
        clearTimeout(t);
        if (m.error) reject(new Error(JSON.stringify(m.error)));
        else resolve(m.result);
      });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        this.pending.delete(id);
        reject(e);
      }
    });
  }
  async eval(expression) {
    const r = await this.cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      const ex = r.exceptionDetails;
      const v = ex.exception && (ex.exception.value ?? ex.exception.description);
      throw new Error(typeof v === 'string' ? v : ex.text);
    }
    return r.result.value;
  }
  invoke(cmd, args) {
    return this.eval(`window.__TAURI__.core.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args || {})})`);
  }
  /** Clicks like a user would: waits (up to 3 s) until the button is enabled. */
  click(sel) {
    return this.eval(`(async () => {
      const e = document.querySelector(${JSON.stringify(sel)});
      if (!e) throw new Error('no ' + ${JSON.stringify(sel)});
      for (let i = 0; i < 30 && e.disabled; i++) await new Promise((r) => setTimeout(r, 100));
      e.click();
      return true;
    })()`);
  }
  text(sel) {
    return this.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return e ? (e.value !== undefined && e.tagName !== 'BUTTON' ? e.value : e.textContent) : null; })()`);
  }
  visible(sel) {
    return this.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return !!e && !e.closest('[hidden]') && e.getClientRects().length > 0; })()`);
  }
  setValue(sel, value) {
    return this.eval(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
  }
  /** Saves a PNG of this window to `shots/` (the folder is wiped at the start of the next run). */
  async shot(name) {
    const r = await this.cdp('Page.captureScreenshot', { format: 'png' });
    fs.mkdirSync(path.join(ROOT, 'shots'), { recursive: true });
    fs.writeFileSync(path.join(ROOT, 'shots', `${name}.png`), Buffer.from(r.data, 'base64'));
  }
  close() {
    try {
      this.ws.close();
    } catch {
      /* already gone */
    }
  }
}

/** Waits for a popup window whose `__4RT_POPUP` matches; returns a connected Page. */
async function popup(kind, id, timeout = 15000) {
  const seen = new Set();
  const notes = new Map();
  return waitFor(
    async () => {
      for (const t of await targets()) {
        if (!/popup\.html/.test(t.url) || seen.has(t.id)) continue;
        // A window that just closed can still be listed for a moment: skip it, look at the others.
        let p;
        try {
          p = await new Page(t).open();
        } catch {
          continue;
        }
        const conf = await p.eval('document.readyState === "complete" ? JSON.stringify(window.__4RT_POPUP || null) : "loading"').catch(() => '"loading"');
        const c = JSON.parse(conf);
        notes.set(t.id, `${t.title} ${conf}`);
        if (c && c.kind === kind && (!id || c.id === id)) return p;
        p.close();
        // Not loaded yet (still about:blank, or still loading): look again on the next round.
        if (c && c !== 'loading') seen.add(t.id);
      }
      return null;
    },
    timeout, 300, `${kind} window`
  ).catch(async (e) => {
    const list = (await targets().catch(() => [])).map((t) => `${t.id.slice(0, 6)} ${t.url} "${t.title}"`);
    throw new Error(`${e.message}; wanted ${kind}/${id}; targets: ${JSON.stringify(list)}; looked at: ${JSON.stringify([...notes.values()])}`);
  });
}
async function popupCount() {
  return (await targets()).filter((t) => /popup\.html/.test(t.url)).length;
}
/** True once no download window is left: a window that was just closed can take a moment to leave the list. */
function noPopupsSoon(ms = 4000) {
  return waitFor(async () => (await popupCount()) === 0, ms, 200, 'no download window').then(() => true, () => false);
}
/** What is open, for the failure message of a "no window" check. */
async function popupList() {
  return (await targets()).filter((t) => /popup\.html/.test(t.url)).map((t) => `${t.id.slice(0, 6)} "${t.title}"`);
}

async function bridgeAdd(body) {
  const r = await fetch(`${BRIDGE}/add`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: ORIGIN }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
}

function hhmm(d) {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

(async () => {
  const watchdog = setTimeout(() => {
    console.error('\nWATCHDOG: run took too long, aborting');
    try {
      app.kill();
    } catch {
      /* gone */
    }
    process.exit(3);
  }, 8 * 60 * 1000);
  watchdog.unref();

  for (const d of [DATA, DL, WV2]) fs.rmSync(d, { recursive: true, force: true });
  for (const d of [DATA, DL, WV2]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(
    path.join(DATA, 'settings.json'),
    JSON.stringify({ download_dir: DL, max_connections: 8, max_concurrent_downloads: 3, theme: 'dark', bridge_port: 17890, auto_retries: 0, layout: 1 }, null, 2)
  );
  const server = http.createServer(serve).listen(HTTP_PORT, '127.0.0.1');
  const base = `http://127.0.0.1:${HTTP_PORT}`;

  launch();
  const mainTarget = await waitFor(async () => (await targets()).find((t) => !/popup\.html/.test(t.url)), 40000, 300, 'main window');
  const main = await new Page(mainTarget).open();
  await waitFor(async () => (await main.eval('typeof window.RT !== "undefined" && !!window.__TAURI__')) === true, 30000, 200, 'main UI');
  await waitFor(async () => (await fetch(`${BRIDGE}/ping`, { headers: { Origin: ORIGIN } })).ok, 20000, 300, 'bridge');
  const state = () => main.invoke('get_state');
  const itemBy = async (fn) => (await state()).downloads.find(fn);

  try {
    // ═════════════ 1. defaults ═════════════
    section('1. defaults of a new profile');
    const s0 = await main.invoke('get_settings');
    check('IDM-style windows are on by default', s0.show_start_dialog && s0.show_progress_window && s0.show_complete_dialog, s0);
    check('category folders are on by default', s0.auto_categorize === true);
    check('the schedule is off, every day selected', s0.schedule_enabled === false && s0.schedule_days === 127, s0);
    check('nothing is planned for "when done"', (await state()).after_action === 'none');

    // ═════════════ 2. New download → Start download ═════════════
    section('2. a browser download first shows "New download"');
    const r1 = await bridgeAdd({ url: `${base}/files/report.pdf`, headers: { referer: 'https://example.test/' } });
    check('the bridge answers "waiting for the user"', r1.status === 200 && r1.json.ok && r1.json.pending === true && !!r1.json.token, r1);
    check('nothing is in the list yet', (await state()).downloads.length === 0);
    const r1b = await bridgeAdd({ url: `${base}/files/report.pdf` });
    check('the same link twice reuses the open dialog', r1b.json.token === r1.json.token, r1b);
    const start = await popup('start', r1.json.token);
    // Judged inside the page: only while it is still in its first moment (performance.now() counts from its load).
    const held = await start.eval('performance.now() < 550 ? document.getElementById("st-start").disabled : "late"');
    if (held !== 'late') check('"Start download" waits a moment, so a stray Enter cannot start the download', held === true, held);
    else console.log('  (skipped the "buttons wait a moment" check: the test reached the window late)');
    await waitFor(async () => (await start.text('#st-url')) !== '', 8000, 100, 'dialog filled in');
    check('the window shows the link', (await start.text('#st-url')) === `${base}/files/report.pdf`, await start.text('#st-url'));
    await waitFor(async () => !/Checking/.test(await start.text('#st-size')), 10000, 200, 'size');
    check('the size comes from the server', (await start.text('#st-size')) === '300 KB', await start.text('#st-size'));
    check('resume support is shown', (await start.text('#st-resume')) === 'Resumable');
    // The windows have no Windows frame: 4RT's own title bar sits on top and the window is exactly as tall
    // as that bar plus the card (popup.js asks the real window for that size).
    const frame = await waitFor(async () => {
      const f = await start.eval(`(() => { const h = document.querySelector('.pop-head'), v = document.querySelector('.view:not([hidden])');
        return { title: document.getElementById('pop-title').textContent, drag: h.hasAttribute('data-tauri-drag-region'), inner: window.innerHeight, wanted: h.offsetHeight + v.offsetHeight + 2 }; })()`);
      return Math.abs(f.inner - f.wanted) <= 2 ? f : null;
    }, 8000, 200, 'window as tall as its card').catch(() => start.eval(`({ inner: window.innerHeight, wanted: document.querySelector('.pop-head').offsetHeight + document.querySelector('.view:not([hidden])').offsetHeight + 2 })`));
    check('the window shows 4RT\'s own title bar, draggable', frame.title === 'New download' && frame.drag === true, frame);
    check('…and is as tall as its card', Math.abs(frame.inner - frame.wanted) <= 2, frame);
    check('the category is Documents', (await start.text('#st-cat')) === 'documents');
    check('the folder is the Documents sub-folder', (await start.text('#st-dir')) === path.join(DL, 'Documents'), await start.text('#st-dir'));
    check('the file name is filled in', (await start.text('#st-name')) === 'report.pdf');
    await start.setValue('#st-desc', 'quarterly report');
    await start.shot('popup-1-new-download');
    await start.click('#st-start');
    const rep = await waitFor(() => itemBy((d) => d.filename === 'report.pdf'), 10000, 200, 'report in the list');
    check('"Start download" adds it with the description', rep.description === 'quarterly report', rep.description);
    check('…into the Documents folder', rep.save_path === path.join(DL, 'Documents', 'report.pdf'), rep.save_path);
    check('…and the cookie-free referer header was kept', rep.headers && rep.headers.referer === 'https://example.test/', rep.headers);
    await waitFor(async () => (await popupCount()) === 0 || !(await targets()).some((t) => t.id === start.target.id), 8000, 200, 'start window closed');
    check('the dialog closed itself', !(await targets()).some((t) => t.id === start.target.id));
    start.close();

    section('3. "Download complete"');
    const done1 = await popup('progress', rep.id);
    await waitFor(async () => (await done1.visible('#view-complete')) === true, 20000, 200, 'complete view');
    const repDone = await itemBy((d) => d.id === rep.id);
    check('the download finished', repDone.status === 'completed');
    check('the file is intact', sha256(fs.readFileSync(repDone.save_path)) === sha256(FILES['report.pdf']));
    check('the window shows where the file is', (await done1.text('#dc-path')) === repDone.save_path);
    check('…its name', (await done1.text('#dc-name')) === 'report.pdf', await done1.text('#dc-name'));
    check('…and its exact size', /307[.,\s\u00a0\u202f]?200 bytes/.test(await done1.text('#dc-size')), await done1.text('#dc-size'));
    const focused = await waitFor(async () => (await done1.eval('document.activeElement && document.activeElement.id')) === 'dc-open', 3000, 100, 'Open focused').catch(() => false);
    check('"Open" has the focus once it is enabled', focused === true);
    const t1 = done1.target.id;
    await sleep(900);
    await done1.shot('popup-3-complete');
    await done1.click('#dc-close');
    await waitFor(async () => !(await targets()).some((t) => t.id === t1), 8000, 200, 'complete window closed');
    check('"Close" closes it', true);
    done1.close();
    check('the setting is still on (the box was not ticked)', (await main.invoke('get_settings')).show_complete_dialog === true);

    section('4. Cancel and Download later');
    // The windows take the chosen theme (here Pixel), the window frame as well as the page.
    await main.invoke('save_settings', { settings: Object.assign({}, await main.invoke('get_settings'), { theme: 'pixel' }) });
    const r2 = await bridgeAdd({ url: `${base}/files/movie.mp4` });
    const st2 = await popup('start', r2.json.token);
    const look = await waitFor(async () => {
      const l = await st2.eval('[document.documentElement.dataset.theme, getComputedStyle(document.body).backgroundColor].join(" ")');
      return l === 'pixel rgb(27, 29, 51)' ? l : null;
    }, 5000, 100, 'pixel theme in the window').catch(() => st2.eval('[document.documentElement.dataset.theme, getComputedStyle(document.body).backgroundColor].join(" ")'));
    check('the window uses the chosen theme (Pixel)', look === 'pixel rgb(27, 29, 51)', look);
    await sleep(400);
    await st2.shot('popup-4-pixel');
    await main.invoke('save_settings', { settings: Object.assign({}, await main.invoke('get_settings'), { theme: 'dark' }) });
    await st2.click('#pop-close'); // the title bar's × means "Cancel" on this window
    await waitFor(async () => !(await targets()).some((t) => t.id === st2.target.id), 8000, 200, 'cancelled window closed');
    st2.close();
    check('Cancel (here from the title bar) adds nothing', !(await itemBy((d) => d.filename === 'movie.mp4')));
    const gone = await main.invoke('pending_info', { token: r2.json.token }).then(() => 'still there', (e) => String(e.message || e));
    check('…and forgets the request', /already answered/.test(gone), gone);

    const r3 = await bridgeAdd({ url: `${base}/files/setup.exe` });
    const st3 = await popup('start', r3.json.token);
    await waitFor(async () => (await st3.text('#st-cat')) === 'programs', 8000, 200, 'programs category');
    await st3.setValue('#st-cat', 'compressed');
    check('changing the category changes the folder', (await st3.text('#st-dir')) === path.join(DL, 'Compressed'), await st3.text('#st-dir'));
    await st3.setValue('#st-name', 'setup-1.0.exe');
    await st3.click('#st-later');
    const later = await waitFor(() => itemBy((d) => d.url.endsWith('/setup.exe')), 10000, 200, 'later item');
    st3.close();
    check('"Download later" adds it paused', later.status === 'paused', later.status);
    check('…with the chosen name and folder', later.save_path === path.join(DL, 'Compressed', 'setup-1.0.exe'), later.save_path);
    await sleep(700);
    check('…and opens no progress window', await noPopupsSoon(), await popupList());

    const dup = await bridgeAdd({ url: `${base}/files/setup.exe` });
    check('a link already in the list is refused before any dialog', dup.status === 409 && dup.json.duplicate === true, dup);

    // A window whose request is gone (answered elsewhere): it says so and keeps Start off, and the
    // title bar's × still closes it. The native frame is gone, so there is no other way out.
    const r4 = await bridgeAdd({ url: `${base}/files/night.iso?gone=1` });
    const st4 = await popup('start', r4.json.token);
    await main.invoke('discard_pending', { token: r4.json.token });
    await st4.eval('location.reload()').catch(() => {});
    await waitFor(async () => /already answered/.test(await st4.text('#st-error')), 8000, 200, 'message for a gone request');
    await sleep(1000); // longer than the 0.7 s guard: the buttons must not come back by themselves
    check('a window whose request is gone says so and keeps Start off', (await st4.eval('document.getElementById("st-start").disabled && document.getElementById("st-later").disabled')) === true);
    await st4.click('#pop-close');
    await waitFor(async () => !(await targets()).some((t) => t.id === st4.target.id), 8000, 200, 'window of a gone request closed');
    st4.close();
    check('…and the title bar\'s × still closes it', true);

    // The window in every theme: it takes the theme, fits its card and throws no errors (a PNG of each is kept).
    const themeIds = await main.eval('RT.util.THEMES.map((t) => t.id)');
    check('there are (at least) ten themes to try', themeIds.length >= 10, themeIds);
    const themeBad = [];
    for (const id of themeIds) {
      await main.invoke('save_settings', { settings: Object.assign({}, await main.invoke('get_settings'), { theme: id }) });
      const rt = await bridgeAdd({ url: `${base}/files/report.pdf?theme=${id}` });
      const pt = await popup('start', rt.json.token);
      const fitted = await waitFor(async () => {
        const f = await pt.eval(`(() => { const h = document.querySelector('.pop-head'), v = document.querySelector('.view:not([hidden])');
          return { theme: document.documentElement.dataset.theme, inner: window.innerHeight, wanted: h.offsetHeight + v.offsetHeight + 2, name: document.getElementById('st-name').value }; })()`);
        return f.theme === id && f.name && Math.abs(f.inner - f.wanted) <= 2 ? f : null;
      }, 8000, 200, `${id} window fitted`).catch(() => null);
      await sleep(500);
      await pt.shot(`popup-theme-${id}`);
      const noise = pt.problems.filter((x) => !/favicon/i.test(x));
      if (!fitted || noise.length) themeBad.push({ id, fitted, problems: noise.slice(0, 2) });
      await pt.click('#pop-close');
      await waitFor(async () => !(await targets()).some((t) => t.id === pt.target.id), 8000, 200, `${id} window closed`).catch(() => {});
      pt.close();
    }
    check('"New download" takes each theme, is as tall as its card, and has no script errors', themeBad.length === 0, themeBad);
    await main.invoke('save_settings', { settings: Object.assign({}, await main.invoke('get_settings'), { theme: 'dark' }) });
    check('…and none of that added a download', !(await itemBy((d) => /report\.pdf\?theme=/.test(d.url))));

    // ═════════════ 5. progress window ═════════════
    section('5. the progress window');
    const big = await main.invoke('add_download', { request: { url: `${base}/slow/big.zip`, interactive: true } });
    const pg = await popup('progress', big.id);
    await waitFor(async () => (await itemBy((d) => d.id === big.id)).status === 'downloading', 15000, 200, 'big downloading');
    await waitFor(async () => (await pg.eval('document.querySelectorAll("#pg-conns tr").length')) > 1, 10000, 200, 'connections');
    const rows = await pg.eval('document.querySelectorAll("#pg-conns tr").length');
    const segs = await pg.eval('document.querySelectorAll("#pg-segments .seg").length');
    check(`each connection has a row and a segment (${rows})`, rows > 1 && rows === segs, { rows, segs });
    check('the status says "Receiving data…"', (await pg.text('#pg-status')) === 'Receiving data…');
    check('size and rate are shown', (await pg.text('#pg-size')) === '6.0 MB' && /\/s$/.test(await pg.text('#pg-rate')), [await pg.text('#pg-size'), await pg.text('#pg-rate')]);
    check('resume capability: Yes', (await pg.text('#pg-resume')) === 'Yes');
    await waitFor(async () => /^\d+% big\.zip$/.test(await pg.eval('document.title')), 8000, 200, 'title with percent');
    check('the window title shows the percentage', true);
    check('the connections start folded away, so the window stays small', (await pg.visible('#pg-conns')) === false && (await pg.eval('document.getElementById("pg-details").getAttribute("aria-expanded")')) === 'false');
    const smallH = await pg.eval('window.innerHeight');
    await pg.click('#pg-details');
    await sleep(900);
    await pg.shot('popup-2-progress-details');
    check('"Details" shows the connections', (await pg.visible('#pg-conns')) === true && (await pg.eval('document.getElementById("pg-details").getAttribute("aria-expanded")')) === 'true');
    await waitFor(async () => (await pg.eval('window.innerHeight')) > smallH + 60, 8000, 200, 'window grows with the details');
    check('…and the window grows to fit them', true);
    check('the big percentage and the file name are shown', /^\d+%$/.test(await pg.text('#pg-pct')) && (await pg.text('#pg-name')) === 'big.zip', [await pg.text('#pg-pct'), await pg.text('#pg-name')]);
    await waitFor(async () => (await pg.eval('document.querySelector("#pg-spark .line").getAttribute("d")')).length > 5, 8000, 300, 'speed graph');
    check('the speed graph draws the recent speed', true);
    await pg.click('#pg-details');
    check('"Details" again folds them away', (await pg.visible('#pg-conns')) === false);
    await sleep(500);
    await pg.shot('popup-2-progress');
    await pg.click('#pg-pause');
    await waitFor(async () => (await itemBy((d) => d.id === big.id)).status === 'paused', 10000, 200, 'paused');
    await waitFor(async () => (await pg.text('#pg-pause')) === 'Resume', 5000, 200, 'resume label');
    check('Pause pauses, and the button becomes Resume', true);
    await pg.click('#pg-pause');
    await waitFor(async () => ['queued', 'probing', 'downloading'].includes((await itemBy((d) => d.id === big.id)).status), 8000, 200, 'resumed');
    check('Resume continues', true);
    await waitFor(async () => (await pg.visible('#view-complete')) === true, 90000, 300, 'big complete');
    const bigDone = await itemBy((d) => d.id === big.id);
    check('it ends in "Download complete"', bigDone.status === 'completed' && (await pg.eval('document.title')) === 'Download complete');
    check('the resumed file is intact', sha256(fs.readFileSync(bigDone.save_path)) === sha256(FILES['big.zip']));
    await pg.eval('document.getElementById("dc-never").checked = true');
    await pg.click('#dc-close');
    await waitFor(async () => !(await targets()).some((t) => t.id === pg.target.id), 8000, 200, 'closed');
    pg.close();
    check('"Don\'t show this dialog again" turns the setting off', (await main.invoke('get_settings')).show_complete_dialog === false);

    const tiny = await main.invoke('add_download', { request: { url: `${base}/files/tiny.zip`, interactive: true } });
    await waitFor(async () => (await itemBy((d) => d.id === tiny.id)).status === 'completed', 15000, 200, 'tiny done');
    await sleep(1200);
    check('with it off, the window closes by itself at the end', await noPopupsSoon(), await popupList());
    const batch = await main.invoke('add_download', { request: { url: `${base}/files/movie.mp4` } });
    await sleep(800);
    check('downloads added without "interactive" (batch, queue) get no window', await noPopupsSoon(3000), await popupList());
    await waitFor(async () => (await itemBy((d) => d.id === batch.id)).status === 'completed', 15000, 200, 'batch done');

    // The title bar's own minimize button (the native frame is gone, so this one has to work).
    const mini = await main.invoke('add_download', { request: { url: `${base}/slow/big.zip?minimize`, interactive: true } });
    const pm = await popup('progress', mini.id);
    check('the progress window has a minimize button', (await pm.visible('#pop-min')) === true);
    await pm.click('#pop-min');
    const isMin = await waitFor(() => pm.eval('window.__TAURI__.window.getCurrentWindow().isMinimized()'), 6000, 200, 'window minimized').catch(() => false);
    check('…and it minimizes the window', isMin === true, isMin);
    await pm.click('#pg-cancel'); // pauses the download and closes the window, also while it is minimized
    await waitFor(async () => !(await targets()).some((t) => t.id === pm.target.id), 8000, 200, 'minimized window closed');
    pm.close();
    const miniPaused = await waitFor(async () => (await itemBy((d) => d.id === mini.id)).status === 'paused', 8000, 200, 'paused after Cancel').catch(() => false);
    check('Cancel closes the window and leaves the download paused', miniPaused === true, miniPaused);
    await main.invoke('remove_download', { id: mini.id, deleteFile: true });

    // ═════════════ 6. compact list ═════════════
    section('6. the compact list');
    check('the list is the compact table', (await main.eval('document.getElementById("download-list").classList.contains("compact")')) === true);
    check('the column header is visible', (await main.visible('#list-head')) === true);
    const descCell = await main.eval(`(() => { const r = document.querySelector('.row[data-id="${rep.id}"] .c-desc'); return r && r.textContent; })()`);
    check('the Description column shows the description', descCell === 'quarterly report', descCell);
    const rowH = await main.eval('document.querySelector("#download-list .row").getBoundingClientRect().height');
    check(`rows are one line high (${Math.round(rowH)} px)`, rowH <= 30, rowH);
    await main.click('#btn-density');
    check('"Detailed" switches back to the two-line rows', (await main.eval('document.getElementById("download-list").classList.contains("compact")')) === false);
    await main.click('#btn-density');

    // ═════════════ 7. checksum ═════════════
    section('7. checksum');
    const want = sha256(FILES['report.pdf']);
    let ck = await main.invoke('verify_checksum', { id: rep.id, expected: `SHA256: ${want.toUpperCase()}`, algo: null });
    check('a pasted SHA-256 (any case, with a prefix) matches', ck.algo === 'sha256' && ck.matches === true && ck.actual === want, ck);
    ck = await main.invoke('verify_checksum', { id: rep.id, expected: md5(FILES['report.pdf']), algo: null });
    check('an MD5 is recognised by its length and matches', ck.algo === 'md5' && ck.matches === true, ck);
    ck = await main.invoke('verify_checksum', { id: rep.id, expected: 'f'.repeat(64), algo: null });
    check('a wrong hash does not match', ck.matches === false);
    const bad = await main.invoke('verify_checksum', { id: rep.id, expected: 'hello', algo: null }).then(() => 'accepted', (e) => String(e.message || e));
    check('text that is not a hash is refused', /not an MD5/.test(bad), bad);
    const unfinished = await main.invoke('verify_checksum', { id: later.id, expected: null, algo: null }).then(() => 'accepted', (e) => String(e.message || e));
    check('an unfinished download cannot be checked', /not finished/.test(unfinished), unfinished);
    await main.eval(`RT.emit("verify-checksum", ${JSON.stringify(rep.id)})`);
    await waitFor(() => main.visible('#modal-checksum'), 4000, 100, 'checksum dialog');
    await main.setValue('#ck-expected', want);
    await main.eval('document.getElementById("ck-form").requestSubmit()');
    await waitFor(async () => /matches/.test(await main.text('#ck-verdict')), 8000, 200, 'verdict');
    check('the dialog says the file is intact', /intact/.test(await main.text('#ck-verdict')), await main.text('#ck-verdict'));
    check('…and the result is kept with the download', (await itemBy((d) => d.id === rep.id)).checksum_ok === true);
    await main.eval('RT.closeModal("modal-checksum")');

    // ═════════════ 8. scheduler ═════════════
    section('8. scheduler');
    let cur = await main.invoke('get_settings');
    const badTime = await main.invoke('save_settings', { settings: { ...cur, schedule_enabled: true, schedule_start: '25:00' } }).then(() => 'saved', (e) => String(e.message || e));
    check('an impossible time is refused', /not a time/.test(badTime), badTime);
    const noDays = await main.invoke('save_settings', { settings: { ...cur, schedule_enabled: true, schedule_days: 0 } }).then(() => 'saved', (e) => String(e.message || e));
    check('a schedule without days is refused', /at least one day/.test(noDays), noDays);
    // Start time = this minute: the paused "setup" download starts.
    let now = new Date();
    if (now.getSeconds() > 55) {
      await sleep((61 - now.getSeconds()) * 1000);
      now = new Date();
    }
    cur = await main.invoke('get_settings');
    await main.invoke('save_settings', { settings: { ...cur, schedule_enabled: true, schedule_start: hhmm(now), schedule_stop: hhmm(new Date(now.getTime() + 3 * 3600e3)) } });
    await waitFor(async () => (await itemBy((d) => d.id === later.id)).status !== 'paused', 6000, 200, 'scheduled start');
    check('at the start time the paused download resumes', true);
    await waitFor(async () => (await itemBy((d) => d.id === later.id)).status === 'completed', 20000, 200, 'scheduled done');
    check('…and finishes', sha256(fs.readFileSync(later.save_path)) === sha256(FILES['setup.exe']));
    // Stop time = this minute: a running download pauses.
    const nightly = await main.invoke('add_download', { request: { url: `${base}/slow/big.zip`, filename: 'night.zip' } });
    await waitFor(async () => (await itemBy((d) => d.id === nightly.id)).status === 'downloading', 15000, 200, 'night downloading');
    now = new Date();
    cur = await main.invoke('get_settings');
    await main.invoke('save_settings', { settings: { ...cur, schedule_enabled: true, schedule_start: hhmm(new Date(now.getTime() + 3 * 3600e3)), schedule_stop: hhmm(now) } });
    await waitFor(async () => (await itemBy((d) => d.id === nightly.id)).status === 'paused', 8000, 200, 'scheduled stop');
    check('at the stop time running downloads pause', true);
    cur = await main.invoke('get_settings');
    await main.invoke('save_settings', { settings: { ...cur, schedule_enabled: false } });
    await main.invoke('remove_download', { id: nightly.id, deleteFile: true });

    // ═════════════ 9. when done ═════════════
    section('9. "When done"');
    const dry = path.join(DATA, 'power-dry-run.txt');
    let snap = await main.invoke('set_after_action', { action: 'sleep' });
    check('"Sleep" is chosen', snap.after_action === 'sleep');
    await sleep(1500);
    check('with nothing downloading, nothing happens yet', (await state()).after_countdown === 0 && !fs.existsSync(dry));
    check('the toolbar shows the plan', (await main.text('#after-label')) === 'Then: sleep');
    const s1 = await main.invoke('add_download', { request: { url: `${base}/files/night.iso` } });
    await waitFor(async () => (await state()).after_countdown > 0, 15000, 100, 'countdown');
    check('when the last download finishes a countdown starts', (await itemBy((d) => d.id === s1.id)).status === 'completed');
    await waitFor(() => main.visible('#after-banner'), 3000, 100, 'banner');
    check('…with a banner and a Cancel button', /sleep/.test(await main.text('#after-text')), await main.text('#after-text'));
    await waitFor(() => fs.existsSync(dry), 10000, 200, 'dry run');
    check('then the computer would sleep (dry run)', fs.readFileSync(dry, 'utf8') === 'sleep');
    await waitFor(async () => (await state()).after_action === 'none', 5000, 200, 'reset');
    check('…and the choice is used once', true);
    fs.rmSync(dry);

    await main.invoke('set_after_action', { action: 'shutdown' });
    await main.invoke('add_download', { request: { url: `${base}/files/last.7z` } });
    await waitFor(() => main.visible('#after-banner'), 15000, 100, 'shutdown banner');
    await main.click('#after-cancel');
    await waitFor(async () => (await state()).after_action === 'none', 4000, 100, 'cancelled');
    await sleep(4000);
    check('Cancel in the banner stops the shut down', !fs.existsSync(dry) && (await main.visible('#after-banner')) === false);

    const problems = main.problems.slice();
    check('no errors in the main window console', problems.length === 0, problems);

    await main.invoke('set_after_action', { action: 'quit' });
    const q = await main.invoke('add_download', { request: { url: `${base}/files/movie.mp4`, filename: 'movie-again.mp4' } });
    await waitFor(() => appExited, 25000, 200, 'app exit');
    check('"Close 4RT" quits the app after the last download', true);
    const saved = JSON.parse(fs.readFileSync(path.join(DATA, 'downloads.json'), 'utf8'));
    check('…after saving the list', saved.some((d) => d.id === q.id && d.status === 'completed'));
  } catch (e) {
    check(`run aborted: ${e.message}`, false);
  } finally {
    server.close();
    if (!appExited) {
      try {
        app.kill();
      } catch {
        /* gone */
      }
      await sleep(800);
    }
    // WebView2 lets go of its profile a moment after the app exits.
    for (const d of [DATA, DL, WV2]) {
      try {
        fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 });
      } catch (e) {
        console.log(`  (could not delete ${d}: ${e.code})`);
      }
    }
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) console.log('Failures:\n - ' + failures.join('\n - '));
  process.exit(fail ? 1 : 0);
})();
