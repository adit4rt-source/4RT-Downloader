// End-to-end run of the real 4RT executable against a local test server.
// The app runs with an isolated profile (FOURRT_DATA_DIR + WebView2 folder), hidden
// (--minimized) and is driven through the WebView2 DevTools protocol, i.e. through
// the very same `invoke` calls the UI uses. Nothing touches the real user profile.
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, execSync } = require('child_process');
const { start: startServer, expectedHash, slice } = require('./server');

const common = require('./common');
const ROOT = common.WORK;
const EXE = common.appExe();
const REAL_DL_JSON = process.env.REAL_DOWNLOADS_JSON || '';
const DATA = path.join(ROOT, 'data');
const DL = path.join(ROOT, 'dl');
const WV2 = path.join(ROOT, 'wv2');
const CDP_PORT = 9333;
const SRV_PORT = 18080;
const MIB = 1024 * 1024;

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
function section(t) {
  console.log(`\n== ${t}`);
}
async function waitFor(fn, timeout = 30000, every = 150, what = 'condition') {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timeout waiting for ${what}`);
    await sleep(every);
  }
}
function sha256File(p) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(p).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

// ───────────── app process + CDP ─────────────
let app = null;
let ws = null;
let msgId = 0;
const pending = new Map();
let exited = false;

function launch() {
  const out = fs.openSync(path.join(ROOT, 'app.log'), 'a');
  exited = false;
  app = spawn(EXE, ['--minimized'], {
    env: {
      ...process.env,
      FOURRT_DATA_DIR: DATA,
      WEBVIEW2_USER_DATA_FOLDER: WV2,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT}`,
    },
    stdio: ['ignore', out, out],
    windowsHide: true,
  });
  app.on('exit', () => (exited = true));
}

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
    40000,
    300,
    'webview debug target'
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
    }
  };
  await waitFor(async () => (await evalJs('typeof window.__TAURI__ !== "undefined"')) === true, 30000, 200, '__TAURI__');
}

function evalJs(expression) {
  return new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, (m) => {
      if (m.error) return reject(new Error(JSON.stringify(m.error)));
      const ex = m.result.exceptionDetails;
      if (ex) {
        const v = ex.exception && (ex.exception.value ?? ex.exception.description);
        return reject(new Error(typeof v === 'string' ? v : ex.text));
      }
      resolve(m.result.result.value);
    });
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
  });
}
const invoke = (cmd, args) => evalJs(`window.__TAURI__.core.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args || {})})`);
const state = () => invoke('get_state');
const getItem = async (id) => (await state()).downloads.find((d) => d.id === id);

async function waitStatus(id, statuses, timeout = 60000) {
  return waitFor(
    async () => {
      const d = await getItem(id);
      return d && statuses.includes(d.status) ? d : false;
    },
    timeout,
    150,
    `${id} -> ${statuses}`
  );
}
async function addDl(url, extra = {}) {
  return invoke('add_download', { request: { url, ...extra } });
}
function killApp() {
  if (app && !exited) {
    try {
      execSync(`taskkill /F /T /PID ${app.pid}`, { stdio: 'ignore' });
    } catch {}
  }
  if (ws) try { ws.close(); } catch {}
  ws = null;
}
async function stopGracefully() {
  // quit_app never answers: the process ends while the call is in flight.
  invoke('quit_app').catch(() => {});
  await waitFor(() => exited, 12000, 100, 'app exit').catch(() => {});
  return exited;
}

// Every byte a state file *claims* to have downloaded must really be in the part file.
function verifyPersisted(rec) {
  const fd = fs.openSync(partOf(rec.save_path), 'r');
  let bad = 0;
  let checked = 0;
  try {
    for (const b of rec.blocks) {
      const to = b.done ? b.end + 1 : Math.min(b.end + 1, b.cursor);
      for (let p = b.start; p < to; p += MIB) {
        const n = Math.min(MIB, to - p);
        const buf = Buffer.allocUnsafe(n);
        fs.readSync(fd, buf, 0, n, p);
        if (!buf.equals(slice(p, p + n))) bad++;
        checked += n;
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  return { bad, checked };
}

function rawHttp({ method = 'GET', pathName = '/ping', headers = {}, body = null, port }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathName, headers, setHost: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function partOf(p) {
  return p + '.4rt';
}

// ───────────── the run ─────────────
(async () => {
  setTimeout(() => {
    console.error('\nWATCHDOG: run took too long, aborting');
    killApp();
    process.exit(3);
  }, 14 * 60 * 1000).unref();
  for (const d of [DATA, DL, WV2]) fs.rmSync(d, { recursive: true, force: true });
  for (const d of [DATA, DL, WV2, path.join(DL, 'legacy')]) fs.mkdirSync(d, { recursive: true });
  fs.rmSync(path.join(ROOT, 'app.log'), { force: true });

  // Legacy profile: old settings file (missing every new field) + a sanitized copy of
  // a real downloads.json whose paths are redirected into the sandbox.
  fs.writeFileSync(
    path.join(DATA, 'settings.json'),
    JSON.stringify({ download_dir: DL, max_connections: 8, max_concurrent_downloads: 3, speed_limit_kbps: 0, theme: 'dark', clipboard_watch: false, bridge_port: 17890, ytdlp_quality: 'best' }, null, 2)
  );
  let legacyCount = 0;
  if (REAL_DL_JSON && fs.existsSync(REAL_DL_JSON)) {
    const list = JSON.parse(fs.readFileSync(REAL_DL_JSON, 'utf8').replace(/^﻿/, ''));
    for (const it of list) {
      const base = path.basename(it.save_path || it.filename || 'x');
      it.save_dir = path.join(DL, 'legacy');
      it.save_path = path.join(DL, 'legacy', base);
      it.headers = {};
    }
    legacyCount = list.length;
    fs.writeFileSync(path.join(DATA, 'downloads.json'), JSON.stringify(list));
  }

  const srv = await startServer(SRV_PORT);
  const base = `http://127.0.0.1:${SRV_PORT}`;
  const expected = {}; // size -> hash
  const hashFor = (n) => (expected[n] ??= expectedHash(n));

  launch();
  await connect();

  // ═════════════ 1. startup / migration ═════════════
  section('1. startup & migration of an old profile');
  let st = await state();
  check('app reports version 0.3.0', st.version === '0.3.0', st.version);
  check(`legacy downloads.json loaded (${legacyCount} items)`, st.downloads.length === legacyCount, st.downloads.length);
  check('old settings kept (ytdlp_quality=best)', st.settings.ytdlp_quality === 'best');
  check('new settings got defaults', st.settings.close_to_tray === true && st.settings.auto_categorize === true && st.settings.auto_retries === 3 && st.settings.notify_on_complete === true && st.settings.show_start_dialog === true, st.settings);
  check('a folder the user chose is kept by the folder-layout migration', st.settings.download_dir === DL && st.settings.layout === 1, st.settings.download_dir);
  // The rest of this suite tests the engine itself: no category folders, no IDM-style windows.
  await invoke('save_settings', { settings: { ...st.settings, auto_categorize: false, show_start_dialog: false, show_progress_window: false, show_complete_dialog: false } });
  check('bridge bound on 17890..17899', st.bridge_port >= 17890 && st.bridge_port <= 17899, st.bridge_port);
  const bridge = st.bridge_port;
  if (legacyCount) {
    const orig = JSON.parse(fs.readFileSync(REAL_DL_JSON, 'utf8').replace(/^﻿/, ''));
    const count = (list, s) => list.filter((d) => d.status === s).length;
    check('completed / error statuses preserved', count(st.downloads, 'completed') === count(orig, 'completed') && count(st.downloads, 'error') === count(orig, 'error'), { completed: count(st.downloads, 'completed'), error: count(st.downloads, 'error') });
    check('legacy items got categories', st.downloads.every((d) => typeof d.category === 'string' && d.category.length > 0), st.downloads.map((d) => d.category));
    check('legacy items got a queue order', new Set(st.downloads.map((d) => d.seq)).size === legacyCount, st.downloads.map((d) => d.seq));
  }

  // ═════════════ 2. multi-connection integrity ═════════════
  section('2. multi-connection download, integrity');
  {
    const size = 48 * MIB;
    srv.resetLog(); srv.resetInflight();
    const t0 = Date.now();
    const it = await addDl(`${base}/file/${size}/big.bin?rate=3072`);
    let maxConn = 0;
    const d = await waitFor(async () => {
      const x = await getItem(it.id);
      maxConn = Math.max(maxConn, x.active_connections || 0);
      return ['completed', 'error'].includes(x.status) ? x : false;
    }, 90000, 120, 'big.bin');
    const secs = (Date.now() - t0) / 1000;
    check('completed', d.status === 'completed', d.error);
    check('size matches', fs.statSync(d.save_path).size === size);
    check('SHA-256 identical to source', (await sha256File(d.save_path)) === hashFor(size));
    check('no .4rt leftovers', !fs.existsSync(partOf(d.save_path)));
    check('used several connections', maxConn >= 4 && srv.maxInflight() >= 4, { maxConn, inflight: srv.maxInflight() });
    check('really parallel (48 MiB in < 12 s at 3 MiB/s per connection)', secs < 12, secs);
    check('supports_ranges recorded', d.supports_ranges === true);
    console.log(`        ${size / MIB} MiB in ${secs.toFixed(1)} s, peak ${maxConn} connections`);
  }

  // ═════════════ 3. servers that misbehave ═════════════
  section('3. servers without / with fake Range support');
  for (const [label, qs] of [['no Accept-Ranges', 'norange=1'], ['Accept-Ranges but answers 200', 'lie200=1']]) {
    const size = 6 * MIB + 12345;
    const it = await addDl(`${base}/file/${size}/${qs.split('=')[0]}.bin?${qs}`);
    const d = await waitStatus(it.id, ['completed', 'error'], 60000);
    check(`${label}: completed`, d.status === 'completed', d.error);
    check(`${label}: SHA-256 identical`, d.status === 'completed' && (await sha256File(d.save_path)) === hashFor(size));
    check(`${label}: treated as single stream`, d.supports_ranges === false, d.supports_ranges);
    check(`${label}: no live note left on the finished item`, d.note === '', d.note);
  }

  // ═════════════ 4. flaky connection ═════════════
  section('4. connection drops mid-transfer');
  {
    const size = 20 * MIB + 777;
    srv.resetLog();
    const it = await addDl(`${base}/file/${size}/flaky.bin?rate=4096&drop=1048576&times=7`);
    const d = await waitStatus(it.id, ['completed', 'error'], 120000);
    check('completed despite drops', d.status === 'completed', d.error);
    check('SHA-256 identical after retries', d.status === 'completed' && (await sha256File(d.save_path)) === hashFor(size));
    const reqs = srv.log.filter((r) => r.path.endsWith('flaky.bin')).length;
    check('it reconnected (more requests than blocks)', reqs > 9, reqs);
  }

  // ═════════════ 5. pause / resume ═════════════
  section('5. pause and resume');
  {
    const size = 40 * MIB + 4321;
    srv.resetLog();
    const it = await addDl(`${base}/file/${size}/resume.bin?rate=1024`);
    const midway = await waitFor(async () => {
      const x = await getItem(it.id);
      return x.downloaded_bytes >= 10 * MIB ? x : false;
    }, 60000, 100, '10 MiB');
    await invoke('pause_download', { id: it.id });
    const p = await waitStatus(it.id, ['paused'], 15000);
    const pausedAt = p.downloaded_bytes;
    check('paused (not failed)', p.status === 'paused' && !p.error, p.error);
    check('part file kept', fs.existsSync(partOf(p.save_path)));
    check('blocks stored for resume', p.blocks.length > 0);
    await sleep(1200);
    const p2 = await getItem(it.id);
    check('no progress while paused', p2.downloaded_bytes === pausedAt && p2.active_connections === 0, { a: pausedAt, b: p2.downloaded_bytes });
    srv.resetLog();
    await invoke('resume_download', { id: it.id });
    const d = await waitStatus(it.id, ['completed', 'error'], 120000);
    check('resumed and completed', d.status === 'completed', d.error);
    check('SHA-256 identical after resume', d.status === 'completed' && (await sha256File(d.save_path)) === hashFor(size));
    let requested = 0;
    for (const r of srv.log) {
      const m = r.range && /bytes=(\d+)-(\d*)/.exec(r.range);
      if (m && r.method === 'GET') requested += (m[2] === '' ? size - 1 : +m[2]) - +m[1] + 1;
    }
    check('resume did not start over', requested < size - pausedAt + 6 * MIB, { requested, size, pausedAt });
    console.log(`        paused at ${(pausedAt / MIB).toFixed(1)} MiB, re-requested ${(requested / MIB).toFixed(1)} MiB of ${(size / MIB).toFixed(1)}`);
    void midway;
  }

  // ═════════════ 6. crash safety ═════════════
  section('6. hard kill mid-download, restart, resume');
  let crashId, crashSize;
  {
    crashSize = 40 * MIB + 999;
    const it = await addDl(`${base}/file/${crashSize}/crash.bin?rate=1024`);
    crashId = it.id;
    await waitFor(async () => (await getItem(it.id)).downloaded_bytes >= 12 * MIB, 60000, 100, '12 MiB');
    await sleep(2600); // let a periodic persist happen
    killApp();
    await waitFor(() => exited, 8000, 100, 'process death');
    await sleep(800);
    const onDisk = JSON.parse(fs.readFileSync(path.join(DATA, 'downloads.json'), 'utf8').replace(/^﻿/, ''));
    const rec = onDisk.find((d) => d.id === crashId);
    check('state file intact and parseable after the kill', Array.isArray(onDisk) && !!rec);
    check('part file exists', fs.existsSync(partOf(rec.save_path)));
    const v = verifyPersisted(rec);
    check('every byte the state file claims is really on disk', v.bad === 0 && v.checked > 6 * MIB, v);
    console.log(`        verified ${(v.checked / MIB).toFixed(1)} MiB of claimed progress byte-for-byte`);
    launch();
    await connect();
    const d0 = await getItem(crashId);
    check('item comes back as paused (not stuck in downloading)', d0.status === 'paused', d0.status);
    check('progress remembered', d0.downloaded_bytes >= 8 * MIB, d0.downloaded_bytes);
    srv.resetLog();
    await invoke('resume_download', { id: crashId });
    const d = await waitStatus(crashId, ['completed', 'error'], 120000);
    check('completed after crash-resume', d.status === 'completed', d.error);
    check('SHA-256 identical after crash-resume', d.status === 'completed' && (await sha256File(d.save_path)) === hashFor(crashSize));
  }

  // ═════════════ 7. names, collisions, duplicates ═════════════
  section('7. file names, collisions, duplicates');
  {
    const a = await addDl(`${base}/file/1000/same.bin?v=1`, { start_paused: true });
    const b = await addDl(`${base}/file/1000/same.bin?v=2`, { start_paused: true });
    check('first keeps the name', a.filename === 'same.bin', a.filename);
    check('second gets (1)', b.filename === 'same (1).bin', b.filename);
    let dupErr = null;
    try { await addDl(`${base}/file/1000/same.bin?v=1`, { start_paused: true }); } catch (e) { dupErr = String(e.message || e); }
    check('same URL twice is refused', !!dupErr && /already/i.test(dupErr), dupErr);

    const cd = await addDl(`${base}/file/2048/x.bin?cd=${encodeURIComponent('attachment; filename="report final.pdf"')}`);
    const cdDone = await waitStatus(cd.id, ['completed', 'error'], 30000);
    check('Content-Disposition name used', cdDone.filename === 'report final.pdf' && fs.existsSync(cdDone.save_path), cdDone.filename);

    const own = await addDl(`${base}/file/2048/y.bin?cd=${encodeURIComponent('attachment; filename="server.pdf"')}`, { filename: 'mine.dat' });
    const ownDone = await waitStatus(own.id, ['completed', 'error'], 30000);
    check('name typed by the user wins over the server', ownDone.filename === 'mine.dat' && fs.existsSync(ownDone.save_path), ownDone.filename);

    const evil = await addDl(`${base}/file/2048/z.bin?cd=${encodeURIComponent('attachment; filename="..\\\\..\\\\evil.exe"')}`);
    const evilDone = await waitStatus(evil.id, ['completed', 'error'], 30000);
    check('path traversal in Content-Disposition is neutralised', evilDone.status === 'completed' && path.dirname(evilDone.save_path).toLowerCase().startsWith(DL.toLowerCase()), evilDone.save_path);
    await invoke('remove_many', { ids: [a.id, b.id], deleteFiles: true });
  }

  // ═════════════ 8. errors ═════════════
  section('8. HTTP errors and retries');
  {
    // "settled" = failed for good, finished, or already scheduled for an automatic retry
    const settle = (id) =>
      waitFor(async () => {
        const x = await getItem(id);
        return x.status === 'error' || x.status === 'completed' || (x.status === 'queued' && x.retries >= 1) ? x : false;
      }, 15000, 100, `${id} settled`);
    const e404 = await addDl(`${base}/status/404`);
    const d404 = await settle(e404.id);
    check('404 is a permanent error (no retry loop)', d404.status === 'error' && (d404.retries || 0) === 0 && /404/.test(d404.error || ''), { s: d404.status, r: d404.retries, e: d404.error });
    const e403 = await addDl(`${base}/status/403`);
    const d403 = await settle(e403.id);
    check('403 is a permanent error', d403.status === 'error' && (d403.retries || 0) === 0 && /403/.test(d403.error || ''), { s: d403.status, r: d403.retries, e: d403.error });
    const down = await addDl(`http://127.0.0.1:9/nothing.bin`);
    const dd = await waitFor(async () => {
      const x = await getItem(down.id);
      return x.retries >= 1 ? x : false;
    }, 20000, 200, 'auto retry');
    check('unreachable server -> automatic retry is scheduled', dd.status === 'queued' && !!dd.error && dd.retries === 1, { s: dd.status, r: dd.retries, e: dd.error });
    await invoke('remove_download', { id: down.id, deleteFile: true });
  }

  // ═════════════ 9. queue ═════════════
  section('9. queue: concurrency limit and order');
  {
    const cur = await invoke('get_settings');
    await invoke('save_settings', { settings: { ...cur, max_concurrent_downloads: 2 } });
    srv.resetLog();
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push((await addDl(`${base}/file/${8 * MIB}/q${i}.bin?rate=512`)).id);
    let maxActive = 0;
    await waitFor(async () => {
      const s = await state();
      const mine = s.downloads.filter((d) => ids.includes(d.id));
      maxActive = Math.max(maxActive, mine.filter((d) => ['probing', 'downloading'].includes(d.status)).length);
      return mine.every((d) => ['completed', 'error'].includes(d.status));
    }, 120000, 100, 'queue drain');
    check('never more than 2 at once', maxActive <= 2 && maxActive >= 1, maxActive);
    // When q0 and q1 finish together, q2 and q3 start in the same instant and their
    // first requests race to the server: starts this close count as simultaneous.
    // A real FIFO violation (a newer download running while an older one waits for
    // a slot) shows up as a gap of a whole download (~2 s here).
    const TIE_MS = 300;
    const first = new Map();
    for (const r of srv.log) {
      const m = /q(\d)\.bin$/.exec(r.path);
      if (m && !first.has(+m[1])) first.set(+m[1], r.t);
    }
    const t0q = Math.min(...first.values());
    const starts = [0, 1, 2, 3, 4].map((i) => (first.has(i) ? first.get(i) - t0q : null));
    const fifo = starts.every((t, i) => t !== null && starts.slice(i + 1).every((later) => t <= later + TIE_MS));
    check('started oldest-first (FIFO)', fifo, { msAfterFirst: starts });
    console.log(`        first request of q0..q4 at +${starts.join(' / +')} ms`);
    await invoke('save_settings', { settings: { ...cur, max_concurrent_downloads: 3 } });
  }

  // ═════════════ 10. global speed limit ═════════════
  section('10. global speed limit');
  {
    const cur = await invoke('get_settings');
    await invoke('save_settings', { settings: { ...cur, speed_limit_kbps: 2048 } });
    const size = 20 * MIB;
    const t0 = Date.now();
    const it = await addDl(`${base}/file/${size}/limited.bin`);
    const d = await waitStatus(it.id, ['completed', 'error'], 60000);
    const secs = (Date.now() - t0) / 1000;
    check('completed under the limit', d.status === 'completed' && (await sha256File(d.save_path)) === hashFor(size), d.error);
    check('~2 MiB/s over 8 connections (8-14 s for 20 MiB)', secs > 7.5 && secs < 15, secs);
    console.log(`        20 MiB in ${secs.toFixed(1)} s with a 2048 KB/s limit`);
    await invoke('save_settings', { settings: { ...cur, speed_limit_kbps: 0 } });
  }

  // ═════════════ 11. categories ═════════════
  section('11. category folders');
  {
    const cur = await invoke('get_settings');
    await invoke('save_settings', { settings: { ...cur, auto_categorize: true } });
    const z = await addDl(`${base}/file/4096/pack.zip`);
    const dz = await waitStatus(z.id, ['completed', 'error'], 20000);
    check('.zip goes to Compressed/', dz.status === 'completed' && /[\\/]Compressed[\\/]pack\.zip$/.test(dz.save_path), dz.save_path);
    check('category recorded', dz.category === 'compressed', dz.category);
    const own = await addDl(`${base}/file/4096/pick.zip`, { save_dir: path.join(DL, 'custom') });
    const dp = await waitStatus(own.id, ['completed', 'error'], 20000);
    check('explicit folder is respected', dp.status === 'completed' && dp.save_path.startsWith(path.join(DL, 'custom')), dp.save_path);
    await invoke('save_settings', { settings: { ...cur, auto_categorize: false } });
  }

  // ═════════════ 12. bridge security ═════════════
  section('12. browser bridge');
  {
    const base2 = { port: bridge };
    let r = await rawHttp({ ...base2, headers: { Host: `127.0.0.1:${bridge}` } });
    check('GET /ping without Origin works', r.status === 200 && JSON.parse(r.body).app === '4RT', r);
    check('no CORS header without an Origin', !r.headers['access-control-allow-origin']);
    r = await rawHttp({ ...base2, headers: { Host: `127.0.0.1:${bridge}`, Origin: 'https://evil.example' } });
    check('web-page origin rejected', r.status === 403, r.status);
    r = await rawHttp({ ...base2, headers: { Host: 'evil.example', Origin: 'chrome-extension://abc' } });
    check('foreign Host header rejected (DNS rebinding)', r.status === 403, r.status);
    r = await rawHttp({ ...base2, method: 'OPTIONS', pathName: '/add', headers: { Host: `127.0.0.1:${bridge}`, Origin: 'chrome-extension://abc' } });
    check('extension preflight answered and echoed', r.status === 204 && r.headers['access-control-allow-origin'] === 'chrome-extension://abc', r.headers);
    r = await rawHttp({ ...base2, method: 'POST', pathName: '/add', headers: { Host: `127.0.0.1:${bridge}`, Origin: 'chrome-extension://abc', 'Content-Type': 'text/plain' }, body: '{}' });
    check('POST without JSON content-type refused', r.status === 415, r.status);
    const big = JSON.stringify({ url: 'http://x/' + 'a'.repeat(2 * MIB) });
    r = await rawHttp({ ...base2, method: 'POST', pathName: '/add', headers: { Host: `127.0.0.1:${bridge}`, Origin: 'chrome-extension://abc', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(big) }, body: big }).catch(() => ({ status: 'reset' }));
    check('oversized body refused', r.status === 413 || r.status === 'reset', r.status);

    srv.resetLog();
    const evilDir = path.join(ROOT, 'should-not-exist');
    const payload = JSON.stringify({
      url: `${base}/file/70000/bridge.bin`,
      save_dir: evilDir,
      headers: { Cookie: 'sid=abc', Referer: 'http://page.example/', Range: 'bytes=5-', Host: 'evil', 'X-Evil': '1' },
    });
    r = await rawHttp({ ...base2, method: 'POST', pathName: '/add', headers: { Host: `127.0.0.1:${bridge}`, Origin: 'chrome-extension://abc', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }, body: payload });
    const j = JSON.parse(r.body);
    check('extension can add a download', r.status === 200 && j.ok === true, r);
    const d = await waitStatus(j.id, ['completed', 'error'], 20000);
    check('completed and verified (a spoofed Range header cannot corrupt it)', d.status === 'completed' && (await sha256File(d.save_path)) === hashFor(70000), d.error);
    check('save_dir from the browser was ignored', !fs.existsSync(evilDir) && d.save_path.startsWith(DL), d.save_path);
    const seen = srv.log.filter((x) => x.path.endsWith('bridge.bin'));
    check('Cookie and Referer were forwarded', seen.length > 0 && seen.every((x) => x.cookie === 'sid=abc' && x.referer === 'http://page.example/'), seen[0]);
    // a link that is still downloading must not be added twice (409 + duplicate flag)
    const body1 = JSON.stringify({ url: `${base}/file/${4 * MIB}/dupe.bin?rate=32` });
    const post = (b) => rawHttp({ ...base2, method: 'POST', pathName: '/add', headers: { Host: `127.0.0.1:${bridge}`, Origin: 'chrome-extension://abc', 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(b) }, body: b });
    const first = await post(body1);
    const second = await post(body1);
    check('same running link twice -> 409 duplicate', first.status === 200 && second.status === 409 && JSON.parse(second.body).duplicate === true, { first: first.status, second: second.status });
    await invoke('remove_download', { id: JSON.parse(first.body).id, deleteFile: true });
    r = await rawHttp({ ...base2, method: 'POST', pathName: '/open', headers: { Host: `127.0.0.1:${bridge}`, Origin: 'chrome-extension://abc', 'Content-Type': 'application/json', 'Content-Length': 2 }, body: '{}' });
    check('/open answers ok', r.status === 200, r.status);
  }

  // ═════════════ 13. remove / redownload ═════════════
  section('13. remove, delete file, redownload');
  {
    const it = await addDl(`${base}/file/${3 * MIB}/gone.bin`);
    const d = await waitStatus(it.id, ['completed'], 30000);
    const reqsBefore = srv.log.filter((r) => r.path.endsWith('gone.bin')).length;
    await invoke('redownload', { id: it.id });
    const d2 = await waitFor(async () => {
      const x = await getItem(it.id);
      const again = srv.log.filter((r) => r.path.endsWith('gone.bin')).length > reqsBefore;
      return again && x && ['completed', 'error'].includes(x.status) ? x : false;
    }, 30000, 150, 'redownload');
    check('redownload completes with the right content', d2.status === 'completed' && (await sha256File(d2.save_path)) === hashFor(3 * MIB), d2.error);
    await invoke('remove_download', { id: it.id, deleteFile: true });
    await sleep(500);
    check('removed from list', !(await getItem(it.id)));
    check('file deleted from disk', !fs.existsSync(d2.save_path));

    const big = await addDl(`${base}/file/${40 * MIB}/cancel.bin?rate=512`);
    await waitFor(async () => (await getItem(big.id)).downloaded_bytes > 2 * MIB, 30000, 100, 'start');
    const sp = (await getItem(big.id)).save_path;
    await invoke('remove_download', { id: big.id, deleteFile: true });
    await sleep(2500);
    check('removing a running download stops it and deletes the .4rt', !fs.existsSync(partOf(sp)) && !fs.existsSync(sp) && !(await getItem(big.id)), { part: fs.existsSync(partOf(sp)) });
  }

  // ═════════════ 14. graceful quit ═════════════
  section('14. graceful quit while downloading');
  {
    const size = 30 * MIB;
    const it = await addDl(`${base}/file/${size}/quit.bin?rate=1024`);
    await waitFor(async () => (await getItem(it.id)).downloaded_bytes >= 4 * MIB, 40000, 100, 'progress');
    const t0 = Date.now();
    const ended = await stopGracefully();
    check('process exited by itself', ended, null);
    check('exit was quick (< 8 s)', (Date.now() - t0) < 8000, Date.now() - t0);
    const onDisk = JSON.parse(fs.readFileSync(path.join(DATA, 'downloads.json'), 'utf8').replace(/^﻿/, ''));
    const rec = onDisk.find((d) => d.id === it.id);
    check('saved as paused with its blocks', rec && rec.status === 'paused' && rec.blocks.length > 0, rec && rec.status);
    launch();
    await connect();
    await invoke('resume_download', { id: it.id });
    const d = await waitStatus(it.id, ['completed', 'error'], 120000);
    check('resumes after graceful quit, content identical', d.status === 'completed' && (await sha256File(d.save_path)) === hashFor(size), d.error);
    const s = JSON.parse(fs.readFileSync(path.join(DATA, 'settings.json'), 'utf8'));
    check('settings.json written with the new fields', s.close_to_tray === true && s.auto_retries === 3 && s.proxy === '', s);
    check('backup copies exist', fs.existsSync(path.join(DATA, 'downloads.json.bak')) && fs.existsSync(path.join(DATA, 'settings.json.bak')));
  }

  // While the app runs, every save briefly has its `.tmp` (written, then renamed over the
  // file), so look only once it has quit: then nothing may be left over.
  const quitClean = await stopGracefully();
  check('no stray .tmp files in the data dir after quitting', quitClean && fs.readdirSync(DATA).every((f) => !f.endsWith('.tmp')), fs.readdirSync(DATA));
  killApp();
  await srv.close();
  console.log(`\n==== ${pass} passed, ${fail} failed ====`);
  if (fail) console.log('failed:\n  - ' + failures.join('\n  - '));
  process.exit(fail ? 1 : 0);
})().catch(async (e) => {
  console.error('\nHARNESS ERROR:', e && e.stack ? e.stack : e);
  killApp();
  process.exit(2);
});
