# End-to-end tests

These start the real 4RT program and check it from the outside. They need Windows, Node.js 18+ and a
built app:

```powershell
cd src-tauri
cargo build            # builds target\debug\four-rt.exe (and the test binary the torrent tests use)
cd ..
npm run e2e            # every suite, one after the other
node tests/e2e/run-all.js ext ui    # or only some: http, torrent, ui, ext, idm
```

Close 4RT first — it is a single-instance app, and the tests start their own copy.

| Suite | Script | Checks |
| --- | --- | --- |
| `http` | `run.js` | Multi-connection downloads and their integrity, servers without or with fake `Range`, dropped connections, pause/resume, a hard kill in the middle of a download, file names and collisions, HTTP errors, queue order, speed limit, category folders, the bridge's security rules, remove/redownload, graceful quit, and migration of an old `downloads.json`. |
| `torrent` | `torrent_e2e.js` | Probing `.torrent` files and magnet links, picking files, link to a `.torrent` (with cookie), pause/resume, duplicates, crash recovery, speed limit, removing, adding by the bridge, quitting during a torrent. |
| `ui` | `ui_e2e.js` | The real window driven through the DOM: Add dialog (direct file, magnet with file picker), list, inspector, filters, search, context menu, settings, theme. Fails on any console error. |
| `ext` | `ext_e2e.js` | The extension's service worker and magnet-click script (run unchanged in a sandbox with a fake `chrome` API) talking to the real app: cookies/referer forwarding, duplicates, taking over browser downloads, `.torrent` files, magnet links, "send links of this page / selection", detected media. |
| `idm` | `idm_e2e.js` | The IDM-style features: "New download" for a browser download (Start / Later / Cancel, category → folder, same link twice, 4RT's own title bar and a window as tall as its card), the progress window (connections, pause/resume, hide details) turning into "Download complete" ("Don't show again"), the compact list, checksums (MD5/SHA-256, wrong hash, UI dialog), the scheduler (start and stop times, validation) and "When done" (sleep as a dry run, cancel, quit). |

The extension also has a real-Firefox test that is not part of `run-all` (it needs Firefox installed; set
`FIREFOX_EXE` if it is not in `C:\Program Files`): `node tests/e2e/firefox_e2e.js`. It packs the Firefox
build, loads it into Firefox over Marionette with a throw-away profile, and checks the popup and options page
against a real app (offline and online, including the theme the app reports and that a web page cannot reach
the bridge). Firefox shows no window (headless).

## Safety

- The app always runs with `FOURRT_DATA_DIR` pointing into a scratch folder (`%TEMP%\4rt-e2e`, or
  `FOURRT_E2E_WORK`), so the real settings, list and Downloads folder are never touched. The scripts
  delete what they create there.
- Torrents use `FOURRT_TORRENT_LOOPBACK=1`: the engine listens on `127.0.0.1` only and finds its peers
  from a seeder on the loopback interface, so there is no internet traffic and no Windows Firewall prompt.
- `idm` runs with `FOURRT_DRY_POWER=1`, so "sleep" and "shut down" are only written to a file, and it
  never reads or writes the clipboard.
- The `ui`, `ext` and `idm` suites show the app's window for a minute or two (`idm` also opens its small
  windows, some of them on top). They use the DevTools protocol of
  WebView2, not the mouse, so you can keep working — but don't close that window.

## Settings

| Variable | Default |
| --- | --- |
| `FOURRT_EXE` | `src-tauri\target\debug\four-rt.exe` |
| `FOURRT_E2E_WORK` | `%TEMP%\4rt-e2e` |
| `FOURRT_TEST_EXE` | found with `cargo test --lib --no-run` (the Rust unit-test binary; its ignored `dev_seeder` test is the torrent seeder) |
| `FOURRT_EXT_DIR` | `extension\` |
| `REAL_DOWNLOADS_JSON` | unset; path of an old-format `downloads.json` for the migration check of the `http` suite (read only) |

Ports used: 9333–9335 (DevTools), 17890 (the app's bridge), 18080–18092 (test web servers).
