// End-to-end run of the real 4RT executable with BitTorrent (magnet links + .torrent files).
// Peers are loopback seeders (the ignored `dev_seeder` test of the Rust crate) — nothing
// goes to the internet and no firewall prompt can appear. Isolated profile, hidden window,
// driven through the same `invoke` calls the UI uses.
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, execSync } = require('child_process');

const common = require('./common');
const ROOT = common.WORK;
const EXE = common.appExe();
const TEST_EXE = common.testExe();
const DATA = path.join(ROOT, 't_data');
const DL = path.join(ROOT, 't_dl');
const WV2 = path.join(ROOT, 't_wv2');
const SRC = path.join(ROOT, 't_src');
const TOR = path.join(ROOT, 't_torrents');
const CDP_PORT = 9333;
const HTTP_PORT = 18090;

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
function sha256File(p) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(p).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}
function listFiles(dir, prefix = '') {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFiles(path.join(dir, e.name), rel));
    else out.push(rel);
  }
  return out.sort();
}
async function sameTree(a, b) {
  const fa = listFiles(a);
  const fb = listFiles(b);
  if (JSON.stringify(fa) !== JSON.stringify(fb)) return { ok: false, why: { fa, fb } };
  for (const f of fa) {
    if ((await sha256File(path.join(a, f))) !== (await sha256File(path.join(b, f)))) return { ok: false, why: `content differs: ${f}` };
  }
  return { ok: true };
}

// ───────────── app process + CDP ─────────────
let app = null;
let ws = null;
let msgId = 0;
const pending = new Map();
let exited = false;
let peerList = '';

function launch() {
  const out = fs.openSync(path.join(ROOT, 'app_torrent.log'), 'a');
  exited = false;
  app = spawn(EXE, ['--minimized'], {
    env: {
      ...process.env,
      FOURRT_DATA_DIR: DATA,
      FOURRT_TORRENT_LOOPBACK: '1',
      FOURRT_TORRENT_PEERS: peerList,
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
const invokeErr = async (cmd, args) => {
  try {
    await invoke(cmd, args);
    return null;
  } catch (e) {
    return String(e.message || e);
  }
};
const state = () => invoke('get_state');
const getItem = async (id) => (await state()).downloads.find((d) => d.id === id);
async function waitStatus(id, statuses, timeout = 60000) {
  return waitFor(async () => {
    const d = await getItem(id);
    return d && statuses.includes(d.status) ? d : false;
  }, timeout, 120, `${id} -> ${statuses}`);
}
const addDl = (url, extra = {}) => invoke('add_download', { request: { url, ...extra } });
function killApp() {
  if (app && !exited) {
    try {
      execSync(`taskkill /F /T /PID ${app.pid}`, { stdio: 'ignore' });
    } catch {}
  }
  if (ws) try { ws.close(); } catch {}
  ws = null;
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

// ───────────── seeders (loopback) ─────────────
const seeders = [];
function startSeeder(label, content, output, uploadBps) {
  return new Promise((resolve, reject) => {
    const torrentOut = path.join(TOR, `${label}.torrent`);
    const env = { ...process.env, SEED_CONTENT: content, SEED_OUTPUT: output, SEED_TORRENT_OUT: torrentOut };
    if (uploadBps) env.SEED_UPLOAD_BPS = String(uploadBps);
    const p = spawn(TEST_EXE, ['--ignored', 'dev_seeder', '--nocapture', '--test-threads=1'], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    seeders.push(p);
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`seeder ${label} did not start: ${buf.slice(-400)}`)), 60000);
    p.stdout.on('data', (d) => {
      buf += d;
      const m = /SEEDER_READY addr=(\S+) hash=(\S+) torrent=(.+)/.exec(buf);
      if (m) {
        clearTimeout(timer);
        resolve({ label, proc: p, addr: m[1], hash: m[2], torrent: torrentOut });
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

// ───────────── test content ─────────────
function noiseFile(file, size, seed) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const buf = Buffer.alloc(size);
  let x = (BigInt(seed) * 0x9e3779b97f4a7c15n) | 1n;
  const mask = (1n << 64n) - 1n;
  for (let i = 0; i < size; i++) {
    x ^= (x << 13n) & mask;
    x ^= x >> 7n;
    x ^= (x << 17n) & mask;
    buf[i] = Number((x >> 24n) & 0xffn);
  }
  fs.writeFileSync(file, buf);
}
function makePack(dir, seed) {
  noiseFile(path.join(dir, 'a.bin'), 600_000, seed);
  noiseFile(path.join(dir, 'sub', 'b.bin'), 250_000, seed + 1);
  fs.writeFileSync(path.join(dir, 'c.txt'), `hello from pack ${seed}`);
  noiseFile(path.join(dir, 'd.dat'), 100_000, seed + 2);
}

(async () => {
  setTimeout(() => {
    console.error('\nWATCHDOG: run took too long, aborting');
    killApp();
    killSeeders();
    process.exit(3);
  }, 12 * 60 * 1000).unref();
  for (const d of [DATA, DL, WV2, SRC, TOR]) fs.rmSync(d, { recursive: true, force: true });
  for (const d of [DATA, DL, WV2, SRC, TOR]) fs.mkdirSync(d, { recursive: true });
  fs.rmSync(path.join(ROOT, 'app_torrent.log'), { force: true });

  // content
  const pack1 = path.join(SRC, 'Pack');
  const pack2 = path.join(SRC, 'Pack2');
  makePack(pack1, 11);
  makePack(pack2, 22);
  const movie = path.join(SRC, 'movie.bin');
  const big = path.join(SRC, 'big.bin');
  const fast = path.join(SRC, 'fast.bin');
  noiseFile(movie, 1_500_000, 33);
  noiseFile(big, 1_500_000, 44);
  noiseFile(fast, 1_200_000, 55);

  console.log('starting seeders…');
  const S = {};
  S.pack1 = await startSeeder('pack1', pack1, pack1);
  S.pack2 = await startSeeder('pack2', pack2, pack2);
  S.movie = await startSeeder('movie', movie, SRC, 450_000);
  S.big = await startSeeder('big', big, SRC, 450_000);
  S.fast = await startSeeder('fast', fast, SRC);
  peerList = Object.values(S).map((s) => s.addr).join(',');
  console.log('peers:', peerList);

  fs.writeFileSync(
    path.join(DATA, 'settings.json'),
    JSON.stringify({ show_start_dialog: false, show_progress_window: false, show_complete_dialog: false, auto_categorize: false, download_dir: DL, max_connections: 8, max_concurrent_downloads: 5, speed_limit_kbps: 0, theme: 'dark', bridge_port: 17890, auto_retries: 0 }, null, 2)
  );

  // A tiny web server for "link to a .torrent file" (cookie must be forwarded; 404 and HTML must be handled).
  let lastCookie = '';
  const web = http.createServer((req, res) => {
    if (req.url === '/pack2.torrent') {
      lastCookie = req.headers.cookie || '';
      res.writeHead(200, { 'content-type': 'application/x-bittorrent' });
      return res.end(fs.readFileSync(S.pack2.torrent));
    }
    if (req.url === '/login.torrent') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<html><body>Please sign in</body></html>');
    }
    res.writeHead(404);
    res.end('nope');
  });
  await new Promise((r) => web.listen(HTTP_PORT, '127.0.0.1', r));

  try {
    launch();
    await connect();
    const st0 = await state();
    check('app starts with torrent support (reports the package version)', st0.version === require('../../package.json').version, st0.version);

    // ───────────── 1. probing ─────────────
    section('1. probing torrents');
    const b64 = (f) => fs.readFileSync(f).toString('base64');
    const pr = await invoke('probe_torrent', { source: '', torrentB64: b64(S.pack1.torrent) });
    check('probe of a .torrent file: name, hash, size, files', pr.name === 'Pack' && pr.info_hash === S.pack1.hash && pr.files.length === 4 && pr.total_bytes === 600000 + 250000 + 100000 + `hello from pack 11`.length, pr);
    check('probe lists file paths with forward slashes', pr.files.some((f) => f.path === 'sub/b.bin' && f.size === 250000), pr.files);
    const garbage = await invokeErr('probe_torrent', { source: '', torrentB64: Buffer.from('this is not a torrent').toString('base64') });
    check('garbage .torrent is rejected politely', garbage && /not a valid \.torrent/i.test(garbage), garbage);
    const badMagnet = await invokeErr('probe_torrent', { source: 'magnet:?dn=nohash' });
    check('magnet without a hash is rejected', badMagnet && /not a valid magnet/i.test(badMagnet), badMagnet);
    const html = await invokeErr('probe_torrent', { source: `http://127.0.0.1:${HTTP_PORT}/login.torrent` });
    check('a login page instead of a .torrent is rejected', html && /not a valid \.torrent/i.test(html), html);
    const prMagnet = await invoke('probe_torrent', { source: `magnet:?xt=urn:btih:${S.movie.hash}&dn=movie.bin` });
    check('probe of a magnet link fetches the metadata from peers', prMagnet.name === 'movie.bin' && prMagnet.info_hash === S.movie.hash && prMagnet.source === 'magnet' && prMagnet.total_bytes === 1500000, prMagnet);
    const probeUrl = await invoke('probe_torrent', { source: `http://127.0.0.1:${HTTP_PORT}/pack2.torrent` });
    check('probe of a link to a .torrent file', probeUrl.name === 'Pack2' && probeUrl.source === 'url', probeUrl);

    // ───────────── 2. .torrent file, whole torrent ─────────────
    section('2. add a .torrent file (all files)');
    let t1 = await addDl('', { torrent_b64: b64(S.pack1.torrent) });
    check('item is a torrent with its identity', t1.is_torrent && t1.info_hash === S.pack1.hash && t1.source_label === 'Torrent' && t1.file_count === 4, t1);
    check('item shows the torrent name and a magnet url', t1.filename === 'Pack' && t1.url.startsWith('magnet:?xt=urn:btih:' + S.pack1.hash), [t1.filename, t1.url]);
    let sawPeers = 0;
    let sawNote = false;
    const t0 = Date.now();
    t1 = await waitFor(async () => {
      const d = await getItem(t1.id);
      if (d.peers > sawPeers) sawPeers = d.peers;
      if (d.note) sawNote = true;
      return d.status === 'completed' || d.status === 'error' ? d : false;
    }, 60000, 100, 'pack1 done');
    check('whole torrent completes', t1.status === 'completed', t1);
    check('content of every file is identical to the source', (await sameTree(pack1, path.join(DL, 'Pack'))).ok, await sameTree(pack1, path.join(DL, 'Pack')));
    check('save_path is the torrent folder', path.resolve(t1.save_path) === path.join(DL, 'Pack'), t1.save_path);
    check('progress and sizes are consistent', t1.downloaded_bytes === t1.total_bytes && t1.total_bytes >= 950000, [t1.downloaded_bytes, t1.total_bytes]);
    // (1 MB over loopback finishes inside one 500 ms engine tick, so peers are only asserted on the throttled run in section 4)
    check('torrent metadata is kept on disk for resuming', fs.existsSync(path.join(DATA, 'torrents', `${S.pack1.hash}.torrent`)));
    check('completed item has no live counters left', t1.speed_bps === 0 && t1.peers === 0 && t1.note === '', t1);
    const det = await invoke('torrent_details', { id: t1.id });
    check('details after completion list all files as done', det.files.length === 4 && det.files.every((f) => f.done === f.size && f.selected), det);
    console.log(`     (took ${((Date.now() - t0) / 1000).toFixed(1)}s, peak peers ${sawPeers}, note seen: ${sawNote})`);

    // ───────────── 3. link to a .torrent, only some files ─────────────
    section('3. link to a .torrent file + file selection + cookie');
    const idxB = probeUrl.files.find((f) => f.path === 'sub/b.bin').index;
    let t2 = await addDl(`http://127.0.0.1:${HTTP_PORT}/pack2.torrent`, { torrent_files: [idxB], headers: { cookie: 'session=abc123' } });
    check('added from a link (name known once fetched)', t2.is_torrent && t2.status === 'queued', t2);
    t2 = await waitStatus(t2.id, ['completed', 'error'], 60000);
    check('selection completes', t2.status === 'completed', t2);
    check('the cookie was sent when fetching the .torrent', lastCookie === 'session=abc123', lastCookie);
    check('only the picked file is complete on disk', fs.existsSync(path.join(DL, 'Pack2', 'sub', 'b.bin')) && (await sha256File(path.join(DL, 'Pack2', 'sub', 'b.bin'))) === (await sha256File(path.join(pack2, 'sub', 'b.bin'))), listFiles(path.join(DL, 'Pack2')));
    const aDone = fs.existsSync(path.join(DL, 'Pack2', 'a.bin')) && (await sha256File(path.join(DL, 'Pack2', 'a.bin'))) === (await sha256File(path.join(pack2, 'a.bin')));
    check('a file that was not picked is not downloaded', !aDone);
    check('total is about the picked file, not the whole torrent', t2.total_bytes >= 250000 && t2.total_bytes < 250000 + 140000, t2.total_bytes);
    check('selection is remembered on the item', JSON.stringify(t2.torrent_files) === JSON.stringify([idxB]) && t2.file_count === 4, [t2.torrent_files, t2.file_count]);
    const det2 = await invoke('torrent_details', { id: t2.id });
    check('details mark picked vs skipped files', det2.files.filter((f) => f.selected).length === 1 && det2.files.find((f) => f.index === idxB).selected, det2.files);
    const badUrl = await addDl(`http://127.0.0.1:${HTTP_PORT}/missing.torrent`);
    const badItem = await waitStatus(badUrl.id, ['error', 'queued'], 20000);
    const badFinal = badItem.status === 'error' ? badItem : await waitStatus(badUrl.id, ['error'], 20000);
    check('a missing .torrent link ends as a clear error (no endless retry)', badFinal.status === 'error' && /HTTP 404/.test(badFinal.error || ''), badFinal.error);

    // ───────────── 4. magnet link, pause / resume / duplicate ─────────────
    section('4. magnet link: metadata, pause, duplicate, resume');
    const magnetMovie = `magnet:?xt=urn:btih:${S.movie.hash}&dn=movie.bin`;
    let t3 = await addDl(magnetMovie);
    check('magnet item starts with the name from dn=', t3.is_torrent && t3.filename === 'movie.bin' && t3.info_hash === S.movie.hash, t3);
    const dupe = await invokeErr('add_download', { request: { url: magnetMovie } });
    check('adding the same magnet again is refused', dupe && /Already in your list/.test(dupe), dupe);
    const dupeUpper = await invokeErr('add_download', { request: { url: `magnet:?xt=urn:btih:${S.movie.hash.toUpperCase()}` } });
    check('same hash in other spelling is also refused', dupeUpper && /Already in your list/.test(dupeUpper), dupeUpper);
    t3 = await waitFor(async () => {
      const d = await getItem(t3.id);
      return d.status === 'downloading' && d.downloaded_bytes >= 250000 ? d : d.status === 'error' || d.status === 'completed' ? d : false;
    }, 60000, 100, 'movie in flight');
    check('download is in flight with live numbers', t3.status === 'downloading' && t3.speed_bps > 0 && t3.peers >= 1, t3);
    check('size is known from the metadata', t3.total_bytes === 1500000 && t3.file_count === 1, [t3.total_bytes, t3.file_count]);
    await invoke('pause_download', { id: t3.id });
    t3 = await waitStatus(t3.id, ['paused'], 15000);
    const pausedAt = t3.downloaded_bytes;
    check('pause stops it and keeps the progress', t3.status === 'paused' && pausedAt >= 250000 && t3.speed_bps === 0 && t3.peers === 0, t3);
    await sleep(1500);
    const stillPaused = await getItem(t3.id);
    check('nothing is downloaded while paused', stillPaused.downloaded_bytes === pausedAt && stillPaused.status === 'paused', [pausedAt, stillPaused.downloaded_bytes]);
    await invoke('resume_download', { id: t3.id });
    t3 = await waitStatus(t3.id, ['completed', 'error'], 60000);
    check('resume completes the torrent', t3.status === 'completed', t3);
    check('the single file is byte-identical', (await sha256File(path.join(DL, 'movie.bin'))) === (await sha256File(movie)));
    check('single-file torrent lands directly in the download folder', path.resolve(t3.save_path) === path.join(DL, 'movie.bin'), t3.save_path);

    // ───────────── 5. hard kill in the middle, then resume ─────────────
    section('5. app killed in the middle of a torrent');
    const magnetBig = `magnet:?xt=urn:btih:${S.big.hash}`;
    let t4 = await addDl(magnetBig);
    t4 = await waitFor(async () => {
      const d = await getItem(t4.id);
      return d.status === 'downloading' && d.downloaded_bytes >= 300000 ? d : d.status === 'error' || d.status === 'completed' ? d : false;
    }, 60000, 100, 'big in flight');
    check('name comes from the metadata when the link has none', t4.filename === 'big.bin', t4.filename);
    await sleep(1200);
    killApp();
    await waitFor(() => exited, 10000, 100, 'app exit');
    await sleep(500);
    launch();
    await connect();
    let t4b = await getItem(t4.id);
    check('after a crash the torrent is listed as paused with its identity', t4b && t4b.status === 'paused' && t4b.info_hash === S.big.hash && t4b.is_torrent, t4b);
    check('crash left no stale live numbers', t4b.speed_bps === 0 && t4b.peers === 0, t4b);
    await invoke('resume_download', { id: t4.id });
    t4b = await waitStatus(t4.id, ['completed', 'error'], 90000);
    check('resumed torrent completes after the crash', t4b.status === 'completed', t4b);
    check('and the data is identical to the source', (await sha256File(path.join(DL, 'big.bin'))) === (await sha256File(big)));

    // ───────────── 6. speed limit applies to torrents ─────────────
    section('6. speed limit');
    const settings = await invoke('get_settings');
    await invoke('save_settings', { settings: { ...settings, speed_limit_kbps: 300 } });
    const tl = Date.now();
    let t5 = await addDl(`magnet:?xt=urn:btih:${S.fast.hash}&dn=fast.bin`);
    t5 = await waitStatus(t5.id, ['completed', 'error'], 60000);
    const secs = (Date.now() - tl) / 1000;
    check('limited torrent still completes correctly', t5.status === 'completed' && (await sha256File(path.join(DL, 'fast.bin'))) === (await sha256File(fast)), t5);
    check(`1.2 MB at 300 KB/s takes a few seconds (took ${secs.toFixed(1)}s)`, secs >= 2.5, secs);
    await invoke('save_settings', { settings: { ...settings, speed_limit_kbps: 0 } });

    // ───────────── 7. removing ─────────────
    section('7. removing torrents');
    await invoke('remove_download', { id: t1.id, deleteFile: false });
    await sleep(800);
    check('remove without deleting keeps the data', fs.existsSync(path.join(DL, 'Pack', 'a.bin')));
    check('the saved .torrent is dropped with the last list entry', !fs.existsSync(path.join(DATA, 'torrents', `${S.pack1.hash}.torrent`)));
    const dlPack1 = await addDl('', { torrent_b64: b64(S.pack1.torrent) });
    check('adding the same torrent again does not overwrite the old copy (own folder)', path.basename(dlPack1.save_path) === 'Pack (1)', dlPack1.save_path);
    await waitStatus(dlPack1.id, ['completed', 'error'], 60000);
    check('second copy is complete and identical', (await sameTree(pack1, path.join(DL, 'Pack (1)'))).ok);
    await invoke('remove_download', { id: dlPack1.id, deleteFile: true });
    await waitFor(() => !fs.existsSync(path.join(DL, 'Pack (1)')), 15000, 200, 'Pack (1) deleted').catch(() => {});
    check('remove + delete removes that copy only', !fs.existsSync(path.join(DL, 'Pack (1)')) && fs.existsSync(path.join(DL, 'Pack', 'a.bin')), listFiles(DL));
    check('removed items are gone from the list', !(await state()).downloads.some((d) => d.id === dlPack1.id || d.id === t1.id));

    // ───────────── 8. browser bridge + redownload ─────────────
    section('8. bridge adds a magnet; redownload');
    const bridgePort = (await state()).bridge_port;
    const body = JSON.stringify({ url: `magnet:?xt=urn:btih:${S.pack1.hash}&dn=Pack` });
    const r = await rawHttp({ port: bridgePort, method: 'POST', pathName: '/add', headers: { host: `127.0.0.1:${bridgePort}`, origin: 'chrome-extension://abcdefghijklmnop', 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }, body });
    check('bridge accepts a magnet link from the extension', r.status === 200, r);
    const viaBridge = await waitFor(async () => (await state()).downloads.find((d) => d.is_torrent && d.info_hash === S.pack1.hash && d.status !== 'error'), 10000, 150, 'bridge item');
    const doneBridge = await waitStatus(viaBridge.id, ['completed', 'error'], 60000);
    check('the bridge download completes (own folder, old copy untouched)', doneBridge.status === 'completed' && path.basename(doneBridge.save_path) === 'Pack (1)', doneBridge);
    const marker = path.join(DL, 'Pack (1)', 'c.txt');
    fs.writeFileSync(marker, 'tampered');
    await invoke('redownload', { id: doneBridge.id });
    const again = await waitFor(async () => {
      const d = await getItem(doneBridge.id);
      return d && d.status === 'completed' && fs.readFileSync(marker, 'utf8').startsWith('hello from pack') ? d : d && d.status === 'error' ? d : false;
    }, 60000, 200, 'redownload');
    check('redownload wipes the data and fetches it again', again.status === 'completed' && (await sameTree(pack1, path.join(DL, 'Pack (1)'))).ok, again);

    // ───────────── 9. clean shutdown ─────────────
    section('9. graceful quit while a torrent is downloading');
    let t6 = await addDl(`magnet:?xt=urn:btih:${S.big.hash}`).catch(() => null);
    // `big` is already completed → allowed again (own file name); it is slow, so we can quit mid-way.
    if (t6) {
      t6 = await waitFor(async () => {
        const d = await getItem(t6.id);
        return d.status === 'downloading' && d.downloaded_bytes > 100000 ? d : d.status === 'error' ? d : false;
      }, 60000, 100, 'second big in flight');
      invoke('quit_app').catch(() => {});
      await waitFor(() => exited, 15000, 100, 'app exit').catch(() => {});
      check('app exits quickly while a torrent is running', exited);
      const saved = JSON.parse(fs.readFileSync(path.join(DATA, 'downloads.json'), 'utf8').replace(/^﻿/, ''));
      const rec = saved.find((d) => d.id === t6.id);
      check('state is saved as paused', rec && rec.status === 'paused' && rec.is_torrent, rec && rec.status);
    }
  } catch (e) {
    fail++;
    failures.push('UNEXPECTED: ' + e.message);
    console.log('  FAIL  unexpected error: ' + (e.stack || e.message));
  } finally {
    killApp();
    killSeeders();
    web.close();
  }

  console.log(`\n==== ${pass} passed, ${fail} failed ====`);
  if (fail) console.log('failures:\n - ' + failures.join('\n - '));
  process.exit(fail ? 1 : 0);
})();
