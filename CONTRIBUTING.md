# Contributing to 4RT

Thanks for helping! 4RT is a Tauri 2 + Rust + vanilla JS download manager.

## Setup
- Install Rust (stable), Node.js and the Tauri prerequisites for your OS.
- `npm install`, then `npm run dev` to start the app.

## Before you open a pull request
- `cd src-tauri && cargo test --lib`
- Build the app and run the end-to-end suites: `npm run e2e`
  (set `FOURRT_EXE` to the exe you want to test; the UI is embedded at build time, so rebuild after editing `ui/`).
  Close any running 4RT first, and do not type or click while the suites run: they open real windows.
- Keep the UI text, code and docs in English.
- Keep changes focused; describe what you changed and why.

## Themes
A new theme must be added in three places that a unit test keeps in step:
`ui/js/util.js` (`U.THEMES`), `src-tauri/src/themes.rs` and `ui/css/themes.css`.

## Reporting bugs
Open an issue with your Windows version, what you expected and what happened.

## License
By contributing you agree that your work is released under the GPL-3.0 (see `LICENSE`).
