// Local test server for the 4RT end-to-end run. Binds to 127.0.0.1 only.
// Content is a deterministic pseudo-random pattern, so any byte at any offset
// can be verified without storing files.
const http = require('http');
const crypto = require('crypto');

const PAT_LEN = 1000003; // prime: block boundaries never line up with the pattern
const PAT = Buffer.alloc(PAT_LEN);
{
  let x = 0x9e3779b9 >>> 0;
  for (let i = 0; i < PAT_LEN; i++) {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    PAT[i] = x & 0xff;
  }
}

function slice(start, endExclusive) {
  const n = endExclusive - start;
  const out = Buffer.allocUnsafe(n);
  let pos = start % PAT_LEN;
  let o = 0;
  while (o < n) {
    const take = Math.min(n - o, PAT_LEN - pos);
    PAT.copy(out, o, pos, pos + take);
    o += take;
    pos = 0;
  }
  return out;
}

function expectedHash(size) {
  const h = crypto.createHash('sha256');
  const CH = 1 << 20;
  for (let p = 0; p < size; p += CH) h.update(slice(p, Math.min(size, p + CH)));
  return h.digest('hex');
}

function start(port) {
  const log = [];
  const hits = new Map(); // key -> number of responses started
  let inflight = 0;
  let maxInflight = 0;

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const q = u.searchParams;
    const rec = {
      method: req.method,
      path: u.pathname,
      query: u.search,
      range: req.headers.range || null,
      cookie: req.headers.cookie || null,
      referer: req.headers.referer || null,
      ua: req.headers['user-agent'] || null,
      t: Date.now(),
    };
    log.push(rec);

    let m;
    if ((m = u.pathname.match(/^\/status\/(\d+)$/))) {
      res.writeHead(parseInt(m[1], 10), { 'Content-Type': 'text/plain' });
      res.end('status ' + m[1]);
      return;
    }
    if (u.pathname === '/html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body>not a file</body></html>');
      return;
    }
    if (u.pathname.startsWith('/redirect')) {
      res.writeHead(302, { Location: q.get('to') || '/' });
      res.end();
      return;
    }
    if (!(m = u.pathname.match(/^\/file\/(\d+)\/(.+)$/))) {
      res.writeHead(404);
      res.end();
      return;
    }

    const size = parseInt(m[1], 10);
    const rate = parseInt(q.get('rate') || '0', 10); // KB/s per connection
    const norange = q.has('norange');
    const lie200 = q.has('lie200');
    const dropAfter = parseInt(q.get('drop') || '0', 10);
    const dropTimes = parseInt(q.get('times') || '0', 10);
    const cd = q.get('cd');
    const ct = q.get('ct') || 'application/octet-stream';
    const key = u.pathname + u.search;
    const nth = (hits.get(key) || 0) + 1;
    hits.set(key, nth);

    const headers = { 'Content-Type': ct, 'Cache-Control': 'no-store' };
    if (cd) headers['Content-Disposition'] = cd;
    if (!norange) headers['Accept-Ranges'] = 'bytes';

    let start = 0;
    let end = size - 1;
    let status = 200;
    const rangeHdr = req.headers.range;
    if (rangeHdr && !norange && !lie200) {
      const r = /^bytes=(\d*)-(\d*)$/.exec(rangeHdr);
      if (r) {
        if (r[1] === '') {
          start = Math.max(0, size - parseInt(r[2], 10));
        } else {
          start = parseInt(r[1], 10);
          if (r[2] !== '') end = Math.min(end, parseInt(r[2], 10));
        }
        if (start >= size || start > end) {
          res.writeHead(416, { 'Content-Range': `bytes */${size}` });
          res.end();
          return;
        }
        status = 206;
        headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
      }
    }
    headers['Content-Length'] = String(end - start + 1);
    res.writeHead(status, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    const failThis = dropAfter > 0 && nth <= dropTimes;
    inflight++;
    maxInflight = Math.max(maxInflight, inflight);
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        inflight--;
      }
    };
    res.on('close', finish);

    let pos = start;
    let sent = 0;
    const chunk = rate ? 32 * 1024 : 256 * 1024;
    const t0 = Date.now();
    const step = () => {
      if (res.destroyed || res.writableEnded) return finish();
      if (pos > end) {
        res.end();
        return finish();
      }
      if (failThis && sent >= dropAfter) {
        res.socket.destroy();
        return finish();
      }
      let n = Math.min(chunk, end - pos + 1);
      if (failThis) n = Math.min(n, dropAfter - sent);
      const buf = slice(pos, pos + n);
      pos += n;
      sent += n;
      const ok = res.write(buf);
      let delay = 0;
      if (rate) {
        const due = t0 + (sent / (rate * 1024)) * 1000;
        delay = Math.max(0, due - Date.now());
      }
      const next = () => (delay > 0 ? setTimeout(step, delay) : setImmediate(step));
      if (!ok) res.once('drain', next);
      else next();
    };
    step();
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () =>
      resolve({
        port,
        log,
        resetLog: () => (log.length = 0),
        maxInflight: () => maxInflight,
        resetInflight: () => (maxInflight = 0),
        close: () => new Promise((r) => server.close(() => r())),
        closeAllConnections: () => server.closeAllConnections && server.closeAllConnections(),
      })
    );
  });
}

module.exports = { start, expectedHash, slice };
