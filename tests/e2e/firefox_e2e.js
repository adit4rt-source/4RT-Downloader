// The browser extension inside a real Firefox (needs Firefox installed; set FIREFOX_EXE if it is not in
// C:\Program Files). Firefox is driven over Marionette with a throw-away profile; the app is started with
// its own data folder (FOURRT_EXE, or the debug build). Not part of run-all: node tests/e2e/firefox_e2e.js
const { spawn } = require('child_process');
const net = require('net'), fs = require('fs'), os = require('os'), path = require('path');
const common = require('./common');
const { build } = require('../../scripts/pack-extension');
const FIREFOX = process.env.FIREFOX_EXE || 'C:/Program Files/Mozilla Firefox/firefox.exe';
if (!fs.existsSync(FIREFOX)) { console.log('Firefox is not installed: skipped (set FIREFOX_EXE)'); process.exit(0); }
const ZIP = build('firefox').file;
const UUID = '7f1d5b44-2c1e-4a53-9a5e-1a2b3c4d5e6f';
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-4rt-'));
fs.writeFileSync(path.join(profile, 'user.js'), [
  `user_pref("extensions.webextensions.uuids", ${JSON.stringify(JSON.stringify({ '4rt-bridge@4rt-downloader': UUID }))});`,
  'user_pref("marionette.port", 2828);',
  'user_pref("browser.shell.checkDefaultBrowser", false);',
  'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
  'user_pref("app.update.enabled", false);',
].join('\n'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ff = spawn(FIREFOX, ['--headless', '--marionette', '--no-remote', '--profile', profile], { stdio: 'ignore', env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' } });
let sock, buf = Buffer.alloc(0), nextId = 1; const pending = new Map();
function onData(d) {
  buf = Buffer.concat([buf, d]);
  for (;;) {
    const colon = buf.indexOf(':');
    if (colon < 0) return;
    const len = Number(buf.slice(0, colon).toString());
    if (buf.length < colon + 1 + len) return;
    const msg = JSON.parse(buf.slice(colon + 1, colon + 1 + len).toString());
    buf = buf.slice(colon + 1 + len);
    if (Array.isArray(msg) && msg[0] === 1 && pending.has(msg[1])) { pending.get(msg[1])(msg); pending.delete(msg[1]); }
  }
}
const cmd = (name, params = {}) => new Promise((res, rej) => {
  const id = nextId++; pending.set(id, (m) => (m[2] ? rej(new Error(JSON.stringify(m[2]))) : res(m[3])));
  const s = JSON.stringify([0, id, name, params]); sock.write(`${Buffer.byteLength(s)}:${s}`);
});
const run = (script, args = []) => cmd('WebDriver:ExecuteAsyncScript', { script: `const done = arguments[arguments.length-1]; (async () => { ${script} })().then(done, (e) => done({ __error: String(e && e.stack || e) }));`, args });
let failures = 0;
const check = (name, ok, extra) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : '  ' + JSON.stringify(extra)}`); if (!ok) failures++; };
(async () => {
  try {
    for (let i = 0; i < 60; i++) { try { sock = await new Promise((r, j) => { const s = net.connect(2828, '127.0.0.1', () => r(s)); s.on('error', j); }); break; } catch { await sleep(500); } }
    if (!sock) throw new Error('firefox did not open marionette');
    sock.on('data', onData);
    await sleep(500);
    await cmd('WebDriver:NewSession', { capabilities: { alwaysMatch: { acceptInsecureCerts: true } } });
    const inst = await cmd('Addon:Install', { path: ZIP, temporary: true });
    check('Firefox installs the add-on (manifest accepted)', inst && inst.value === '4rt-bridge@4rt-downloader' || inst === '4rt-bridge@4rt-downloader', inst);
    await sleep(1500);
    const openTab = async (page) => {
      await cmd('Marionette:SetContext', { value: 'chrome' });
      await cmd('WebDriver:ExecuteScript', { script: `const win = Services.wm.getMostRecentWindow('navigator:browser'); const tab = win.gBrowser.addTab(arguments[0], { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() }); win.gBrowser.selectedTab = tab;`, args: [`moz-extension://${UUID}/${page}`] });
      await cmd('Marionette:SetContext', { value: 'content' });
      await sleep(2500);
      const handles = await cmd('WebDriver:GetWindowHandles');
      await cmd('WebDriver:SwitchToWindow', { handle: handles[handles.length - 1] });
    };
    await openTab('popup.html');
    const pop = await run(`
      const t = (id) => (document.getElementById(id) || {}).textContent;
      const ping = await new Promise((r) => chrome.runtime.sendMessage({ type: 'ping' }, r));
      const dl = await new Promise((r) => chrome.runtime.sendMessage({ type: 'downloads' }, r));
      const contains = await chrome.permissions.contains({ origins: ['<all_urls>'] });
      done({ status: t('status-text'), notice: t('notice'), permShown: !document.getElementById('perm').hidden, contains, ping, dl, ver: chrome.runtime.getManifest().version, theme: document.documentElement.dataset.theme, ic: document.querySelectorAll('svg.ic').length });
    `.replace('done({', 'return ({') );
    console.log(JSON.stringify(pop));
    const v = pop.value || pop;
    check('the popup runs in Firefox and finds the background page answering', v && v.ping && v.ping.ok === false && v.ping.port === null, v);
    check('the popup shows the app as offline when nothing answers', v && /offline/i.test(v.status), v && v.status);
    check('the "Allow" notice shows exactly when site access is missing (Firefox 162 grants it at install)', v && v.permShown === !v.contains, v);
    check('icons are drawn', v && v.ic >= 4, v && v.ic);
    check('the add-on version is the manifest version', v && v.ver === '0.3.0', v && v.ver);
    await openTab('options.html');
    const opt = await run(`return ({ title: document.title, switches: document.querySelectorAll('.switch input').length, shortcuts: document.querySelectorAll('#shortcuts kbd').length, status: document.getElementById('status-text').textContent, about: document.getElementById('about').textContent });`);
    console.log(JSON.stringify(opt));
    const o = opt.value || opt;
    check('the options page loads with its switches', o && o.switches === 3, o);
    check('Firefox lists the keyboard shortcuts', o && o.shortcuts >= 6, o);
    // ---- phase 2: with the real app running (isolated data folder, Pixel theme)
    const EXE = common.appExe();
    {
      const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-4rt-data-'));
      const dl = path.join(data, 'dl'); fs.mkdirSync(dl);
      fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({ show_start_dialog: false, show_progress_window: false, show_complete_dialog: false, download_dir: dl, theme: 'pixel', bridge_port: 17890 }));
      const app = spawn(EXE, [], { stdio: 'ignore', env: { ...process.env, FOURRT_DATA_DIR: data } });
      let up = false;
      for (let i = 0; i < 60 && !up; i++) { try { up = (await (await fetch('http://127.0.0.1:17890/ping')).json()).app === '4RT'; } catch {} await sleep(500); }
      check('the real 4RT app is up for the online test', up);
      await openTab('popup.html');
      await sleep(1500);
      const on = await run(`const t = (id) => (document.getElementById(id) || {}).textContent;
        const ping = await new Promise((r) => chrome.runtime.sendMessage({ type: 'ping' }, r));
        const dl = await new Promise((r) => chrome.runtime.sendMessage({ type: 'downloads' }, r));
        const show = await new Promise((r) => chrome.runtime.sendMessage({ type: 'control', action: 'show' }, r));
        const bad = await new Promise((r) => chrome.runtime.sendMessage({ type: 'control', action: 'pause', id: 'nope' }, r));
        const saved = await chrome.storage.local.get('theme');
        return ({ status: t('status-text'), ver: t('version'), theme: document.documentElement.dataset.theme, ping, dl, show, bad, saved });`);
      console.log(JSON.stringify(on));
      const w = on.value || on;
      check('Firefox reaches the bridge: the popup says Connected, with the app version', w && w.status === 'Connected' && /^4RT \d/.test(w.ver), w);
      check('the app tells its theme (Pixel) and the popup wears it', w && w.ping && w.ping.theme === 'pixel' && w.theme === 'pixel' && w.saved.theme === 'pixel', w);
      check('the download list and the controls answer from Firefox', w && w.dl && w.dl.ok === true && Array.isArray(w.dl.items) && w.show && w.show.ok === true && w.bad && w.bad.ok === false, w);
      // a page's own scripts must not reach the bridge: it needs an extension origin
      await cmd('WebDriver:Navigate', { url: 'http://127.0.0.1:17890/ping' });
      const web = await cmd('WebDriver:ExecuteAsyncScript', { script: `const done = arguments[arguments.length-1]; fetch('http://localhost:17890/downloads').then((r) => r.text()).then((t) => done('reached:' + t.slice(0,30)), (e) => done('blocked'));`, args: [] });
      check('a web page cannot read the list (the browser blocks it)', (web.value || web) === 'blocked', web);
      try { app.kill(); } catch {}
      try { require('child_process').execSync('taskkill /F /T /PID ' + app.pid, { stdio: 'ignore' }); } catch {}
      await sleep(800);
      try { fs.rmSync(data, { recursive: true, force: true }); } catch {}
    }
    await openTab('options.html');
    // settings are stored and read back through the real storage API
    const st = await run(`await chrome.storage.local.set({ intercept: true, typeMode: 'only', types: 'zip' }); const got = await chrome.storage.local.get(['intercept','typeMode','types']); return got;`);
    check('settings are saved in the browser storage', (st.value || st).typeMode === 'only', st);
  } catch (e) { console.log('ERROR', e.message); failures++; }
  try { sock && sock.destroy(); } catch {}
  ff.kill();
  await sleep(800);
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch {}
  console.log(failures ? `${failures} FAILED` : 'ALL PASSED');
  process.exit(failures ? 1 : 0);
})();
