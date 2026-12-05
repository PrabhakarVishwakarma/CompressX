// LZ77 dictionary coder, written from scratch.
//
// - 4 KB sliding search window
// - 3-byte XOR-shift hash with hash chains (head/prev arrays) to find
//   candidate matches quickly
// - Lazy evaluation: before emitting a match at position i, check whether
//   position i+1 has a longer one; if so emit a literal and take that instead.
//
// Output is split into separate byte streams so each can be Huffman-coded
// with its own statistics (similar in spirit to DEFLATE):
//   flags   1 bit per token (1 = match, 0 = literal), MSB-first
//   lits    literal bytes
//   lens    match length - MIN_MATCH (0..255)
//   distHi  (distance - 1) >> 8      (0..15 for a 4 KB window)
//   distLo  (distance - 1) & 0xff

export const WINDOW_SIZE = 4096;
export const MIN_MATCH = 3;
export const MAX_MATCH = 258;

const HASH_BITS = 15;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
const WINDOW_MASK = WINDOW_SIZE - 1;

/** Effort presets: how many chain entries to try and when to stop early. */
export const LEVELS = {
  fast: { maxChain: 16, goodLen: 32, lazy: false },
  balanced: { maxChain: 128, goodLen: 128, lazy: true },
  max: { maxChain: 1024, goodLen: MAX_MATCH, lazy: true },
};

function hash3(d, i) {
  // XOR-shift mix of three bytes.
  let h = (d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2];
  h ^= h >>> 7;
  return h & HASH_MASK;
}

class Streams {
  constructor(n) {
    this.flags = new Uint8Array((n >>> 3) + 1);
    this.lits = new Uint8Array(n);
    this.lens = new Uint8Array((n / MIN_MATCH) | 0 || 1);
    this.distHi = new Uint8Array(this.lens.length);
    this.distLo = new Uint8Array(this.lens.length);
    this.tokens = 0;
    this.nLit = 0;
    this.nMatch = 0;
  }

  literal(b) {
    this.lits[this.nLit++] = b;
    this.tokens++;
  }

  match(len, dist) {
    const t = this.tokens++;
    this.flags[t >>> 3] |= 0x80 >>> (t & 7);
    const m = this.nMatch++;
    this.lens[m] = len - MIN_MATCH;
    this.distHi[m] = (dist - 1) >>> 8;
    this.distLo[m] = (dist - 1) & 0xff;
  }

  result() {
    return {
      tokens: this.tokens,
      flags: this.flags.subarray(0, (this.tokens + 7) >>> 3),
      lits: this.lits.subarray(0, this.nLit),
      lens: this.lens.subarray(0, this.nMatch),
      distHi: this.distHi.subarray(0, this.nMatch),
      distLo: this.distLo.subarray(0, this.nMatch),
    };
  }
}

export function lz77Encode(data, level = 'balanced') {
  const { maxChain, goodLen, lazy } = LEVELS[level] || LEVELS.balanced;
  const n = data.length;
  const out = new Streams(n);

  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prev = new Int32Array(WINDOW_SIZE).fill(-1);

  const insert = (i) => {
    if (i + MIN_MATCH > n) return;
    const h = hash3(data, i);
    prev[i & WINDOW_MASK] = head[h];
    head[h] = i;
  };

  // Longest match for position i among earlier positions in the window.
  let bestDist = 0;
  const findMatch = (i) => {
    let bestLen = 0;
    bestDist = 0;
    if (i + MIN_MATCH > n) return 0;
    const limit = Math.min(MAX_MATCH, n - i);
    const minPos = i - WINDOW_SIZE;
    let cand = head[hash3(data, i)];
    let chain = maxChain;
    while (cand > minPos && cand >= 0 && chain-- > 0) {
      // Quick reject: the byte that would extend the best match must agree.
      if (data[cand + bestLen] === data[i + bestLen] && data[cand] === data[i]) {
        let len = 0;
        while (len < limit && data[cand + len] === data[i + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          bestDist = i - cand;
          if (len >= goodLen || len === limit) break;
        }
      }
      cand = prev[cand & WINDOW_MASK];
    }
    return bestLen >= MIN_MATCH ? bestLen : 0;
  };

  let i = 0;
  while (i < n) {
    const len = findMatch(i);
    const dist = bestDist;

    if (len && lazy && len < goodLen && i + 1 < n) {
      insert(i); // so position i+1 can match against i
      const nextLen = findMatch(i + 1);
      const nextDist = bestDist;
      if (nextLen > len) {
        // Better match one byte later: emit a literal, then take that match.
        out.literal(data[i]);
        i++;
        out.match(nextLen, nextDist);
        for (let k = 0; k < nextLen; k++) insert(i + k);
        i += nextLen;
      } else {
        out.match(len, dist);
        for (let k = 1; k < len; k++) insert(i + k); // i already inserted
        i += len;
      }
      continue;
    }

    if (len) {
      out.match(len, dist);
      for (let k = 0; k < len; k++) insert(i + k);
      i += len;
    } else {
      out.literal(data[i]);
      insert(i);
      i++;
    }
  }

  return out.result();
}

export function lz77Decode(streams, outLength) {
  const { tokens, flags, lits, lens, distHi, distLo } = streams;
  const out = new Uint8Array(outLength);
  let o = 0, li = 0, mi = 0;

  for (let t = 0; t < tokens; t++) {
    if (flags[t >>> 3] & (0x80 >>> (t & 7))) {
      if (mi >= lens.length) throw new Error('Corrupt LZ77 data');
      const len = lens[mi] + MIN_MATCH;
      const dist = ((distHi[mi] << 8) | distLo[mi]) + 1;
      mi++;
      let src = o - dist;
      if (src < 0 || o + len > outLength) throw new Error('Corrupt LZ77 data');
      // Byte-by-byte copy so overlapping matches (dist < len) work.
      for (let k = 0; k < len; k++) out[o++] = out[src++];
    } else {
      if (li >= lits.length || o >= outLength) throw new Error('Corrupt LZ77 data');
      out[o++] = lits[li++];
    }
  }
  if (o !== outLength) throw new Error('Corrupt LZ77 data (length mismatch)');
  return out;
}
