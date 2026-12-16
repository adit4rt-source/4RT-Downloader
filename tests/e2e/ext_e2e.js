// End-to-end run of the browser extension's service worker (background.js), page script (links.js)
// and the real 4RT executable. The worker runs unchanged inside a vm sandbox that provides a fake
// `chrome` API; its fetch() really talks to the app's loopback bridge, with the Origin header a
// chrome-extension page would send. The window of the app is inspected over CDP.
// Isolated profile + loopback seeder + local web server: nothing touches the user's data or the internet.
const fs = require('fs');
const path = require('path');
const http = require('http');
const vm = require('vm');
const crypto = require('crypto');
const { spawn, execSync } = require('child_process');

const common = require('./common');
const ROOT = common.WORK;
const EXE = common.appExe();
const EXT = common.extDir();
const TEST_EXE = common.testExe();
const DATA = path.join(ROOT, 'x_data');
const DL = path.join(ROOT, 'x_dl');
const WV2 = path.join(ROOT, 'x_wv2');
const SRC = path.join(ROOT, 'x_src');
const TOR = path.join(ROOT, 'x_torrents');
const CDP_PORT = 9335;
const HTTP_PORT = 18092;
const BASE = `http://127.0.0.1:${HTTP_PORT}`;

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

// ───────────── app process + CDP (same approach as ui_e2e.js) ─────────────
let app = null;
let ws = null;
let msgId = 0;
const pending = new Map();
const consoleProblems = [];
let peerList = '';

function launch() {
  const out = fs.openSync(path.join(ROOT, 'app_ext.log'), 'a');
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
function killApp() {
  if (app) {
    try {
      execSync(`taskkill /F /T /PID ${app.pid}`, { stdio: 'ignore' });
    } catch {}
  }
  if (ws) try { ws.close(); } catch {}
  ws = null;
}

// ───────────── seeder (for the Pack torrent) ─────────────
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

const dom = {
  text: (sel) => evalJs(`(document.querySelector(${JSON.stringify(sel)}) || {}).textContent || ''`),
  value: (sel) => evalJs(`(document.querySelector(${JSON.stringify(sel)}) || {}).value || ''`),
  visible: (sel) => evalJs(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return !!e && !e.hidden && e.getClientRects().length > 0; })()`),
  click: (sel) => evalJs(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) throw new Error('no element ${sel.replace(/'/g, '')}'); e.click(); return true; })()`),
  count: (sel) => evalJs(`document.querySelectorAll(${JSON.stringify(sel)}).length`),
  addTab: () => evalJs('(document.querySelector("[data-add-tab].active") || {dataset:{}}).dataset.addTab || ""'),
  rows: () => evalJs(`[...document.querySelectorAll('#download-list .row')].map((r) => ({ name: r.querySelector('.row-name')?.textContent, status: r.dataset.status }))`),
};
const closeAdd = () => evalJs('RT.closeModal("modal-add"); true');
const dialogOpen = () => dom.visible('#modal-add');

// ───────────── the extension, run in a sandbox ─────────────
const EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';
const BRIDGE_RE = /^http:\/\/127\.0\.0\.1:(1789\d)\//;

function makeWorker(state) {
  const handlers = { message: [], created: [], responseStarted: [], menuClick: [], installed: [], tabRemoved: [], tabUpdated: [], command: [] };
  const area = (name) => ({
    async get(keys) {
      const s = state.store[name];
      if (keys == null) return JSON.parse(JSON.stringify(s));
      const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      const out = {};
      for (const k of list) if (k in s) out[k] = JSON.parse(JSON.stringify(s[k]));
      return out;
    },
    async set(obj) {
      Object.assign(state.store[name], JSON.parse(JSON.stringify(obj)));
    },
  });
  const chrome = {
    runtime: {
      id: EXT_ID,
      onMessage: { addListener: (f) => handlers.message.push(f) },
      onInstalled: { addListener: (f) => handlers.installed.push(f) },
    },
    storage: { local: area('local'), session: area('session'), onChanged: { addListener() {} } },
    contextMenus: {
      removeAll: (cb) => {
        state.menus.length = 0;
        if (cb) cb();
      },
      create: (p) => state.menus.push(p),
      onClicked: { addListener: (f) => handlers.menuClick.push(f) },
    },
    downloads: {
      onCreated: { addListener: (f) => handlers.created.push(f) },
      cancel: async (id) => void state.cancelled.push(id),
      erase: async (q) => void state.erased.push(q.id),
    },
    webRequest: { onResponseStarted: { addListener: (f) => handlers.responseStarted.push(f) } },
    tabs: {
      onRemoved: { addListener: (f) => handlers.tabRemoved.push(f) },
      onUpdated: { addListener: (f) => handlers.tabUpdated.push(f) },
      query: async () => (state.activeTab ? [state.activeTab] : []),
    },
    commands: { onCommand: { addListener: (f) => handlers.command.push(f) } },
    action: {
      setBadgeText: async (o) => void state.badge.push({ ...o }),
      setBadgeBackgroundColor: async () => {},
    },
    cookies: {
      getAll: async ({ url }) => {
        state.cookieAsked.push(url);
        return state.cookies;
      },
    },
    scripting: { executeScript: async ({ func, args }) => [{ result: func(...(args || [])) }] },
  };
  const fakeFetch = (url, opts = {}) => {
    if (BRIDGE_RE.test(url)) {
      if (state.offline) return Promise.reject(new TypeError('fetch failed'));
      const headers = new Headers(opts.headers || {});
      headers.set('Origin', `chrome-extension://${EXT_ID}`);
      return fetch(url, { ...opts, headers });
    }
    return fetch(url, opts);
  };
  const sandbox = {
    chrome,
    console,
    URL,
    AbortSignal,
    btoa,
    setTimeout,
    clearTimeout,
    navigator: { userAgent: 'FakeBrowser/1.0 (ext-test)' },
    fetch: fakeFetch,
    document: { querySelectorAll: () => state.page.anchors },
    window: { getSelection: () => state.page.selection },
  };
  const ctx = vm.createContext(sandbox);
  sandbox.importScripts = (...files) => files.forEach((n) => vm.runInContext(fs.readFileSync(path.join(EXT, n), 'utf8'), ctx, { filename: n }));
  vm.runInContext(fs.readFileSync(path.join(EXT, 'background.js'), 'utf8'), ctx, { filename: 'background.js' });

  const send = (msg, sender = {}) =>
    new Promise((resolve) => {
      let async = false;
      for (const h of handlers.message) if (h(msg, sender, (x) => resolve(x)) === true) async = true;
      if (!async) resolve(undefined);
    });
  return { handlers, send, ctx, sandbox };
}

function freshState() {
  return {
    store: { local: {}, session: {} },
    menus: [],
    cancelled: [],
    erased: [],
    badge: [],
    cookies: [],
    cookieAsked: [],
    offline: false,
    page: { anchors: [], selection: null },
    activeTab: null,
  };
}

// ───────────── links.js (magnet clicks) in a sandbox ─────────────
async function runLinks({ magnets = true, respond }) {
  const src = fs.readFileSync(path.join(EXT, 'links.js'), 'utf8');
  const listeners = [];
  const sent = [];
  const location = { href: 'https://site.test/page' };
  const sandbox = {
    window: {},
    location,
    document: { addEventListener: (type, fn, capture) => listeners.push({ type, fn, capture }) },
    chrome: {
      runtime: {
        id: EXT_ID,
        lastError: undefined,
        sendMessage: (msg, cb) => {
          sent.push(msg);
          cb(respond(msg));
        },
      },
      storage: { local: { get: async () => ({ magnets }) }, onChanged: { addListener() {} } },
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox, { filename: 'links.js' });
  await sleep(30);
  const click = (href, over = {}) => {
    const anchor = { href, getAttribute: () => href };
    const ev = Object.assign(
      {
        defaultPrevented: false, button: 0, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false,
        target: { closest: () => anchor },
        prevented: false,
        preventDefault() { this.prevented = true; },
        stopPropagation() {},
      },
      over
    );
    for (const l of listeners) if (l.type === 'click') l.fn(ev);
    return ev;
  };
  return { listeners, sent, location, click };
}

(async () => {
  setTimeout(() => {
    console.error('\nWATCHDOG: run took too long, aborting');
    killApp();
    killSeeders();
    process.exit(3);
  }, 9 * 60 * 1000).unref();
  if (!fs.existsSync(path.join(EXT, 'background.js'))) throw new Error(`no extension found in ${EXT} (set FOURRT_EXT_DIR)`);
  for (const d of [DATA, DL, WV2, SRC, TOR]) fs.rmSync(d, { recursive: true, force: true });
  for (const d of [DATA, DL, WV2, SRC, TOR]) fs.mkdirSync(d, { recursive: true });
  fs.rmSync(path.join(ROOT, 'app_ext.log'), { force: true });

  const pack = path.join(SRC, 'Pack');
  fs.mkdirSync(path.join(pack, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(pack, 'a.bin'), noise(600_000, 21));
  fs.writeFileSync(path.join(pack, 'sub', 'b.bin'), noise(250_000, 22));
  fs.writeFileSync(path.join(pack, 'c.txt'), 'hello from pack');
  fs.writeFileSync(path.join(pack, 'd.dat'), noise(100_000, 23));
  const secretBuf = noise(900_000, 31);
  const interceptBuf = noise(700_000, 32);
  const ctxBuf = noise(500_000, 33);

  const seeder = await startSeeder('pack', pack, pack);
  peerList = seeder.addr;
  const torrentBytes = fs.readFileSync(seeder.torrent);

  fs.writeFileSync(
    path.join(DATA, 'settings.json'),
    JSON.stringify({ show_start_dialog: false, show_progress_window: false, show_complete_dialog: false, auto_categorize: false, download_dir: DL, max_connections: 4, max_concurrent_downloads: 5, speed_limit_kbps: 0, theme: 'dark', bridge_port: 17890, auto_retries: 0 }, null, 2)
  );

  // a small web server: a file that needs a login cookie, plain files, a slow file, a .torrent
  const seen = [];
  function serveBuf(req, res, buf, type = 'application/octet-stream') {
    const total = buf.length;
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d+)-(\d*)/.exec(range);
      const s = Number(m[1]);
      const e = m[2] ? Number(m[2]) : total - 1;
      res.writeHead(206, { 'content-type': type, 'content-range': `bytes ${s}-${e}/${total}`, 'content-length': e - s + 1, 'accept-ranges': 'bytes' });
      return req.method === 'HEAD' ? res.end() : res.end(buf.subarray(s, e + 1));
    }
    res.writeHead(200, { 'content-type': type, 'content-length': total, 'accept-ranges': 'bytes' });
    return req.method === 'HEAD' ? res.end() : res.end(buf);
  }
  const web = http.createServer((req, res) => {
    const p = new URL(req.url, BASE).pathname;
    seen.push({ path: p, method: req.method, headers: req.headers });
    if (p === '/secret.bin') {
      if (req.headers.cookie !== 'sid=abc123') {
        res.writeHead(403);
        return res.end('login needed');
      }
      return serveBuf(req, res, secretBuf);
    }
    if (p === '/intercepted.bin') return serveBuf(req, res, interceptBuf);
    if (p === '/ctx.bin') return serveBuf(req, res, ctxBuf);
    if (p === '/pack.torrent') return serveBuf(req, res, torrentBytes, 'application/x-bittorrent');
    if (p === '/login.torrent') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<html><body>please log in first</body></html>');
    }
    if (p === '/slow.bin') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': 4_000_000 });
      if (req.method === 'HEAD') return res.end();
      let sent = 0;
      const t = setInterval(() => {
        if (res.destroyed || sent >= 4_000_000) {
          clearInterval(t);
          return res.destroyed ? undefined : res.end();
        }
        res.write(Buffer.alloc(20_000, 7));
        sent += 20_000;
      }, 100);
      res.on('close', () => clearInterval(t));
      return undefined;
    }
    res.writeHead(404);
    return res.end('nope');
  });
  await new Promise((r) => web.listen(HTTP_PORT, '127.0.0.1', r));

  try {
    launch();
    await connect();
    const snapshot = () => invoke('get_state');
    const itemByName = async (name) => (await snapshot()).downloads.find((d) => d.filename === name);
    const state = freshState();
    let worker = makeWorker(state);

    // ───────────── 1. connection ─────────────
    section('1. the extension finds the app');
    const appPort = (await snapshot()).bridge_port;
    const pong = await worker.send({ type: 'ping' });
    check('ping answers with the port, version and bridge level of this app', pong && pong.ok === true && pong.port === appPort && pong.bridge >= 3 && /^\d+\.\d+\.\d+/.test(pong.version), { pong, appPort });
    check('ping also tells the theme of the app, and the extension keeps it for when the app is off', pong.theme === 'dark' && state.store.local.theme === 'dark', { theme: pong.theme, stored: state.store.local.theme });
    check('the port is remembered', state.store.local.port === appPort, state.store.local);
    check('context menus were registered on install', await (async () => {
      for (const f of worker.handlers.installed) f({ reason: 'install' });
      await sleep(30);
      const ids = state.menus.map((m) => m.id).sort();
      return JSON.stringify(ids) === JSON.stringify(['4rt-download', '4rt-open-options', '4rt-page-links', '4rt-selection']);
    })(), state.menus.map((m) => m.id));

    // ───────────── 2. a file that needs the browser's login ─────────────
    section('2. cookie, referer and user agent are passed on');
    const noLogin = await fetch(`${BASE}/secret.bin`);
    check('(the test server really refuses a visitor without the cookie)', noLogin.status === 403, noLogin.status);
    state.cookies = [{ name: 'sid', value: 'abc123' }];
    const pageUrl = `${BASE}/library/page.html`;
    const added = await worker.send({ type: 'download', url: `${BASE}/secret.bin`, referer: pageUrl });
    check('the app accepted the download', added && added.ok === true && added.filename === 'secret.bin', added);
    check('the browser was asked for the cookies of that address', state.cookieAsked.includes(`${BASE}/secret.bin`), state.cookieAsked);
    await waitFor(async () => (await itemByName('secret.bin'))?.status === 'completed', 30000, 200, 'secret.bin completed');
    check('file arrived byte-identical (so the cookie was used)', fs.existsSync(path.join(DL, 'secret.bin')) && sha256(fs.readFileSync(path.join(DL, 'secret.bin'))) === sha256(secretBuf));
    const gets = seen.filter((s) => s.path === '/secret.bin' && s.headers.cookie === 'sid=abc123');
    check('the server saw the referer and the browser user agent', gets.length > 0 && gets.every((g) => g.headers.referer === pageUrl && /FakeBrowser/.test(g.headers['user-agent'] || '')), gets.map((g) => [g.headers.referer, g.headers['user-agent']]));
    await sleep(1200); // let the state file be written
    const saved = JSON.parse(fs.readFileSync(path.join(DATA, 'downloads.json'), 'utf8'));
    const savedItem = (saved.downloads || saved).find((d) => d.filename === 'secret.bin');
    const savedKeys = Object.keys((savedItem && savedItem.headers) || {}).map((k) => k.toLowerCase());
    check('the login is not kept on disk once the download is complete', savedItem && !savedKeys.includes('cookie') && !savedKeys.includes('authorization'), savedKeys);

    // ───────────── 3. duplicates ─────────────
    section('3. a link that is already in the list');
    const slow = await worker.send({ type: 'download', url: `${BASE}/slow.bin`, referer: pageUrl });
    check('first add of the slow file works', slow && slow.ok === true, slow);
    const dup = await worker.send({ type: 'download', url: `${BASE}/slow.bin`, referer: pageUrl });
    check('the second one is reported as a duplicate, not as an error', dup && dup.ok === false && dup.duplicate === true, dup);
    state.badge.length = 0;
    for (const f of worker.handlers.menuClick) await f({ menuItemId: '4rt-download', linkUrl: `${BASE}/slow.bin` }, { id: 5, url: pageUrl });
    await sleep(80);
    check('the toolbar icon flashes DUP for it', state.badge.some((b) => b.text === 'DUP' && b.tabId === 5), state.badge);
    if (slow && slow.id) await invoke('remove_download', { id: slow.id, deleteFile: true });

    // ───────────── 4. browser downloads taken over ─────────────
    section('4. taking over a browser download');
    state.store.local.intercept = true;
    const cr = (over) => ({ id: 41, url: `${BASE}/intercepted.bin`, finalUrl: `${BASE}/intercepted.bin`, filename: 'C:\\Users\\x\\Downloads\\intercepted.bin', referrer: pageUrl, mime: 'application/octet-stream', ...over });
    for (const f of worker.handlers.created) await f(cr({}));
    await waitFor(async () => (await itemByName('intercepted.bin')), 8000, 150, 'intercepted.bin added');
    check('the browser download was cancelled and erased after 4RT took it', state.cancelled.includes(41) && state.erased.includes(41), [state.cancelled, state.erased]);
    await waitFor(async () => (await itemByName('intercepted.bin'))?.status === 'completed', 30000, 200, 'intercepted.bin completed');
    check('intercepted file is byte-identical', sha256(fs.readFileSync(path.join(DL, 'intercepted.bin'))) === sha256(interceptBuf));

    state.cancelled.length = 0;
    for (const f of worker.handlers.created) await f(cr({ id: 42, byExtensionId: 'someotherextension' }));
    check('downloads started by another extension are left alone', state.cancelled.length === 0, state.cancelled);

    state.store.local.intercept = false;
    for (const f of worker.handlers.created) await f(cr({ id: 43, url: `${BASE}/ctx.bin`, finalUrl: `${BASE}/ctx.bin` }));
    check('with the switch off nothing is taken over', state.cancelled.length === 0 && !(await itemByName('ctx.bin')), state.cancelled);

    state.store.local.intercept = true;
    state.offline = true;
    for (const f of worker.handlers.created) await f(cr({ id: 44, url: `${BASE}/ctx.bin`, finalUrl: `${BASE}/ctx.bin` }));
    check('with 4RT unreachable the browser keeps its own download', state.cancelled.length === 0, state.cancelled);
    const off = await worker.send({ type: 'download', url: `${BASE}/ctx.bin` });
    check('and the popup/page are told that the app is not running', off && off.ok === false && off.offline === true && /not running/i.test(off.error), off);
    const offPing = await worker.send({ type: 'ping' });
    check('ping reports offline', offPing && offPing.ok === false && offPing.port === null, offPing);
    state.offline = false;
    state.store.local.intercept = false;

    // ───────────── 4b. rules for what is taken over ─────────────
    section('4b. rules: file types, size and sites');
    const rulesCtx = vm.createContext({ console, URL });
    for (const f of ['sites.js', 'shared.js']) vm.runInContext(fs.readFileSync(path.join(EXT, f), 'utf8'), rulesCtx, { filename: f });
    const R = rulesCtx.FourRT;
    const take = (settings, dl) => R.shouldTakeOver({ intercept: true, ...settings }, { url: 'https://dl.example.com/files/setup.zip', referrer: 'https://www.example.com/get', filename: 'setup.zip', totalBytes: 50 * 1048576, ...dl });
    check('rules: the switch off takes nothing, the defaults take everything', R.shouldTakeOver({ intercept: false }, { url: 'https://a.test/x.zip' }) === false && take({}, {}) === true);
    check('rules: "only these types" keeps the others in the browser', take({ typeMode: 'only', types: 'ZIP, .rar' }, {}) === true && take({ typeMode: 'only', types: 'rar, iso' }, {}) === false && take({ typeMode: 'only', types: 'rar' }, { filename: 'a.RAR', url: 'https://a.test/dl?id=1' }) === true);
    check('rules: "everything except" leaves the listed types', take({ typeMode: 'except', types: 'zip' }, {}) === false && take({ typeMode: 'except', types: 'pdf' }, {}) === true);
    check('rules: an empty type list means no rule', take({ typeMode: 'only', types: '' }, {}) === true && take({ typeMode: 'except', types: ' , ' }, {}) === true);
    check('rules: small files stay with the browser, an unknown size is taken over', take({ minSizeMB: 100 }, {}) === false && take({ minSizeMB: 10 }, {}) === true && take({ minSizeMB: 100 }, { totalBytes: -1 }) === true && take({ minSizeMB: 100 }, { totalBytes: 0 }) === true);
    check('rules: excluded sites (also sub-domains, also by referrer) are left alone', take({ excludeSites: 'example.com' }, {}) === false && take({ excludeSites: 'https://www.other.org/, *.example.com' }, {}) === false && take({ excludeSites: 'other.org' }, {}) === true && take({ excludeSites: 'example.com' }, { url: 'https://cdn.net/x.zip', referrer: 'https://app.example.com/' }) === false && take({ excludeSites: 'ample.com' }, {}) === true);
    check('rules: a .torrent file is taken over whatever the type and size rules say, but not from an excluded site', take({ typeMode: 'only', types: 'zip', minSizeMB: 500 }, { url: 'https://a.test/x.torrent', filename: 'x.torrent', totalBytes: 9000 }) === true && take({ excludeSites: 'a.test' }, { url: 'https://a.test/x.torrent' }) === false);
    check('rules: bad stored values are repaired', R.normalizeSettings({ typeMode: 'bogus', minSizeMB: -5, magnets: undefined }).typeMode === 'all' && R.normalizeSettings({ minSizeMB: 'abc' }).minSizeMB === 0 && R.normalizeSettings(null).magnets === true);

    // the popup and the options page: every colour variable they use is one the theme sets, every id they look up exists
    const extFile = (n) => fs.readFileSync(path.join(EXT, n), 'utf8');
    const themeVars = new Set([...extFile('themes.js').matchAll(/'(--[a-z0-9-]+)'/g)].map((m) => m[1]));
    const usedVars = new Set();
    for (const f of ['ui.css', 'popup.html', 'options.html']) for (const m of extFile(f).matchAll(/var\((--[a-z0-9-]+)/g)) usedVars.add(m[1]);
    const unthemed = [...usedVars].filter((v) => !themeVars.has(v));
    check('popup/options only use colour variables that every theme sets', themeVars.size >= 15 && unthemed.length === 0, unthemed);
    for (const [page, script] of [['popup.html', 'popup.js'], ['options.html', 'options.js']]) {
      const html = extFile(page);
      const have = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
      const wanted = new Set([...extFile(script).matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]));
      for (const m of extFile(script).matchAll(/\$\(`([a-z-]+)-\$\{/g)) for (const t of ['page', 'downloads']) wanted.add(`${m[1]}-${t}`);
      const missing = [...wanted].filter((id) => !have.has(id));
      check(`${script} only looks up elements that ${page} has`, wanted.size > 5 && missing.length === 0, missing);
    }
    const ids = [...extFile('manifest.json').matchAll(/"(?:page|service_worker|default_popup)":\s*"([^"]+)"/g)].map((m) => m[1]);
    check('the files named in the manifest exist', ids.length >= 3 && ids.every((f) => fs.existsSync(path.join(EXT, f))), ids);

    // the same rules, through the real "download started" handler
    state.store.local.intercept = true;
    state.cancelled.length = 0;
    const ruleCases = [
      ['file type not on the list', { typeMode: 'only', types: 'zip' }],
      ['a listed type that is excluded', { typeMode: 'except', types: 'bin' }],
      ['smaller than the minimum', { minSizeMB: 5 }],
      ['from an excluded site', { excludeSites: '127.0.0.1' }],
    ];
    for (const [label, rule] of ruleCases) {
      Object.assign(state.store.local, { typeMode: 'all', types: '', minSizeMB: 0, excludeSites: '' }, rule);
      for (const f of worker.handlers.created) await f(cr({ id: 60, url: `${BASE}/ctx.bin`, finalUrl: `${BASE}/ctx.bin`, totalBytes: 500000 }));
      check(`the browser keeps the download: ${label}`, state.cancelled.length === 0 && !(await itemByName('ctx.bin')), state.cancelled);
    }
    Object.assign(state.store.local, { intercept: false, typeMode: 'all', types: '', minSizeMB: 0, excludeSites: '' });

    // ───────────── 4c. the list and the controls in the popup ─────────────
    section('4c. download list and pause / resume from the popup');
    const big = await worker.send({ type: 'download', url: `${BASE}/slow.bin?list=1`, referer: pageUrl });
    check('a slow download is added for the list test', big && big.ok === true, big);
    const listing = await worker.send({ type: 'downloads' });
    const row = listing.items && listing.items.find((d) => d.id === big.id);
    check('the app lists its downloads for the extension', listing.ok === true && row && row.filename === 'slow.bin' && listing.total >= 3 && listing.active >= 1, listing);
    check('the list has what the popup shows (status, size, done, speed) and no addresses or paths', row && ['status', 'total', 'done', 'speed', 'eta', 'torrent', 'media', 'error'].every((k) => k in row) && !/127\.0\.0\.1|save_path|\\Users|Downloads|cookie/i.test(JSON.stringify(listing).replace(new RegExp(`:${HTTP_PORT}`, 'g'), '')), JSON.stringify(row));
    check('active downloads come first', listing.items[0].status !== 'completed', listing.items.map((d) => d.status));
    const ctl = (action, id) => worker.send({ type: 'control', action, id });
    check('pause works', (await ctl('pause', big.id)).ok === true);
    await waitFor(async () => (await itemByName('slow.bin'))?.status === 'paused', 8000, 100, 'slow.bin paused');
    check('the list shows it as paused', (await worker.send({ type: 'downloads' })).items.find((d) => d.id === big.id).status === 'paused');
    check('resume works', (await ctl('resume', big.id)).ok === true);
    await waitFor(async () => ['downloading', 'probing', 'queued'].includes((await itemByName('slow.bin'))?.status), 8000, 100, 'slow.bin running again');
    check('pause all and resume all work without an id', (await ctl('pause_all')).ok === true && (await waitFor(async () => (await itemByName('slow.bin'))?.status === 'paused', 8000, 100, 'paused by pause_all'), true) && (await ctl('resume_all')).ok === true);
    const badOpen = await ctl('open', big.id);
    check('opening an unfinished file is refused with a reason', badOpen.ok === false && /not finished|not on disk/i.test(badOpen.error), badOpen);
    const badId = await ctl('reveal', 'nope');
    check('an unknown download is reported', badId.ok === false && /not found/i.test(badId.error), badId);
    check('an unknown action is reported', (await ctl('format-c', big.id)).ok === false && (await ctl('pause', '')).ok === false);
    const badPause = await ctl('pause', 'nope');
    check('pausing or resuming a download that is not in the list is an error too', badPause.ok === false && /not found/i.test(badPause.error) && (await ctl('resume', 'nope')).ok === false, badPause);
    const shown = await ctl('show');
    check('"show" brings the 4RT window forward', shown.ok === true, shown);
    await invoke('remove_download', { id: big.id, deleteFile: true });

    // ───────────── 4d. keyboard shortcuts ─────────────
    section('4d. keyboard shortcuts');
    state.badge.length = 0;
    for (const f of worker.handlers.command) await f('toggle-intercept');
    check('the shortcut turns "take over downloads" on and says so on the icon', state.store.local.intercept === true && state.badge.some((b) => b.text === 'ON'), [state.store.local.intercept, state.badge]);
    for (const f of worker.handlers.command) await f('toggle-intercept');
    check('and off again', state.store.local.intercept === false && state.badge.some((b) => b.text === 'OFF'), state.badge);
    await closeAdd();
    state.activeTab = { id: 9, url: `${BASE}/library/page.html` };
    for (const f of worker.handlers.command) await f('send-page');
    await waitFor(() => dialogOpen(), 8000, 150, 'add dialog from the send-page shortcut');
    check('"send this page" opens an ordinary page in the Add window', await dialogOpen());
    await closeAdd();
    state.activeTab = { id: 9, url: 'chrome://extensions' };
    state.badge.length = 0;
    for (const f of worker.handlers.command) await f('send-page');
    check('and does nothing but flash an error for a browser page', state.badge.some((b) => b.text === '!'), state.badge);
    state.activeTab = null;

    // ───────────── 5. .torrent file from the browser ─────────────
    section('5. a .torrent file is fetched by the browser and opened in the Add window');
    await closeAdd();
    state.badge.length = 0;
    for (const f of worker.handlers.menuClick) await f({ menuItemId: '4rt-download', linkUrl: `${BASE}/pack.torrent` }, { id: 6, url: pageUrl });
    await waitFor(() => dialogOpen(), 8000, 150, 'add dialog from .torrent');
    check('the Add window opened on the Torrent tab', (await dom.addTab()) === 'torrent', await dom.addTab());
    await waitFor(async () => (await dom.count('#torrent-files .tf-row')) === 4, 15000, 200, 'file list of the .torrent');
    check('the file list of the torrent is shown (no peers needed)', /Pack/.test(await dom.text('#torrent-name')) && (await dom.count('#torrent-files .tf-row')) === 4);
    check('the picked file name is the one from the link', /pack\.torrent/.test(await dom.text('#torrent-picked-name')), await dom.text('#torrent-picked-name'));
    check('the toolbar icon confirms with a tick', state.badge.some((b) => b.text === '✓' && b.tabId === 6), state.badge);
    await dom.click('#add-submit-btn');
    await waitFor(async () => (await itemByName('Pack'))?.status === 'completed', 60000, 250, 'Pack completed');
    check('the torrent downloads completely and correctly from the seeder', sha256(fs.readFileSync(path.join(DL, 'Pack', 'a.bin'))) === sha256(fs.readFileSync(path.join(pack, 'a.bin'))) && fs.existsSync(path.join(DL, 'Pack', 'sub', 'b.bin')));

    // a "download" the browser started for a .torrent file
    await closeAdd();
    state.store.local.intercept = true;
    state.cancelled.length = 0;
    for (const f of worker.handlers.created) await f(cr({ id: 45, url: `${BASE}/pack.torrent`, finalUrl: `${BASE}/pack.torrent`, mime: 'application/x-bittorrent' }));
    await waitFor(() => dialogOpen(), 8000, 150, 'dialog from intercepted .torrent');
    check('an intercepted .torrent download opens the Torrent tab and is cancelled in the browser', (await dom.addTab()) === 'torrent' && state.cancelled.includes(45), [await dom.addTab(), state.cancelled]);
    state.store.local.intercept = false;

    // a link that claims to be a .torrent but is a login page
    await closeAdd();
    for (const f of worker.handlers.menuClick) await f({ menuItemId: '4rt-download', linkUrl: `${BASE}/login.torrent` }, { id: 7, url: pageUrl });
    await waitFor(() => dialogOpen(), 8000, 150, 'dialog from login.torrent');
    check('a .torrent link that returns a web page falls back to letting the app try the address', (await dom.addTab()) === 'torrent', await dom.addTab());
    await closeAdd();

    // ───────────── 6. magnet links ─────────────
    section('6. magnet links');
    const magnet = `magnet:?xt=urn:btih:${seeder.hash}&dn=Pack`;
    const mres = await worker.send({ type: 'open-4rt', url: magnet });
    check('the app accepts a magnet link through /open', mres && mres.ok === true, mres);
    await waitFor(() => dialogOpen(), 8000, 150, 'dialog from magnet');
    check('and shows it on the Torrent tab', (await dom.addTab()) === 'torrent');
    await waitFor(async () => (await dom.count('#torrent-files .tf-row')) === 4 || /Already in your list/i.test(await dom.text('#torrent-status')), 25000, 200, 'magnet metadata');
    await closeAdd();
    const bad = await worker.send({ type: 'open-4rt', url: 'javascript:alert(1)' });
    check('addresses that are not http(s) or magnet are refused by the extension', bad && bad.ok === false, bad);

    {
      const reply = { ok: true };
      const L = await runLinks({ magnets: true, respond: () => reply });
      const ev = L.click('magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
      check('links.js: a click on a magnet link is taken over and sent to 4RT', ev.prevented && L.sent.length === 1 && L.sent[0].type === 'open-4rt' && /^magnet:/.test(L.sent[0].url), L.sent);
      const L2 = await runLinks({ magnets: true, respond: () => ({ ok: false }) });
      const mag = 'magnet:?xt=urn:btih:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
      L2.click(mag);
      check('links.js: when 4RT does not answer the browser/OS gets the magnet link back', L2.location.href === mag, L2.location.href);
      const L3 = await runLinks({ magnets: false, respond: () => reply });
      const ev3 = L3.click(mag);
      check('links.js: switched off in the popup, nothing is touched', !ev3.prevented && L3.sent.length === 0);
      const L4 = await runLinks({ magnets: true, respond: () => reply });
      const ev4 = L4.click(mag, { ctrlKey: true });
      const ev5 = L4.click('https://site.test/file.zip');
      check('links.js: ctrl-click and ordinary links are left alone', !ev4.prevented && !ev5.prevented && L4.sent.length === 0);
    }

    // ───────────── 7. links of a page ─────────────
    section('7. sending the links of a page');
    state.page.anchors = [
      { href: 'https://files.test/a.zip' },
      { href: 'https://files.test/readme.html' },
      { href: 'https://files.test/b.torrent?x=1' },
      { href: 'https://files.test/photo.JPG' },
      { href: 'magnet:?xt=urn:btih:cccccccccccccccccccccccccccccccccccccccc' },
      { href: 'javascript:void(0)' },
      { href: 'https://files.test/a.zip' },
      { href: 'mailto:someone@files.test' },
    ];
    await closeAdd();
    const pl = await worker.send({ type: 'collect-links', tabId: 3, mode: 'files' });
    check('file-like links and magnets are collected, pages and junk are not, duplicates collapse', pl && pl.ok === true && pl.count === 4, pl);
    await waitFor(() => dialogOpen(), 8000, 150, 'batch dialog');
    check('the Add window opens on the Batch tab with those links', (await dom.addTab()) === 'batch' && /Add 4 downloads/.test(await dom.text('#add-submit-btn')), [await dom.addTab(), await dom.text('#add-submit-btn')]);
    const batchText = await dom.value('#add-url-batch');
    check('the batch box holds exactly the collected links', batchText.split(/\r?\n/).filter(Boolean).length === 4 && !/readme\.html/.test(batchText), batchText);
    await closeAdd();

    // the selection
    const inSel = new Set(['https://files.test/readme.html', 'https://files.test/a.zip']);
    state.page.selection = { isCollapsed: false, containsNode: (a) => inSel.has(a.href), toString: () => '' };
    const sl = await worker.send({ type: 'collect-links', tabId: 3, mode: 'selection' });
    check('the selection mode sends every link inside the selection, whatever it points to', sl && sl.ok === true && sl.count === 2, sl);
    await waitFor(() => dialogOpen(), 8000, 150, 'batch dialog (selection)');
    await closeAdd();
    state.page.selection = { isCollapsed: false, containsNode: () => false, toString: () => 'see https://x.test/one.zip and magnet:?xt=urn:btih:dddddddddddddddddddddddddddddddddddddddd, thanks' };
    const tl = await worker.send({ type: 'collect-links', tabId: 3, mode: 'selection' });
    check('plain text with addresses in it works too', tl && tl.ok === true && tl.count === 2, tl);
    await waitFor(() => dialogOpen(), 8000, 150, 'batch dialog (text)');
    await closeAdd();
    state.page.selection = { isCollapsed: true, containsNode: () => false, toString: () => '' };
    const nl = await worker.send({ type: 'collect-links', tabId: 3, mode: 'selection' });
    check('nothing selected gives a clear message', nl && nl.ok === false && /No links/i.test(nl.error), nl);
    state.page.anchors = [{ href: 'https://files.test/readme.html' }];
    const el = await worker.send({ type: 'collect-links', tabId: 3, mode: 'files' });
    check('a page without file links gives a clear message', el && el.ok === false && /No file links/i.test(el.error), el);

    // context-menu item that opens the Add window for a plain link
    await closeAdd();
    for (const f of worker.handlers.menuClick) await f({ menuItemId: '4rt-open-options', linkUrl: `${BASE}/ctx.bin` }, { id: 8, url: pageUrl });
    await waitFor(() => dialogOpen(), 8000, 150, 'dialog from "choose options"');
    check('"Choose format / files in 4RT…" opens the Add window with the link', (await dom.addTab()) === 'direct' && (await dom.value('#add-url-single')) === `${BASE}/ctx.bin`, [await dom.addTab(), await dom.value('#add-url-single')]);
    await closeAdd();

    // ───────────── 8. media seen on the page ─────────────
    section('8. media detected on a page');
    const hdr = (o) => Object.entries(o).map(([name, value]) => ({ name, value }));
    const seenEvent = (over) => ({ tabId: 9, url: 'https://cdn.test/v/clip.mp4', statusCode: 200, responseHeaders: hdr({ 'Content-Type': 'video/mp4', 'Content-Length': '5000000' }), ...over });
    const fire = async (ev) => { for (const f of worker.handlers.responseStarted) await f(ev); };
    await fire(seenEvent({}));
    await fire(seenEvent({ url: 'https://cdn.test/v/list.m3u8', responseHeaders: hdr({ 'Content-Type': 'application/vnd.apple.mpegurl' }) }));
    await fire(seenEvent({ url: 'https://cdn.test/v/tiny.mp4', responseHeaders: hdr({ 'Content-Type': 'video/mp4', 'Content-Length': '2000' }) }));
    await fire(seenEvent({ url: 'https://rr1.googlevideo.com/videoplayback?x=1' }));
    await fire(seenEvent({ url: 'https://cdn.test/v/clip.mp4' }));
    await fire(seenEvent({ url: 'https://cdn.test/dl?id=1', responseHeaders: hdr({ 'Content-Type': 'application/octet-stream', 'Content-Disposition': "attachment; filename*=UTF-8''na%C3%AFve%20file.zip", 'Content-Length': '900000' }) }));
    await fire(seenEvent({ url: 'https://cdn.test/a.js', responseHeaders: hdr({ 'Content-Type': 'text/javascript', 'Content-Length': '900000' }) }));
    const tm = await worker.send({ type: 'get-tab-media', tabId: 9 });
    const names = (tm.items || []).map((i) => i.filename).sort();
    check('streams, media and attachments are listed; chunks, tiny files, scripts and repeats are not', JSON.stringify(names) === JSON.stringify(['clip.mp4', 'list.m3u8', 'naïve file.zip']), names);
    check('kinds and sizes are right', (() => {
      const by = Object.fromEntries(tm.items.map((i) => [i.filename, i]));
      return by['clip.mp4'].kind === 'VIDEO' && by['clip.mp4'].size === 5000000 && by['list.m3u8'].kind === 'HLS' && by['list.m3u8'].isStream === true && by['naïve file.zip'].kind === 'FILE';
    })(), tm.items);
    check('the badge counts what was found', state.badge.filter((b) => b.tabId === 9).slice(-1)[0].text === '3', state.badge.filter((b) => b.tabId === 9));

    // the worker is stopped by the browser after a while: a new one must know the same
    const restarted = makeWorker(state);
    const tm2 = await restarted.send({ type: 'get-tab-media', tabId: 9 });
    check('a restarted service worker still knows what was found (session storage)', (tm2.items || []).length === 3, tm2);
    for (const f of restarted.handlers.tabUpdated) await f(9, { url: 'https://other.test/' });
    const tm3 = await restarted.send({ type: 'get-tab-media', tabId: 9 });
    check('navigating the tab forgets it', (tm3.items || []).length === 0, tm3);
    worker = restarted;

    // sending a detected stream/file
    const sent1 = await worker.send({ type: 'download', url: `${BASE}/ctx.bin`, filename: 'from-sniffer.bin', referer: pageUrl });
    check('"Get" on a detected file sends it with the given name', sent1 && sent1.ok === true && sent1.filename === 'from-sniffer.bin', sent1);
    await waitFor(async () => (await itemByName('from-sniffer.bin'))?.status === 'completed', 30000, 200, 'from-sniffer.bin completed');

    // ───────────── 9. no problems in the app's own window ─────────────
    section('9. the app window stayed healthy');
    check('no console errors or exceptions in the app during the whole run', consoleProblems.length === 0, consoleProblems);
  } catch (e) {
    check('run finished without an unexpected error', false, String((e && e.stack) || e));
  } finally {
    killApp();
    killSeeders();
    web.close();
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) console.log('failures:\n  - ' + failures.join('\n  - '));
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('FATAL', e);
  killApp();
  killSeeders();
  process.exit(2);
});
