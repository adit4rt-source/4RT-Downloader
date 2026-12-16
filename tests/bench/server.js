// Loopback file server for the speed benchmark. Runs in its own process so serving never
// competes with the benchmark driver for the event loop.
//
//   node server.js <port>
//
// GET /<name>?size=<bytes>&run=<id>[&cap=<B/s>][&ttfb=<ms>][&slow=<n>&slowcap=<B/s>][&stall=<n>]
//   size     file size; the content is a fixed pseudo-random pattern (see pattern.js)
//   cap      each response is paced to this many bytes per second (a server that limits
//            every connection, like many file hosts and CDNs)
//   ttfb     every request waits this long before the answer starts (distance to the server)
//   slow     the n-th data request of the run (1-based, the 0-0 probe not counted) is served at
//            `slowcap` instead: one bad connection among good ones
//   stall    the n-th data request sends its headers and then nothing (a dead connection)
// GET /stats?run=<id>  what the server saw for that run (times are epoch milliseconds)
const http = require('http');
const { byteAt, fill } = require('./pattern');

const port = Number(process.argv[2] || 18095);
const now = () => performance.timeOrigin + performance.now();
const runs = new Map();
let socketSeq = 0;

function runStats(id) {
  if (!runs.has(id)) {
    runs.set(id, { requests: 0, dataRequests: 0, sockets: new Set(), firstRequest: 0, firstData: 0, lastByte: 0, bytes: 0, ranges: [] });
  }
  return runs.get(id);
}

const SLICE = 256 * 1024;
const scratch = Buffer.alloc(SLICE);

function send(res, st, start, end, cap) {
  let pos = start;
  const finish = () => {
    st.lastByte = now();
    res.end();
  };
  if (!cap) {
    const pump = () => {
      while (pos <= end) {
        const n = Math.min(SLICE, end + 1 - pos);
        const piece = Buffer.allocUnsafe(n);
        fill(piece, pos);
        pos += n;
        st.bytes += n;
        if (!st.firstData) st.firstData = now();
        if (!res.write(piece)) return res.once('drain', pump);
      }
      finish();
    };
    return pump();
  }
  // Paced: a small token bucket per response, topped up every 10 ms.
  let allowance = 0;
  let last = now();
  let waiting = false;
  const timer = setInterval(() => {
    if (res.destroyed) return clearInterval(timer);
    if (waiting) return;
    const t = now();
    allowance = Math.min(allowance + ((t - last) / 1000) * cap, cap * 0.05 + 16384);
    last = t;
    while (allowance >= 1 && pos <= end) {
      const n = Math.min(SLICE, end + 1 - pos, Math.floor(allowance));
      fill(scratch, pos, n);
      const ok = res.write(Buffer.from(scratch.subarray(0, n)));
      pos += n;
      allowance -= n;
      st.bytes += n;
      if (!st.firstData) st.firstData = now();
      if (!ok) {
        waiting = true;
        res.once('drain', () => (waiting = false));
        break;
      }
    }
    if (pos > end) {
      clearInterval(timer);
      finish();
    }
  }, 10);
  res.on('close', () => clearInterval(timer));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const q = url.searchParams;
  if (url.pathname === '/stats') {
    const st = runs.get(q.get('run')) || null;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(st && { ...st, sockets: st.sockets.size }));
  }
  const size = Number(q.get('size'));
  if (!size) {
    res.writeHead(404);
    return res.end('missing');
  }
  const st = runStats(q.get('run') || '-');
  st.requests++;
  if (!st.firstRequest) st.firstRequest = now();
  if (!req.socket.__id) req.socket.__id = ++socketSeq;
  st.sockets.add(req.socket.__id);

  let start = 0;
  let end = size - 1;
  const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
  const probe = m && m[1] === '0' && m[2] === '0';
  let cap = Number(q.get('cap') || 0);
  let stall = false;
  if (!probe && req.method !== 'HEAD') {
    st.dataRequests++;
    if (Number(q.get('slow')) === st.dataRequests) cap = Number(q.get('slowcap') || 100 * 1024);
    if (Number(q.get('stall')) === st.dataRequests) stall = true;
  }
  const answer = () => {
    const headers = { 'Accept-Ranges': 'bytes', 'Content-Type': 'application/octet-stream' };
    if (m) {
      start = Number(m[1]);
      end = m[2] ? Math.min(Number(m[2]), end) : end;
      if (start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` });
        return res.end();
      }
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
    } else {
      res.writeHead(200, { ...headers, 'Content-Length': size });
    }
    if (!probe) st.ranges.push([start, end, cap]);
    if (req.method === 'HEAD') return res.end();
    if (stall) {
      res.flushHeaders();
      return; // never sends the body; the client has to give up on this connection
    }
    send(res, st, start, end, cap);
  };
  const ttfb = Number(q.get('ttfb') || 0);
  if (ttfb) setTimeout(answer, ttfb);
  else answer();
});
server.keepAliveTimeout = 60000;
server.listen(port, '127.0.0.1', () => console.log(`ready ${port}`));
// Unused but keeps byteAt exported for checks in the driver.
void byteAt;
