# 4RT Downloader

A free, open-source, **fast** multi-connection download manager for Windows — an alternative to IDM. Built with Tauri 2, Rust and plain HTML/CSS/JS (no front-end framework, no bundler).

Paste almost any link and 4RT works out what it is: a file, a video or a song from one of 30 sites, a magnet link, or a `.torrent` file — then download it with many connections at once (see the [speed benchmark](#speed-benchmark)).

![4RT Downloader main window (Dark theme)](docs/images/main-dark.png)

<p align="center">
  <a href="https://github.com/adit4rt-source/4RT-Downloader/releases/latest/download/4RT-Downloader_0.2.0_x64-setup.exe"><b>⬇ Download 4RT Downloader for Windows</b></a><br>
  <sub>Installer, 6 MB · Windows 10/11 · <a href="https://github.com/adit4rt-source/4RT-Downloader/releases/latest">all releases</a></sub>
</p>

> The installer is not code-signed, so Windows SmartScreen may say "unknown publisher": choose **More info → Run anyway**.

<p align="center">
  <a href="#features">Features</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="#sources">Sources</a> ·
  <a href="#browser-extension">Browser extension</a> ·
  <a href="#build-and-run">Build</a> ·
  <a href="CONTRIBUTING.md">Contribute</a>
</p>

## Why 4RT

| | |
| --- | --- |
| **Fast** | Up to 32 connections per file, dynamic block splitting, and a sparse part file so Windows does not zero-fill gaps. |
| **Resumable** | Pause, crash or reboot: progress lives in `.4rt` part files, nothing is downloaded twice. |
| **One box for everything** | Files, torrents and magnet links, and video or audio from 30 sites. |
| **Looks the way you want** | Ten themes, from Dark and Modern to Pixel and Hacker. |
| **Free forever** | GPL-3.0, no ads, no licence key. |

## Screenshots

**The download windows** (frameless, with their own title bar): *New download*, *progress with Details* and *Download complete*.

<p align="center">
  <img src="docs/images/popup-new-download.png" alt="New download window" width="32%">
  <img src="docs/images/popup-progress.png" alt="Progress window with details" width="32%">
  <img src="docs/images/popup-complete.png" alt="Download complete window" width="32%">
</p>

**Add download** (direct file, media, torrent, batch) and the **inspector** for a selected download:

<p align="center">
  <img src="docs/images/add-dialog.png" alt="Add download dialog" width="49%">
  <img src="docs/images/inspector.png" alt="Inspector panel" width="49%">
</p>

**Ten themes**, for the main window and the download windows alike:

<p align="center">
  <img src="docs/images/theme-light.png" alt="Light" width="32%">
  <img src="docs/images/theme-modern.png" alt="Modern" width="32%">
  <img src="docs/images/theme-elegant.png" alt="Elegant" width="32%">
  <img src="docs/images/theme-pixel.png" alt="Pixel" width="32%">
  <img src="docs/images/theme-chibi.png" alt="Chibi" width="32%">
  <img src="docs/images/theme-hacker.png" alt="Hacker" width="32%">
</p>

<p align="center"><img src="docs/images/popups-themes.png" alt="The download windows in all ten themes" width="70%"></p>

<sub>Screenshots of the main window come from the built-in demo mode (open `ui/index.html` in a browser), so the file names and speeds are sample data.</sub>

## Features

**Downloading**
- Multi-connection HTTP/HTTPS (1–32 connections) with dynamic block splitting: when a connection finishes
  early it takes half of the biggest block still running, and a connection that stalls or is far slower than
  the others has the rest of its block **taken over** by an idle one, so one bad connection cannot hold the
  download at 99 %. Servers that ignore `Range` are detected and handled with a single connection; a `206`
  answer is checked against the requested range before a byte is written.
- Built for speed (measured, see [Speed benchmark](#speed-benchmark)): the answer to the first request already
  is the first connection's data, a download starts the moment it is added, and the `.4rt` part file is
  *sparse* on NTFS, so many connections writing far apart do not make Windows fill the gaps with zeros
  first (that alone limited 8–16 connections to about 110 MB/s).
- Resume after pause, crash or reboot. Progress lives in `.4rt` part files, so nothing is re-downloaded.
- Retry with back-off, a download queue (first in, first out), a global speed limit, an HTTP/SOCKS5 proxy,
  categories, optional per-category folders, Windows taskbar progress, tray icon and notifications.
- Files go to 4RT's own folder, `Downloads\4RT`, sorted into `Video`, `Music`, `Documents`, `Programs`,
  `Compressed` and `Images` sub-folders, like IDM. (Older installs whose folder was still the plain
  Downloads folder move to this layout once; a folder you chose yourself is kept.)
- A new file never overwrites an existing one (`name (1).ext`).
- Cookies and the `Authorization` header are used while downloading and **removed from disk as soon as the
  download completes**.

**Many sources, one box** (see [Sources](#sources))
- Torrents and magnet links, with a file picker — built in, no other program needed.
- Video and audio from 30 sites through `yt-dlp` and `ffmpeg`: quality presets with size estimates,
  audio-only (MP3/M4A/Opus/WAV/FLAC), subtitles, playlists, clip start/end.
- Share links of Dropbox, GitHub, Google Drive, SourceForge, Hugging Face and the Internet Archive are
  turned into direct download links.
- Batch mode: paste many links (or a range such as `https://site/img[001-050].jpg` or `[a-e]`) and add them
  at once.
- Drag a link, selected text, a `.torrent` file or a list file (`.txt`, `.csv`, `.m3u`) onto the window.

**Like IDM**
- *New download*: a file caught from the browser first opens a small window with its name, category,
  folder, size, resume support and a note: **Start download**, **Download later** or **Cancel**.
- A progress window for each download you start: a big percentage and bar, the speed (with a graph of the
  last 20 seconds), time left, downloaded and size, with Pause/Resume and Cancel. **Details** opens the
  resume capability, a bar per connection and a table of the connections (4RT remembers if you left it open).
  Double-click an unfinished download in the list to open it again.
- *Download complete* with **Open**, **Open folder** and "Don't show again".
  (Batches and the queue stay quiet; each window can be turned off in Settings → General.)
- These windows have no Windows frame: 4RT draws its own title bar (drag it, minimize, close) and they
  follow the chosen theme, so each of the ten themes gives them its own look.
- Scheduler: start the queue at one time and pause it at another, on the days you pick.
- **When done**: close 4RT, put the computer to sleep or shut it down once every download has finished,
  after a 30-second countdown you can cancel.
- Clipboard watching (off by default): copy a link to a file, video, magnet or `.torrent` and 4RT offers
  to download it.
- Verify a finished file against the MD5, SHA-1 or SHA-256 published by its website (right-click →
  *Verify checksum…*).
- A compact table like IDM's list — file name, size, status, time left, transfer rate, last try,
  description, with sortable columns — or the detailed two-line list (toolbar button).

**Browser extension** (Chrome, Edge, Brave, other Chromium browsers and Firefox) — see [Extension](#browser-extension)

**Interface**
- Ten themes, for the main window and the download windows alike: Dark, Light, **Modern** (glass and
  gradients), **Clean** (white and minimal), **Classic** (old-school grey Windows), **Elegant** (black, gold
  and serif titles), **Retro** (warm seventies), **Pixel** (8-bit game), **Chibi** (cute pastel) and
  **Hacker** (green terminal). Pick one from the palette button in the title bar, or from the gallery in
  Settings → Appearance, which previews each theme before you save.
- Custom title bar, a sidebar that folds into icons in narrow windows, filters by status / category / source,
  search, sorting, multi-select, context menu, and keyboard shortcuts: `Ctrl+N` add, `Ctrl+F` search,
  `Ctrl+,` settings, arrows / `Space` / `Ctrl+A` to select, `Enter` open, `Del` remove, `Esc` clear.
- Inspector with speed graph, block map, connection count, and for torrents: peers, upload, info-hash and
  per-file progress.

## Sources

| Kind | What works |
| --- | --- |
| Direct files | Any `http://` or `https://` address. |
| Torrents | `magnet:?xt=urn:btih:…` links (hex or base32 hash), links to `.torrent` files, `.torrent` files chosen with the file picker or dropped on the window. Single- and multi-file torrents. |
| Video / audio | YouTube (incl. Shorts, Music), TikTok, Instagram, X/Twitter, Facebook, Reddit, Twitch, Bilibili, **SoundCloud**, Vimeo, Pinterest, Threads, Dailymotion, Bluesky, Tumblr, Snapchat, Streamable, Loom, Rutube, VK, OK.ru, Newgrounds, Xiaohongshu, Odysee, Rumble, **Bandcamp**, **Mixcloud**, Niconico, Kick, TED. Whatever else `yt-dlp` understands also works through the *Media* tab. |
| File hosts | Dropbox (`?dl=0` → `?dl=1`), GitHub (`/blob/` → raw), Google Drive share links, SourceForge, Hugging Face, Internet Archive. |

Music sites (SoundCloud, Bandcamp, Mixcloud) are added as audio by default; short-video sites (TikTok,
Instagram, X, Reddit, …) download the original quality without asking.

Video and audio need [`yt-dlp`](https://github.com/yt-dlp/yt-dlp) and [`ffmpeg`](https://ffmpeg.org) on
your `PATH`. The status bar shows whether they were found. Everything else works without them.

### Torrents

The torrent engine is [`librqbit`](https://github.com/ikatson/rqbit), linked into the app.

- Paste a magnet link: 4RT fetches the file list from the swarm, you tick the files you want, and it
  downloads only those. If the list takes long to arrive you can add the torrent anyway; 4RT keeps
  looking for peers in the background.
- Data is checked with the torrent's SHA-1 piece hashes; files that are already on disk are verified and
  reused, never silently overwritten. Pausing, resuming and restarting the app lose nothing.
- **No seeding.** When a torrent completes it is removed from the engine, so 4RT never uploads after that.
  (It does upload to peers while downloading — that is how BitTorrent works.)
- Peers are found through trackers and the DHT, and the engine asks your router (UPnP) to forward its
  listening port. The first time a torrent is added, **Windows Firewall may ask whether 4RT may accept
  connections**. That is for incoming peers; torrents usually still work if you decline, only with fewer peers.
- The speed limit and the proxy apply to torrents too, with two caveats: the limit is enforced by the
  torrent engine separately from the HTTP limit, and a SOCKS5 proxy is used for peer connections only
  (DHT and trackers use the direct connection).
- Not supported yet: magnet links that only contain a BitTorrent v2 hash (`urn:btmh:`), seeding, and
  creating torrents. Sizes of partial selections are rounded to whole pieces.

## Browser extension

The extension in [`extension/`](extension) works in Chrome, Edge, Brave, Opera and Vivaldi (Manifest V3), and
in Firefox 128 or newer (the Firefox build is tested in Firefox 162 against the real app).

<p align="center">
  <img src="docs/images/ext-popup-page.png" alt="Popup on a video page" width="32%">
  <img src="docs/images/ext-popup-downloads.png" alt="Popup with the live download list" width="32%">
  <img src="docs/images/ext-popup-pixel.png" alt="The same popup in the Pixel theme" width="32%">
</p>

**Install in Chrome, Edge, Brave, Opera, Vivaldi**
1. Start 4RT (it keeps running in the tray when its window is closed).
2. Download `4rt-downloader-chrome-<version>.zip` from the [latest release](https://github.com/adit4rt-source/4RT-Downloader/releases/latest) and unzip it
   (or use the `extension` folder of this repository).
3. Open `chrome://extensions` (or `edge://extensions`), switch on **Developer mode**, choose **Load unpacked**
   and select the unzipped folder.

**Install in Firefox**
1. Download `4rt-downloader-firefox-<version>.zip` from the release.
2. Open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on…** and pick the zip.
3. Accept the permissions Firefox lists (it needs to see pages to find videos and to use your login for
   downloads). If you ever switch that off in `about:addons`, the popup shows an **Allow** button.

Firefox forgets a temporary add-on when it closes, and the release builds of Firefox only keep add-ons that
Mozilla has signed. Until 4RT's extension is listed on addons.mozilla.org, use Firefox Developer Edition or
Nightly (set `xpinstall.signatures.required` to `false`) for a permanent install.

**What it does**
- **Popup**: wears the theme you chose in the app. *This page* shows quality buttons for video and music pages
  (with sizes from 4RT) and everything the page loaded; *Downloads* is a live list of your downloads with
  speed and time left, **pause / resume** (each one, or all), **open file** and **show in folder**.
- **Take over downloads** (off by default): files the browser starts to download go to 4RT instead, including
  the browser's login cookie, referer and user agent so protected links keep working. If 4RT is not running,
  the browser downloads normally. The **Settings** page lets you choose which downloads: only (or all except)
  some file types, a smallest size, and sites the browser keeps. Torrent files are always taken over.
- **Magnet links**: a click on any `magnet:` link opens 4RT's *Add* window. `.torrent` files are fetched by
  the browser (with your login) and handed to 4RT, so private trackers work.
- **"Download with 4RT"** button over videos, with the quality list for that video (can be switched off in the
  settings); right-click menu for links, videos, audio and images.
- **Send many links**: right-click → *Send the file links of this page* or *Send the links in the selection*
  — 4RT opens them in the Batch tab so you can review them first.
- **Shortcuts** (change them in your browser's shortcut settings): `Alt+Shift+D` sends the current page
  (video or music at best quality, anything else to the Add window), `Alt+Shift+T` turns *take over
  downloads* on or off.
- A link that is already in your list is refused (the icon flashes *DUP*) instead of being downloaded twice.

Nothing leaves your computer: the extension only talks to `127.0.0.1`.

<p align="center"><img src="docs/images/ext-options.png" alt="The extension's settings page" width="60%"></p>

To build the two store packages yourself: `node scripts/pack-extension.js` (writes `dist/extension/`).

### The local bridge

4RT listens on `127.0.0.1:17890` (the next free port up to `17899`). It is meant for the extension only:

- bound to loopback; the `Host` header must be `127.0.0.1` or `localhost` (defeats DNS rebinding);
- a request with an `Origin` must come from a `chrome-extension://` or `moz-extension://` page, so no
  website can call it; `POST` bodies must be JSON (no cross-site "simple" requests); bodies are capped at 1 MiB;
- the extension can *add* downloads, but it cannot choose the save folder, cannot start a download
  paused, and only the headers `Referer`, `Cookie`, `Authorization`, `User-Agent` and `Accept-Language`
  are accepted. It can pause and resume downloads and open or show a *finished or partial file of a
  download in the list*, but it cannot delete anything, change settings or read the address, cookies or
  folder of a download (the list it gets has none of them);
- routes: `GET /ping` (version, bridge level, theme), `GET /downloads` (the short list for the popup),
  `POST /add`, `POST /open` (shows the Add window), `POST /probe` (media formats) and `POST /control`
  (`pause`, `resume`, `pause_all`, `resume_all`, `reveal`, `open`, `show`).

## Build and run

Requirements: [Rust](https://rustup.rs), the WebView2 runtime (part of Windows 11), Node.js (only for the
`tauri` CLI) and the Visual Studio 2022 Build Tools with the *Desktop development with C++* workload:

```powershell
winget install --id Microsoft.VisualStudio.2022.BuildTools --exact --override "--wait --passive --norestart --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
```

```powershell
npm install
npm run dev      # development build; restarts when the Rust code or the UI changes
npm run build    # installer in src-tauri/target/release/bundle
```

Node is only needed for the installer; to just run the app, `cargo run` (or `cargo run --release`) inside
`src-tauri` is enough.

The first build compiles the torrent engine and takes a few minutes. The interface is embedded when the
app is compiled, so after changing something in `ui/` the app must be rebuilt (`npm run dev` does it).

You can also open `ui/index.html` in a normal browser: it starts in demo mode with a mock backend, which
is the quickest way to work on the look of the interface.

### Where the data lives

`%APPDATA%\com.fourrt.downloader` holds `settings.json`, `downloads.json` (plus a `.bak` copy of each; both
are written atomically) and `torrents\` (the `.torrent` metadata needed to resume). Set the environment
variable `FOURRT_DATA_DIR` to use another folder — for example a USB stick for a portable install.

## Tests

```powershell
cd src-tauri
cargo test --lib
```

About a hundred unit and integration tests cover the segment/queue logic (splits and take-overs), URL handling, the bridge's
security checks, persistence, the torrent layout code, and complete torrent downloads against a swarm
running on the loopback interface (single file, many files, only some files, magnet links that must fetch
their metadata, pause/resume and restart).

On top of that, [`tests/e2e`](tests/e2e) starts the real program and checks it from the outside — about
three hundred checks over the download engine, torrents, the window itself, the IDM-style windows and the browser extension
(`npm run e2e`, after `cargo build`; see its README). They run in a scratch profile and on the loopback
interface only, so your settings, your downloads and the internet are not involved.

A few developer environment variables exist for the end-to-end tests, and have no effect for normal use:

| Variable | Effect |
| --- | --- |
| `FOURRT_TORRENT_LOOPBACK=1` | The torrent engine talks to `127.0.0.1` only: no DHT, no UPnP, no LAN discovery. |
| `FOURRT_TORRENT_PEERS=ip:port,…` | Extra peers added to every torrent (only together with the variable above). |
| `FOURRT_AFTER_DELAY_SECS=n` | Length of the "When done" countdown (default 30). |
| `FOURRT_DRY_POWER=1` | "Sleep" and "Shut down" only write `power-dry-run.txt` in the data folder. |

`cargo test --lib -- --ignored dev_seeder --nocapture` starts a small seeder on the loopback interface
(`SEED_CONTENT`, `SEED_OUTPUT` and `SEED_TORRENT_OUT` select the files); it is used to test the real app
without internet access.

### Speed benchmark

[`tests/bench/speed_bench.js`](tests/bench/speed_bench.js) downloads files with the real app from a
loopback server that can play a difficult server: a speed limit per connection, a delay before every answer,
one connection that is slow or goes silent. It prints the time of each case next to what a perfect
downloader would need. Measure the **release** build (the debug build is not optimised), with 4RT itself
closed; like the end-to-end tests it uses a scratch profile and folder.

```powershell
cd src-tauri; cargo build --release; cd ..
$env:FOURRT_EXE = "$PWD\src-tauri\target\release\four-rt.exe"
node tests/bench/speed_bench.js              # every case, 3 runs each (the median is shown)
node tests/bench/speed_bench.js slow stall   # only some cases
$env:BENCH_RUNS = 10; $env:BENCH_CONNS = 8   # more runs, only 8 connections (comma separated list)
```

| Case | What it shows |
| --- | --- |
| `max` | No limit at all: what the engine and the disk can do (also timed with `curl` for comparison). |
| `cap` | The server allows 2 MB/s per connection: does the speed grow with 8, 16, 32 connections? |
| `latency`, `small`, `single` | 150 ms before every answer: how many round trips the start costs. |
| `slow`, `stall` | One connection at 100 KB/s, or silent: is the end of the download held up? |
| `fast`, `faster`, `big` | Only when named (they write up to 2 GiB per run): a 190 or 500 MB/s link, and a 2 GiB file, i.e. what happens when the disk is slower than the link. |

Read the `runs:` list next to the median, not only the median. In `max` 512 MiB arrive in well under a
second, which is the disk *cache*, not the disk. When data comes in faster than the disk can write it,
Windows keeps the file busy until the unwritten part is out, and the wait lands on the last step of the
download, the rename of the part file (the row then says "Finishing the file…"). On the test machine, an
almost full NVMe SSD that writes anywhere from about 15 to 300 MB/s depending on its recent history, that
was 3–20 s for 512 MiB (15 of 90 downloads) and about 25 s for 2 GiB. It is the disk's limit, not the
engine's: a normal, non-sparse part file never waited at the end (0 of 26) but was slow from the start
(4–6 s every time), and in a plain write test without 4RT (8 writers, 2 GiB) the data reached the disk after
29 s with a sparse file against 37–41 s with a normal one. So sparse stays the default. The cases the
server throttles (`cap`, `latency`, `slow`, `stall`) never showed it.

## Layout

```
src-tauri/src/
  engine.rs, engine/    download engine: queue, HTTP segments, media (yt-dlp), torrents
  torrent.rs            librqbit session, magnet/.torrent parsing, folder layout
  segments.rs           block splitting, take-overs of stuck connections, bookkeeping
  limiter.rs            token-bucket speed limit
  bridge.rs             local HTTP bridge for the extension
  popups.rs             download windows: New download, progress, Download complete
  themes.rs             valid theme names, and the colour a new window has before its page draws
  automation.rs         scheduler, "When done", clipboard watching, checksums
  store.rs              atomic JSON persistence with backup
  util.rs               URL normalisation and the table of supported sites
  commands.rs, lib.rs   Tauri commands, tray, single instance, startup
ui/                     interface (index.html, popup.html, css/*, js/*, fonts/*)
extension/              browser extension
tests/e2e/              end-to-end tests of the real app and of the extension
tests/bench/            download speed benchmark (loopback server + the real app)
```

The table of supported sites exists three times — `src-tauri/src/util.rs`, `ui/js/util.js` and
`extension/sites.js` — and a unit test fails if they ever differ. To add a site, add one line to each.

The list of themes is kept in three places too: `U.THEMES` in `ui/js/util.js`, `src-tauri/src/themes.rs`
and the `html[data-theme="…"]` blocks in `ui/css/themes.css` — again with a unit test that checks they agree.

**Font credit.** The Pixel theme uses [Pixelify Sans](https://github.com/eifetx/Pixelify-Sans), copyright
The Pixelify Sans Project Authors, under the SIL Open Font License 1.1. The font and its licence are in
`ui/fonts/` and travel inside the program. The theme sets only big titles in it (the brand, Settings, the
empty state, popup headings): at small sizes some of its letters look alike (C/O, 5/S, B/8), so file names,
numbers and body text stay in a monospace font.

## Known limits

- Only tested on Windows (taskbar progress and the network meter use Windows APIs).
- Torrents: no seeding after completion, no BitTorrent v2-only magnets, names inside a torrent that
  Windows does not allow are not renamed.
- No FTP and no image galleries (a single image or video post works).
- Clipboard watching reads text only, and it is not covered by the end-to-end tests (they never touch
  the clipboard you are using).

## License

4RT is free software under the [GNU General Public License v3.0](LICENSE): you may use, change and share it, and any version you distribute must stay open under the same licence. The bundled Pixelify Sans font keeps its own SIL OFL 1.1 licence (`ui/fonts/OFL.txt`). Contributions are accepted under GPL-3.0 (see [CONTRIBUTING.md](CONTRIBUTING.md)).
