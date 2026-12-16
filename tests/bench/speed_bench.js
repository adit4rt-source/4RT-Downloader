// Download speed benchmark of the real 4RT executable against a loopback server.
//
//   node tests/bench/speed_bench.js                 every scenario, 3 runs each
//   node tests/bench/speed_bench.js cap slow        only those scenarios
//   node tests/bench/speed_bench.js big fast        the heavy disk cases (written GiB: only when named)
//   BENCH_RUNS=5 node tests/bench/speed_bench.js    more runs (the median is reported)
//   BENCH_OUT=result.json ...                       also save the numbers as JSON
//   BENCH_CONNS=8 ...                               only these connection counts (comma separated)
//   BENCH_SETTLE_MS=10000 ...                       wait that long after every run (lets Windows write back)
//   FOURRT_EXE=...\release\four-rt.exe ...         measure another build (default: debug)
//
// Same safety rules as the e2e suites: an isolated profile (FOURRT_DATA_DIR) and download
// folder under %TEMP%\4rt-e2e, and it refuses to run while 4RT itself is open.
const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const common = require('../e2e/common');
const { expectedHash } = require('./pattern');

const MiB = 1024 * 1024;
const ROOT = path.join(common.WORK, 'bench');
const EXE = common.appExe();
const DATA = path.join(ROOT, 'data');
const DL = path.join(ROOT, 'dl');
const WV2 = path.join(ROOT, 'wv2');
const CDP_PORT = 9337;
const HTTP_PORT = 18095;
const RUNS = Math.max(1, Number(process.env.BENCH_RUNS || 3));
const ONLY_CONNS = process.env.BENCH_CONNS ? process.env.BENCH_CONNS.split(',').map(Number) : null;
const SETTLE_MS = Math.max(0, Number(process.env.BENCH_SETTLE_MS || 0)); // pause after each run (disk write-back)
const now = () => performance.timeOrigin + performance.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ideal: seconds a perfect downloader would need (bandwidth-limited scenarios only).
const SCENARIOS = [
  {
    key: 'max',
    title: 'No limit (loopback): what the engine itself can do',
    size: 512 * MiB,
    q: {},
    conns: [1, 8, 16],
    curl: true,
  },
  {
    key: 'cap',
    title: 'The server allows 2 MB/s per connection',
    size: 48 * MiB,
    q: { cap: 2 * MiB },
    conns: [8, 16, 32],
    ideal: (s, c) => s.size / (c * s.q.cap),
  },
  {
    // More than Windows keeps as unwritten data in its cache: the end of the download has to wait for the disk.
    key: 'big',
    title: 'No limit, a 2 GiB file (more than the disk cache holds)',
    size: 2048 * MiB,
    q: {},
    conns: [8],
    optIn: true,
  },
  {
    // A fast link and a disk that is slower than the link: the case where Windows has to write back a lot.
    key: 'fast',
    title: 'A fast link: 24 MB/s per connection, about 190 MB/s in total',
    size: 512 * MiB,
    q: { cap: 24 * MiB },
    conns: [8],
    optIn: true,
    ideal: (s, c) => s.size / (c * s.q.cap),
  },
  {
    key: 'faster',
    title: 'A very fast link: 64 MB/s per connection, about 500 MB/s in total',
    size: 512 * MiB,
    q: { cap: 64 * MiB },
    conns: [8],
    optIn: true,
    ideal: (s, c) => s.size / (c * s.q.cap),
  },
  {
    key: 'latency',
    title: '150 ms to every answer, 4 MB/s per connection',
    size: 32 * MiB,
    q: { cap: 4 * MiB, ttfb: 150 },
    conns: [8],
    ideal: (s, c) => 0.15 + s.size / (c * s.q.cap),
  },
  {
    key: 'small',
    title: 'A 3 MB file, 150 ms to every answer, 4 MB/s per connection',
    size: 3 * MiB,
    q: { cap: 4 * MiB, ttfb: 150 },
    conns: [8],
    ideal: () => 0.15 + 1 / 4, // one answer, then 1 MiB per connection at 4 MB/s
  },
  {
    key: 'single',
    title: 'The same 3 MB file over a single connection',
    size: 3 * MiB,
    q: { cap: 4 * MiB, ttfb: 150 },
    conns: [1],
    ideal: (s) => 0.15 + s.size / s.q.cap,
  },
  {
    key: 'slow',
    title: 'One slow connection (100 KB/s) among 4 MB/s ones',
    size: 64 * MiB,
    q: { cap: 4 * MiB, slow: 2, slowcap: 100 * 1024 },
    conns: [8],
    ideal: (s, c) => s.size / ((c - 1) * s.q.cap + s.q.slowcap),
  },
  {
    key: 'stall',
    title: 'One connection goes silent, the others do 4 MB/s',
    size: 64 * MiB,
    q: { cap: 4 * MiB, stall: 2 },
    conns: [8],
    ideal: (s, c) => s.size / ((c - 1) * s.q.cap),
  },
];

// ───────────── app + CDP ─────────────

let app = null;
function launch() {
  const out = fs.openSync(path.join(common.WORK, 'app_bench.log'), 'a');
  app = spawn(EXE, [], {
    env: {
      ...process.env,
      FOURRT_DATA_DIR: DATA,
      WEBVIEW2_USER_DATA_FOLDER: WV2,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: `--remote-debugging-port=${CDP_PORT}`,
    },
    stdio: ['ignore', out, out],
  });
}

async function waitFor(fn, timeout, every, what) {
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

class Page {
  constructor(target) {
    this.target = target;
    this.id = 0;
    this.pending = new Map();
  }
  async open() {
    this.ws = new WebSocket(this.target.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      this.ws.onopen = res;
      this.ws.onerror = () => rej(new Error('ws error'));
    });
    this.ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) {
        this.pending.get(m.id)(m);
        this.pending.delete(m.id);
      }
    };
    return this;
  }
  async eval(expression) {
    const id = ++this.id;
    const m = await new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
    });
    if (m.error) throw new Error(JSON.stringify(m.error));
    if (m.result.exceptionDetails) throw new Error(m.result.exceptionDetails.exception?.value || m.result.exceptionDetails.text);
    return m.result.result.value;
  }
  invoke(cmd, args) {
    return this.eval(`window.__TAURI__.core.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args || {})})`);
  }
}

// ───────────── measuring ─────────────

const hashes = new Map();
function hashFor(size) {
  if (!hashes.has(size)) hashes.set(size, expectedHash(size));
  return hashes.get(size);
}
function fileHash(p) {
  const crypto = require('crypto');
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(p, 'r');
  const buf = Buffer.allocUnsafe(8 * MiB);
  let n;
  while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  fs.closeSync(fd);
  return h.digest('hex');
}
function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
const base = `http://127.0.0.1:${HTTP_PORT}`;
let runSeq = 0;
function urlFor(s, name) {
  const run = `r${++runSeq}`;
  const q = new URLSearchParams({ size: String(s.size), run, ...Object.fromEntries(Object.entries(s.q).map(([k, v]) => [k, String(v)])) });
  return { run, url: `${base}/${name}?${q}` };
}

/** One download through 4RT. Returns seconds and what the server saw. */
async function runApp(main, s, conns) {
  const { run, url } = urlFor(s, `${s.key}-${conns}.bin`);
  const t0 = now();
  const item = await main.invoke('add_download', { request: { url, connections: conns } });
  let done = null;
  let note = null; // the row's live status, e.g. "Finishing the file…" while Windows holds the part file
  for (;;) {
    const st = await main.invoke('get_state');
    const d = st.downloads.find((x) => x.id === item.id);
    if (d && d.note && !note) note = { text: d.note, at: now() - t0 };
    if (d && (d.status === 'completed' || d.status === 'failed')) {
      done = d;
      break;
    }
    if (now() - t0 > 180000) {
      done = d;
      break;
    }
    await sleep(20);
  }
  const t1 = now();
  const server = await (await fetch(`${base}/stats?run=${run}`)).json();
  const ok = done && done.status === 'completed' && fileHash(done.save_path) === hashFor(s.size);
  const t2 = now();
  await main.invoke('remove_download', { id: item.id, deleteFile: true });
  // The app has just deleted its own file: until Windows lets go of it (a scanner may hold a
  // freshly written 512 MiB file for a moment) removing it again can fail with EPERM/EBUSY.
  for (const f of fs.readdirSync(DL)) fs.rmSync(path.join(DL, f), { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  const t3 = now();
  if (SETTLE_MS) await sleep(SETTLE_MS);
  return {
    // Absolute times (epoch ms) so a run can be lined up with a Windows performance-counter log.
    at: { add: t0, lastByte: server && server.lastByte, done: t1, hashed: t2, cleaned: t3 },
    secs: (t1 - t0) / 1000,
    ok,
    status: done && done.status,
    error: done && done.error,
    toFirstRequest: server ? (server.firstRequest - t0) / 1000 : null,
    toFirstData: server ? (server.firstData - t0) / 1000 : null,
    afterLastByte: server ? (t1 - server.lastByte) / 1000 : null,
    note: note && note.text,
    noteAt: note && note.at / 1000,
    requests: server && server.requests,
    sockets: server && server.sockets,
  };
}

function runCurl(s) {
  const { url } = urlFor(s, 'curl.bin');
  const out = path.join(DL, 'curl.bin');
  const t0 = now();
  const r = spawnSync('curl.exe', ['-s', '-o', out, url]);
  const secs = (now() - t0) / 1000;
  const ok = r.status === 0 && fileHash(out) === hashFor(s.size);
  fs.rmSync(out, { force: true, maxRetries: 20, retryDelay: 250 });
  return { secs, ok };
}

const mbps = (bytes, secs) => bytes / MiB / secs;

(async () => {
  const wanted = process.argv.slice(2);
  const scenarios = wanted.length ? SCENARIOS.filter((s) => wanted.includes(s.key)) : SCENARIOS.filter((s) => !s.optIn);
  if (!scenarios.length) {
    console.error(`Unknown scenario. Choose from: ${SCENARIOS.map((s) => s.key).join(', ')}`);
    process.exit(2);
  }

  for (const d of [DATA, DL, WV2]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  for (const d of [DATA, DL, WV2]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(
    path.join(DATA, 'settings.json'),
    JSON.stringify(
      {
        download_dir: DL,
        max_connections: 8,
        max_concurrent_downloads: 1,
        speed_limit_kbps: 0,
        auto_categorize: false,
        auto_retries: 0,
        show_start_dialog: false,
        show_progress_window: false,
        show_complete_dialog: false,
        notify_on_complete: false,
        theme: 'dark',
        bridge_port: 17890,
        layout: 1,
      },
      null,
      2
    )
  );

  const server = spawn(process.execPath, [path.join(__dirname, 'server.js'), String(HTTP_PORT)], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((res) => server.stdout.once('data', res));

  launch();
  const results = [];
  try {
    const mainTarget = await waitFor(
      async () => (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()).find((t) => t.type === 'page' && t.webSocketDebuggerUrl && !/popup\.html/.test(t.url)),
      40000, 300, 'main window'
    );
    const main = await new Page(mainTarget).open();
    await waitFor(async () => (await main.eval('typeof window.RT !== "undefined" && !!window.__TAURI__')) === true, 30000, 200, 'main UI');

    console.log(`4RT build: ${EXE}`);
    console.log(`${RUNS} run(s) per case, median shown\n`);
    // Warm-up (first connection, first file in the folder).
    await runApp(main, { key: 'warmup', size: 4 * MiB, q: {} }, 8);

    for (const s of scenarios) {
      console.log(`== ${s.key}: ${s.title} (${s.size / MiB} MiB)`);
      if (s.curl) {
        const rs = [];
        for (let i = 0; i < RUNS; i++) rs.push(runCurl(s));
        const secs = median(rs.map((r) => r.secs));
        console.log(`   curl, 1 connection     ${secs.toFixed(2).padStart(6)} s  ${mbps(s.size, secs).toFixed(0).padStart(5)} MB/s${rs.every((r) => r.ok) ? '' : '  (FILE WRONG)'}`);
        results.push({ scenario: s.key, client: 'curl', conns: 1, secs, mbps: mbps(s.size, secs) });
      }
      for (const c of s.conns.filter((n) => !ONLY_CONNS || ONLY_CONNS.includes(n))) {
        const rs = [];
        for (let i = 0; i < RUNS; i++) rs.push(await runApp(main, s, c));
        const okRuns = rs.filter((r) => r.ok);
        const secs = median(rs.map((r) => r.secs));
        const ideal = s.ideal ? s.ideal(s, c) : null;
        const pick = rs.find((r) => r.secs === secs) || rs[0];
        console.log(
          `   4RT, ${String(c).padStart(2)} connections   ${secs.toFixed(2).padStart(6)} s  ${mbps(s.size, secs).toFixed(0).padStart(5)} MB/s` +
            (ideal ? `   ideal ${ideal.toFixed(2)} s → ${((ideal / secs) * 100).toFixed(0)}% of ideal` : '') +
            `   [first request +${pick.toFirstRequest?.toFixed(2)} s, first data +${pick.toFirstData?.toFixed(2)} s, ${pick.requests} requests, ${pick.sockets} connections, done +${pick.afterLastByte?.toFixed(2)} s after the last byte]` +
            (okRuns.length === rs.length ? '' : `  ${rs.length - okRuns.length} run(s) FAILED: ${rs.filter((r) => !r.ok).map((r) => r.error || r.status).join('; ')}`) +
            (RUNS > 1 ? `   runs: ${rs.map((r) => r.secs.toFixed(2)).join(', ')}` : '') +
            (rs.some((r) => r.note) ? `   note "${rs.find((r) => r.note).note}" in ${rs.filter((r) => r.note).length} of ${rs.length} runs` : '')
        );
        results.push({ scenario: s.key, client: '4rt', conns: c, secs, mbps: mbps(s.size, secs), ideal, runs: rs });
      }
      console.log('');
    }
  } finally {
    try {
      app.kill();
    } catch {
      /* gone */
    }
    server.kill();
    await sleep(800);
    for (const d of [DATA, DL, WV2]) {
      try {
        fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 });
      } catch (e) {
        console.log(`  (could not delete ${d}: ${e.code})`);
      }
    }
  }
  if (process.env.BENCH_OUT) fs.writeFileSync(process.env.BENCH_OUT, JSON.stringify(results, null, 2));
  process.exit(0);
})().catch((e) => {
  console.error(e);
  try {
    app && app.kill();
  } catch {
    /* gone */
  }
  process.exit(1);
});
