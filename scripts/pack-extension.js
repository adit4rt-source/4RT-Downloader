#!/usr/bin/env node
// Packs the browser extension for stores and for the GitHub release:
//   dist/extension/4rt-downloader-chrome-<version>.zip   Chrome, Edge, Brave, Opera, Vivaldi
//   dist/extension/4rt-downloader-firefox-<version>.zip  Firefox (an event page instead of a service worker)
// No dependencies: the zip files are written here. Run: node scripts/pack-extension.js
"use strict";
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const SRC = path.join(__dirname, "..", "extension");
const OUT = path.join(__dirname, "..", "dist", "extension");
const BACKGROUND = ["sites.js", "shared.js", "background.js"];

function crc32(buf) {
  let c;
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = (crc ^ buf[i]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function walk(dir, prefix = "") {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(path.join(dir, e.name), rel));
    else out.push(rel);
  }
  return out;
}

/** A zip with fixed timestamps, so packing the same files twice gives the same bytes. */
function zip(entries) {
  const DOS_TIME = 0;
  const DOS_DATE = (2026 - 1980) << 9 | (1 << 5) | 1;
  const locals = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const packed = zlib.deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, packed);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(8, 10);
    cen.writeUInt16LE(DOS_TIME, 12);
    cen.writeUInt16LE(DOS_DATE, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(packed.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += local.length + nameBuf.length + packed.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

function manifestFor(target, chrome) {
  const m = JSON.parse(JSON.stringify(chrome));
  if (target === "firefox") {
    delete m.minimum_chrome_version;
    m.background = { scripts: BACKGROUND };
    m.browser_specific_settings = {
      gecko: { id: "4rt-bridge@4rt-downloader", strict_min_version: "128.0", data_collection_permissions: { required: ["none"] } },
    };
  }
  return m;
}

function build(target) {
  const chromeManifest = JSON.parse(fs.readFileSync(path.join(SRC, "manifest.json"), "utf8"));
  const entries = walk(SRC).map((name) => ({
    name,
    data: name === "manifest.json" ? Buffer.from(JSON.stringify(manifestFor(target, chromeManifest), null, 2) + "\n") : fs.readFileSync(path.join(SRC, name)),
  }));
  fs.mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, `4rt-downloader-${target}-${chromeManifest.version}.zip`);
  fs.writeFileSync(file, zip(entries));
  return { file, count: entries.length };
}

if (require.main === module) {
  for (const target of ["chrome", "firefox"]) {
    const { file, count } = build(target);
    console.log(`${path.relative(process.cwd(), file)}  (${count} files, ${fs.statSync(file).size} bytes)`);
  }
}
module.exports = { build, manifestFor, zip, crc32 };
