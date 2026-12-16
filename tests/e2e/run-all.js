// Runs the end-to-end suites one after the other (they share ports and the app's single-instance lock).
//   node tests/e2e/run-all.js              every suite
//   node tests/e2e/run-all.js ext ui       only those
const path = require('path');
const { spawnSync } = require('child_process');

const SUITES = {
  http: ['run.js', 'download engine, queue, persistence, local bridge'],
  torrent: ['torrent_e2e.js', 'magnet links and .torrent files'],
  ui: ['ui_e2e.js', 'the real window: Add dialog, inspector, settings'],
  ext: ['ext_e2e.js', 'the browser extension against the real app'],
  idm: ['idm_e2e.js', 'IDM-style windows, compact list, checksum, scheduler, "when done"'],
};

const wanted = process.argv.slice(2);
const names = wanted.length ? wanted : Object.keys(SUITES);
const unknown = names.filter((n) => !SUITES[n]);
if (unknown.length) {
  console.error(`Unknown suite: ${unknown.join(', ')}. Choose from: ${Object.keys(SUITES).join(', ')}`);
  process.exit(2);
}

const failed = [];
for (const name of names) {
  console.log(`\n######## ${name}: ${SUITES[name][1]}`);
  const r = spawnSync(process.execPath, [path.join(__dirname, SUITES[name][0])], { stdio: 'inherit' });
  if (r.status !== 0) failed.push(name);
}
console.log(failed.length ? `\nFAILED: ${failed.join(', ')}` : '\nAll suites passed.');
process.exit(failed.length ? 1 : 0);
