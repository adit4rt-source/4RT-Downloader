// Shared by the end-to-end scripts: where the built app and the test binary are, and a scratch
// folder that is safe to wipe. Nothing here touches %APPDATA% or the real Downloads folder: every
// script starts the app with FOURRT_DATA_DIR pointing into WORK.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

/**
 * 4RT is a single-instance app, and the tests talk to "the" app on the bridge port. When the user's
 * own 4RT is open, a test copy would exit at once and requests could reach the user's app instead:
 * stop before anything happens.
 */
function assertNoRunningApp() {
  if (process.platform !== 'win32' || process.env.FOURRT_E2E_ALLOW_RUNNING === '1') return;
  const deadline = Date.now() + 8000; // the previous suite's copy may still be closing
  for (;;) {
    let out = '';
    try {
      out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq four-rt.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
    } catch {
      return;
    }
    if (!/four-rt\.exe/i.test(out)) return;
    if (Date.now() > deadline) {
      console.error('4RT is running. Quit it first (tray icon → Quit 4RT): the tests start their own copy, and 4RT allows only one.');
      process.exit(4);
    }
    execFileSync(process.execPath, ['-e', 'setTimeout(() => {}, 500)']);
  }
}
assertNoRunningApp();

const PROJECT = path.resolve(__dirname, '..', '..');
const TAURI = path.join(PROJECT, 'src-tauri');

/** Scratch folder for profiles, downloads and logs. The scripts delete what they put below it. */
const WORK = process.env.FOURRT_E2E_WORK ? path.resolve(process.env.FOURRT_E2E_WORK) : path.join(os.tmpdir(), '4rt-e2e');
fs.mkdirSync(WORK, { recursive: true });

/** The built app (`cargo build` in src-tauri), or FOURRT_EXE. */
function appExe() {
  const exe = process.env.FOURRT_EXE || path.join(TAURI, 'target', 'debug', 'four-rt.exe');
  if (!fs.existsSync(exe)) {
    throw new Error(`The app is not built: ${exe}\nRun "cargo build" inside src-tauri first (or set FOURRT_EXE).`);
  }
  return exe;
}

/**
 * The unit-test binary of the Rust library. Its ignored `dev_seeder` test is the loopback torrent
 * seeder the torrent tests use. The binary is copied into WORK first, so a later `cargo test`
 * can replace the original while a seeder is still running (Windows locks running programs).
 */
function testExe() {
  if (process.env.FOURRT_TEST_EXE) return process.env.FOURRT_TEST_EXE;
  const out = execFileSync('cargo', ['test', '--lib', '--no-run', '--message-format=json'], {
    cwd: TAURI,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 256 * 1024 * 1024,
  });
  let exe = null;
  for (const line of out.split('\n')) {
    try {
      const m = JSON.parse(line);
      if (m.reason === 'compiler-artifact' && m.profile && m.profile.test && m.executable) exe = m.executable;
    } catch {
      // not a JSON line
    }
  }
  if (!exe) throw new Error('Could not find the test binary (cargo test --lib --no-run).');
  const copy = path.join(WORK, `four_rt_lib_${Math.round(fs.statSync(exe).mtimeMs)}.exe`);
  if (!fs.existsSync(copy)) fs.copyFileSync(exe, copy);
  return copy;
}

/** The browser extension folder. */
function extDir() {
  return process.env.FOURRT_EXT_DIR ? path.resolve(process.env.FOURRT_EXT_DIR) : path.join(PROJECT, 'extension');
}

module.exports = { PROJECT, TAURI, WORK, appExe, testExe, extDir };
