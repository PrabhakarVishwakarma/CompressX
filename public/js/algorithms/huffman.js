// Canonical Huffman coding over the byte alphabet (0-255), written from scratch.
//
// Encoder: count byte frequencies -> build the optimal tree with a binary
// min-heap -> derive code lengths (limited to 15 bits) -> assign canonical codes.
// Decoder: two-level lookup table. A 512-entry primary table (9 bits) decodes
// most symbols in a single O(1) lookup; longer codes jump to small sub-tables.
//
// Encoded layout:
//   u32  symbol count (number of bytes in the original stream)
//   128B code lengths, two 4-bit lengths per byte (only if count > 0)
//   ...  MSB-first bitstream of codes

import { BitWriter, BitReader, ByteWriter, ByteReader } from './bitio.js';

export const MAX_CODE_LEN = 15;
const PRIMARY_BITS = 9;
const PRIMARY_SIZE = 1 << PRIMARY_BITS; // 512

/** Binary min-heap of node ids ordered by weight (ties broken by id for determinism). */
class MinHeap {
  constructor(weights) {
    this.w = weights;
    this.items = [];
  }

  get size() {
    return this.items.length;
  }

  less(a, b) {
    const wa = this.w[a], wb = this.w[b];
    return wa < wb || (wa === wb && a < b);
  }

  push(id) {
    const h = this.items;
    h.push(id);
    let i = h.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.less(h[i], h[parent])) break;
      [h[i], h[parent]] = [h[parent], h[i]];
      i = parent;
    }
  }

  pop() {
    const h = this.items;
    const top = h[0];
    const last = h.pop();
    if (h.length > 0) {
      h[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < h.length && this.less(h[l], h[m])) m = l;
        if (r < h.length && this.less(h[r], h[m])) m = r;
        if (m === i) break;
        [h[i], h[m]] = [h[m], h[i]];
        i = m;
      }
    }
    return top;
  }
}

/** Byte frequency table (256 counts). Exported for the statistics chart. */
export function byteFrequencies(data) {
  const freq = new Uint32Array(256);
  for (let i = 0; i < data.length; i++) freq[data[i]]++;
  return freq;
}

/** Builds Huffman code lengths from frequencies, limited to MAX_CODE_LEN bits. */
export function buildCodeLengths(freq) {
  const lengths = new Uint8Array(256);
  let f = Array.from(freq);

  const used = [];
  for (let s = 0; s < 256; s++) if (f[s] > 0) used.push(s);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    lengths[used[0]] = 1;
    return lengths;
  }

  for (;;) {
    // Nodes 0..255 are leaves; internal nodes are appended after them.
    const weight = f.slice();
    const left = [], right = [];
    const heap = new MinHeap(weight);
    for (const s of used) heap.push(s);

    while (heap.size > 1) {
      const a = heap.pop();
      const b = heap.pop();
      const id = weight.length;
      weight.push(weight[a] + weight[b]);
      left[id] = a;
      right[id] = b;
      heap.push(id);
    }

    // Walk the tree to get each leaf's depth.
    const root = heap.pop();
    let maxLen = 0;
    const stack = [[root, 0]];
    while (stack.length) {
      const [node, depth] = stack.pop();
      if (node < 256) {
        lengths[node] = depth;
        if (depth > maxLen) maxLen = depth;
      } else {
        stack.push([left[node], depth + 1], [right[node], depth + 1]);
      }
    }

    if (maxLen <= MAX_CODE_LEN) return lengths;

    // Too deep: flatten the distribution and rebuild.
    f = f.map((x) => (x > 0 ? Math.max(1, x >>> 1) : 0));
  }
}

/** Assigns canonical codes from code lengths (same scheme as DEFLATE). */
export function canonicalCodes(lengths) {
  const blCount = new Uint16Array(MAX_CODE_LEN + 1);
  for (let s = 0; s < 256; s++) if (lengths[s]) blCount[lengths[s]]++;

  const nextCode = new Uint16Array(MAX_CODE_LEN + 2);
  let code = 0;
  for (let bits = 1; bits <= MAX_CODE_LEN; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }

  const codes = new Uint16Array(256);
  for (let s = 0; s < 256; s++) {
    const len = lengths[s];
    if (len) codes[s] = nextCode[len]++;
  }
  return codes;
}

export function huffmanEncode(data) {
  const header = new ByteWriter(132);
  header.u32(data.length);
  if (data.length === 0) return header.finish();

  const lengths = buildCodeLengths(byteFrequencies(data));
  const codes = canonicalCodes(lengths);

  for (let i = 0; i < 256; i += 2) header.u8(lengths[i] | (lengths[i + 1] << 4));

  const bw = new BitWriter(Math.ceil(data.length * 0.75) + 16);
  for (let i = 0; i < data.length; i++) {
    const s = data[i];
    bw.write(codes[s], lengths[s]);
  }
  const bits = bw.finish();

  const out = new Uint8Array(header.pos + bits.length);
  out.set(header.finish(), 0);
  out.set(bits, header.pos);
  return out;
}

/** Builds the two-level decoding tables from code lengths. */
function buildDecodeTables(lengths) {
  // Validate the code (Kraft inequality) so corrupt headers fail cleanly.
  let kraft = 0;
  for (let s = 0; s < 256; s++) {
    if (lengths[s] > MAX_CODE_LEN) throw new Error('Corrupt Huffman header');
    if (lengths[s]) kraft += 1 << (MAX_CODE_LEN - lengths[s]);
  }
  if (kraft > 1 << MAX_CODE_LEN) throw new Error('Corrupt Huffman header');

  const codes = canonicalCodes(lengths);

  const primSym = new Int32Array(PRIMARY_SIZE); // symbol, or sub-table offset
  const primLen = new Uint8Array(PRIMARY_SIZE); // code length; 0 = sub-table
  const primSub = new Uint8Array(PRIMARY_SIZE); // sub-table index bits

  // Pass 1: find how many extra bits each long-code prefix needs.
  for (let s = 0; s < 256; s++) {
    const len = lengths[s];
    if (len > PRIMARY_BITS) {
      const prefix = codes[s] >>> (len - PRIMARY_BITS);
      primSub[prefix] = Math.max(primSub[prefix], len - PRIMARY_BITS);
    }
  }

  // Allocate sub-tables contiguously.
  let subSize = 0;
  for (let p = 0; p < PRIMARY_SIZE; p++) {
    if (primSub[p]) {
      primSym[p] = subSize;
      subSize += 1 << primSub[p];
    }
  }
  const subSym = new Uint8Array(subSize);
  const subLen = new Uint8Array(subSize);

  // Pass 2: fill entries.
  for (let s = 0; s < 256; s++) {
    const len = lengths[s];
    if (!len) continue;
    const code = codes[s];
    if (len <= PRIMARY_BITS) {
      const start = code << (PRIMARY_BITS - len);
      const end = start + (1 << (PRIMARY_BITS - len));
      for (let i = start; i < end; i++) {
        primSym[i] = s;
        primLen[i] = len;
      }
    } else {
      const extra = len - PRIMARY_BITS;
      const prefix = code >>> extra;
      const sb = primSub[prefix];
      const low = code & ((1 << extra) - 1);
      const start = primSym[prefix] + (low << (sb - extra));
      const end = start + (1 << (sb - extra));
      for (let i = start; i < end; i++) {
        subSym[i] = s;
        subLen[i] = len;
      }
    }
  }

  return { primSym, primLen, primSub, subSym, subLen };
}

export function huffmanDecode(encoded) {
  const r = new ByteReader(encoded);
  const count = r.u32();
  const out = new Uint8Array(count);
  if (count === 0) return out;

  const lengths = new Uint8Array(256);
  for (let i = 0; i < 256; i += 2) {
    const b = r.u8();
    lengths[i] = b & 0x0f;
    lengths[i + 1] = b >>> 4;
  }

  const { primSym, primLen, primSub, subSym, subLen } = buildDecodeTables(lengths);
  const br = new BitReader(encoded.subarray(r.pos));

  for (let i = 0; i < count; i++) {
    const bits = br.peek(PRIMARY_BITS);
    const len = primLen[bits];
    if (len) {
      out[i] = primSym[bits];
      br.consume(len);
    } else {
      const sb = primSub[bits];
      if (!sb) throw new Error('Corrupt Huffman data');
      const base = primSym[bits];
      br.consume(PRIMARY_BITS);
      const idx = base + br.peek(sb);
      const l = subLen[idx];
      if (!l) throw new Error('Corrupt Huffman data');
      out[i] = subSym[idx];
      br.consume(l - PRIMARY_BITS);
    }
  }
  if (br.overrun) throw new Error('Corrupt Huffman data (stream too short)');
  return out;
}
