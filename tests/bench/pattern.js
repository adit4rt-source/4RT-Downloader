// The benchmark's file content: byte `o` of every file is PATTERN[o % PATTERN.length].
// The pattern length is odd so blocks never line up with it, and a block written at the
// wrong offset changes the file's hash.
const crypto = require('crypto');

const LEN = 4 * 1024 * 1024 + 7;
const PATTERN = Buffer.alloc(LEN);
let x = 0x2545f491;
for (let i = 0; i < LEN; i++) {
  x = (x * 1103515245 + 12345) & 0x7fffffff;
  PATTERN[i] = x >> 16;
}

const byteAt = (o) => PATTERN[o % LEN];

/** Fills `buf[0..n)` with the content starting at file offset `offset`. */
function fill(buf, offset, n = buf.length) {
  let done = 0;
  let p = offset % LEN;
  while (done < n) {
    const take = Math.min(n - done, LEN - p);
    PATTERN.copy(buf, done, p, p + take);
    done += take;
    p = 0;
  }
  return buf;
}

/** sha256 of a whole file of `size` bytes. */
function expectedHash(size) {
  const h = crypto.createHash('sha256');
  const chunk = Buffer.allocUnsafe(8 * 1024 * 1024);
  for (let o = 0; o < size; o += chunk.length) {
    const n = Math.min(chunk.length, size - o);
    h.update(fill(chunk, o, n).subarray(0, n));
  }
  return h.digest('hex');
}

module.exports = { byteAt, fill, expectedHash };
