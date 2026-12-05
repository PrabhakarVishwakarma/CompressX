// The .cx container format.
//
//   offset  size  field
//   0       2     magic "CX"
//   2       1     format version (1)
//   3       1     method (see METHOD)
//   4       4     CRC-32 of the original bytes
//   8       8     original size (u64, little-endian)
//   16      2     name length N, then N bytes UTF-8 file name
//   ..      1     MIME length M, then M bytes ASCII MIME type
//   ..      ..    method-specific payload

import { ByteWriter, ByteReader } from './algorithms/bitio.js';

export const VERSION = 1;
export const EXTENSION = '.cx';

export const METHOD = {
  LZH: 1, // LZ77 + Huffman (general files)
  IMAGE: 2, // DCT image codec (Phase 2)
  VIDEO: 3, // I/P-frame video codec (Phase 3)
};

export const METHOD_NAMES = {
  [METHOD.LZH]: 'LZ77 + Huffman',
  [METHOD.IMAGE]: 'DCT image',
  [METHOD.VIDEO]: 'I/P-frame video',
};

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** Standard CRC-32 (same polynomial as ZIP/PNG). */
export function crc32(data, crc = 0) {
  let c = ~crc >>> 0;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export function packFile({ method, name = 'file', mime = '', crc, originalSize, payload }) {
  const nameBytes = enc.encode(name).subarray(0, 0xffff);
  const mimeBytes = enc.encode(mime).subarray(0, 0xff);
  const w = new ByteWriter(payload.length + nameBytes.length + mimeBytes.length + 32);
  w.u8(0x43); // C
  w.u8(0x58); // X
  w.u8(VERSION);
  w.u8(method);
  w.u32(crc);
  w.u32(originalSize % 0x100000000);
  w.u32(Math.floor(originalSize / 0x100000000));
  w.u16(nameBytes.length);
  w.bytes(nameBytes);
  w.u8(mimeBytes.length);
  w.bytes(mimeBytes);
  w.bytes(payload);
  return w.finish();
}

export function isCxFile(bytes) {
  return bytes.length >= 4 && bytes[0] === 0x43 && bytes[1] === 0x58;
}

export function unpackFile(bytes) {
  if (!isCxFile(bytes)) throw new Error('Not a CompressX (.cx) file');
  const r = new ByteReader(bytes, 2);
  const version = r.u8();
  if (version !== VERSION) throw new Error(`Unsupported .cx version ${version}`);
  const method = r.u8();
  const crc = r.u32();
  const lo = r.u32();
  const hi = r.u32();
  const originalSize = hi * 0x100000000 + lo;
  const name = dec.decode(r.bytes(r.u16()));
  const mime = dec.decode(r.bytes(r.u8()));
  const payload = bytes.subarray(r.pos);
  return { version, method, crc, originalSize, name, mime, payload };
}
