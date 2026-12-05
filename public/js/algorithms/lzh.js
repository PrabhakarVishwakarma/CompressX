// LZH = LZ77 followed by Huffman coding (the general-purpose pipeline).
//
// Input is split into 1 MB blocks. Each block is LZ77-tokenised, then each of
// its five token streams is Huffman-coded separately. If a block does not
// shrink (e.g. already-compressed JPEG/MP4/ZIP data) it is stored raw, so
// output is never much larger than input.
//
// Payload layout:
//   u32 blockCount
//   per block: u8 mode (0 = stored, 1 = LZH), u32 rawLength, u32 dataLength, data
// LZH block data:
//   u32 tokenCount, then 5 streams (flags, lits, lens, distHi, distLo), each:
//   u8 mode (0 = raw, 1 = Huffman), u32 length, bytes

import { ByteWriter, ByteReader } from './bitio.js';
import { huffmanEncode, huffmanDecode } from './huffman.js';
import { lz77Encode, lz77Decode } from './lz77.js';

export const BLOCK_SIZE = 1 << 20;
const STREAMS = ['flags', 'lits', 'lens', 'distHi', 'distLo'];

function writeStream(w, bytes) {
  const huff = huffmanEncode(bytes);
  if (huff.length < bytes.length + 4) {
    w.u8(1);
    w.u32(huff.length);
    w.bytes(huff);
  } else {
    w.u8(0);
    w.u32(bytes.length);
    w.bytes(bytes);
  }
}

function readStream(r) {
  const mode = r.u8();
  const len = r.u32();
  const bytes = r.bytes(len);
  if (mode === 0) return bytes;
  if (mode === 1) return huffmanDecode(bytes);
  throw new Error('Corrupt stream header');
}

function encodeBlock(block, level, stats) {
  const s = lz77Encode(block, level);
  stats.literals += s.lits.length;
  stats.matches += s.lens.length;
  const w = new ByteWriter(block.length >>> 1);
  w.u32(s.tokens);
  for (const name of STREAMS) writeStream(w, s[name]);
  return w.finish();
}

function decodeBlock(data, rawLength) {
  const r = new ByteReader(data);
  const tokens = r.u32();
  const streams = { tokens };
  for (const name of STREAMS) streams[name] = readStream(r);
  return lz77Decode(streams, rawLength);
}

/**
 * Compresses bytes with LZ77 + Huffman.
 * @param {Uint8Array} data
 * @param {{level?: string, onProgress?: (done: number, total: number) => void}} opts
 * @returns {{payload: Uint8Array, stats: {literals: number, matches: number, storedBlocks: number}}}
 */
export function lzhCompress(data, opts = {}) {
  const { level = 'balanced', onProgress } = opts;
  const stats = { literals: 0, matches: 0, storedBlocks: 0 };
  const blockCount = Math.ceil(data.length / BLOCK_SIZE);
  const w = new ByteWriter(Math.min(data.length, 1 << 24) + 64);
  w.u32(blockCount);

  for (let b = 0; b < blockCount; b++) {
    const block = data.subarray(b * BLOCK_SIZE, Math.min(data.length, (b + 1) * BLOCK_SIZE));
    const enc = encodeBlock(block, level, stats);
    if (enc.length < block.length) {
      w.u8(1);
      w.u32(block.length);
      w.u32(enc.length);
      w.bytes(enc);
    } else {
      stats.storedBlocks++;
      w.u8(0);
      w.u32(block.length);
      w.u32(block.length);
      w.bytes(block);
    }
    if (onProgress) onProgress(Math.min(data.length, (b + 1) * BLOCK_SIZE), data.length);
  }
  return { payload: w.finish(), stats };
}

/**
 * Reverses lzhCompress.
 * @param {Uint8Array} payload
 * @param {number} originalSize
 */
export function lzhDecompress(payload, originalSize, onProgress) {
  const r = new ByteReader(payload);
  const blockCount = r.u32();
  const out = new Uint8Array(originalSize);
  let o = 0;
  for (let b = 0; b < blockCount; b++) {
    const mode = r.u8();
    const rawLength = r.u32();
    const dataLength = r.u32();
    const data = r.bytes(dataLength);
    if (o + rawLength > originalSize) throw new Error('Corrupt file (size mismatch)');
    if (mode === 0) {
      if (dataLength !== rawLength) throw new Error('Corrupt stored block');
      out.set(data, o);
    } else if (mode === 1) {
      out.set(decodeBlock(data, rawLength), o);
    } else {
      throw new Error('Unknown block type');
    }
    o += rawLength;
    if (onProgress) onProgress(o, originalSize);
  }
  if (o !== originalSize) throw new Error('Corrupt file (size mismatch)');
  return out;
}
