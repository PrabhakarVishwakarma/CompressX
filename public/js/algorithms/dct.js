// DCT-based lossy image codec (JPEG-style), written from scratch.
//
// Encode pipeline:
//   RGBA pixels
//   -> RGB to YCbCr colour space
//   -> 4:2:0 chroma subsampling (Cb, Cr stored at half width and height)
//   -> split each plane into 8x8 blocks (edges padded by repeating pixels)
//   -> 2-D Discrete Cosine Transform per block
//   -> quantisation with the standard JPEG tables, scaled by quality (1-100)
//   -> zigzag scan (low to high frequency)
//   -> DC delta coding + run-length coding of zero AC coefficients
//   -> the resulting streams are packed with LZ77 + Huffman (lzh.js)
// Alpha (transparency), if present, is stored losslessly with LZ77 + Huffman.
//
// Payload layout:
//   u32 width, u32 height, u8 quality, u8 flags (bit 0 = has alpha)
//   stream "runs", stream "values", [stream "alpha"]
//   each stream: u32 rawLength, u32 packedLength, LZH payload

import { ByteWriter, ByteReader } from './bitio.js';
import { lzhCompress, lzhDecompress } from './lzh.js';

export const MAX_PIXELS = 50_000_000;
export const EOB = 63; // end-of-block marker in the runs stream (real runs are 0..62)

// Zigzag order: ZIGZAG[k] = row-major index of the k-th coefficient.
export const ZIGZAG = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
]);

// Standard JPEG quantisation tables (ITU-T T.81 Annex K), row-major.
export const LUMA_Q = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55,
  14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92,
  49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];
export const CHROMA_Q = [
  17, 18, 24, 47, 99, 99, 99, 99, 18, 21, 26, 66, 99, 99, 99, 99,
  24, 26, 56, 99, 99, 99, 99, 99, 47, 66, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
  99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99, 99,
];

/** Scales a base table by quality using the IJG (libjpeg) formula. */
export function quantTable(base, quality) {
  const q = Math.min(100, Math.max(1, quality | 0));
  const scale = q < 50 ? 5000 / q : 200 - 2 * q;
  return Float32Array.from(base, (v) => Math.min(255, Math.max(1, Math.floor((v * scale + 50) / 100))));
}

// DCT basis: T[u*8 + x] = 0.5 * C(u) * cos((2x + 1) * u * PI / 16)
const T = new Float32Array(64);
for (let u = 0; u < 8; u++) {
  const c = u === 0 ? Math.SQRT1_2 : 1;
  for (let x = 0; x < 8; x++) T[u * 8 + x] = 0.5 * c * Math.cos(((2 * x + 1) * u * Math.PI) / 16);
}

const tmp = new Float32Array(64);

/** Forward 8x8 DCT (separable): out = T * block * T^T. */
export function fdct(block, out) {
  for (let y = 0; y < 8; y++) {
    for (let u = 0; u < 8; u++) {
      let s = 0;
      for (let x = 0; x < 8; x++) s += T[u * 8 + x] * block[y * 8 + x];
      tmp[y * 8 + u] = s;
    }
  }
  for (let u = 0; u < 8; u++) {
    for (let v = 0; v < 8; v++) {
      let s = 0;
      for (let y = 0; y < 8; y++) s += T[v * 8 + y] * tmp[y * 8 + u];
      out[v * 8 + u] = s;
    }
  }
}

/** Inverse 8x8 DCT: out = T^T * coeffs * T. */
export function idct(coeffs, out) {
  for (let v = 0; v < 8; v++) {
    for (let x = 0; x < 8; x++) {
      let s = 0;
      for (let u = 0; u < 8; u++) s += T[u * 8 + x] * coeffs[v * 8 + u];
      tmp[v * 8 + x] = s;
    }
  }
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      let s = 0;
      for (let v = 0; v < 8; v++) s += T[v * 8 + y] * tmp[v * 8 + x];
      out[y * 8 + x] = s;
    }
  }
}

export const clamp255 = (v) => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));

/** RGBA -> Y (full size), Cb and Cr (half size). */
export function toPlanes(rgba, w, h) {
  const n = w * h;
  const Y = new Float32Array(n);
  const cbFull = new Float32Array(n);
  const crFull = new Float32Array(n);
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
    Y[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    cbFull[i] = -0.168736 * r - 0.331264 * g + 0.5 * b + 128;
    crFull[i] = 0.5 * r - 0.418688 * g - 0.081312 * b + 128;
  }

  // 4:2:0 subsampling: average each 2x2 block of pixels.
  const cw = (w + 1) >> 1, ch = (h + 1) >> 1;
  const Cb = new Float32Array(cw * ch);
  const Cr = new Float32Array(cw * ch);
  for (let cy = 0; cy < ch; cy++) {
    for (let cx = 0; cx < cw; cx++) {
      let sb = 0, sr = 0, cnt = 0;
      for (let dy = 0; dy < 2; dy++) {
        const y = cy * 2 + dy;
        if (y >= h) continue;
        for (let dx = 0; dx < 2; dx++) {
          const x = cx * 2 + dx;
          if (x >= w) continue;
          sb += cbFull[y * w + x];
          sr += crFull[y * w + x];
          cnt++;
        }
      }
      Cb[cy * cw + cx] = sb / cnt;
      Cr[cy * cw + cx] = sr / cnt;
    }
  }
  return [
    { data: Y, w, h },
    { data: Cb, w: cw, h: ch },
    { data: Cr, w: cw, h: ch },
  ];
}

export function writeVarint(w, v) {
  let z = ((v << 1) ^ (v >> 31)) >>> 0; // signed -> unsigned (zigzag encoding)
  while (z >= 0x80) {
    w.u8((z & 0x7f) | 0x80);
    z >>>= 7;
  }
  w.u8(z);
}

function encodePlane(plane, qTable, runs, vals) {
  const { data, w, h } = plane;
  const bw = Math.ceil(w / 8), bh = Math.ceil(h / 8);
  const block = new Float32Array(64);
  const coef = new Float32Array(64);
  const zz = new Int32Array(64);
  let prevDC = 0;

  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      // Extract block, repeating edge pixels for padding; shift to -128..127.
      for (let y = 0; y < 8; y++) {
        const sy = Math.min(by * 8 + y, h - 1) * w;
        for (let x = 0; x < 8; x++) {
          block[y * 8 + x] = data[sy + Math.min(bx * 8 + x, w - 1)] - 128;
        }
      }
      fdct(block, coef);
      for (let k = 0; k < 64; k++) {
        const idx = ZIGZAG[k];
        zz[k] = Math.round(coef[idx] / qTable[idx]);
      }

      writeVarint(vals, zz[0] - prevDC);
      prevDC = zz[0];

      let run = 0;
      for (let k = 1; k < 64; k++) {
        if (zz[k] === 0) {
          run++;
        } else {
          runs.u8(run);
          writeVarint(vals, zz[k]);
          run = 0;
        }
      }
      runs.u8(EOB);
    }
  }
}

export class VarintReader {
  constructor(data) {
    this.d = data;
    this.p = 0;
  }
  next() {
    let z = 0, shift = 0, b;
    do {
      if (this.p >= this.d.length) throw new Error('Corrupt image data');
      b = this.d[this.p++];
      z |= (b & 0x7f) << shift;
      shift += 7;
    } while (b & 0x80 && shift < 35);
    z >>>= 0;
    return (z >>> 1) ^ -(z & 1);
  }
}

function decodePlane(w, h, qTable, runs, rp, vals) {
  const out = new Float32Array(w * h);
  const bw = Math.ceil(w / 8), bh = Math.ceil(h / 8);
  const coef = new Float32Array(64);
  const pix = new Float32Array(64);
  let prevDC = 0;

  for (let by = 0; by < bh; by++) {
    for (let bx = 0; bx < bw; bx++) {
      coef.fill(0);
      prevDC += vals.next();
      coef[0] = prevDC * qTable[0];
      let k = 1;
      for (;;) {
        if (rp.p >= runs.length) throw new Error('Corrupt image data');
        const r = runs[rp.p++];
        if (r === EOB) break;
        k += r;
        if (k > 63) throw new Error('Corrupt image data');
        const idx = ZIGZAG[k];
        coef[idx] = vals.next() * qTable[idx];
        k++;
      }
      idct(coef, pix);
      for (let y = 0; y < 8; y++) {
        const py = by * 8 + y;
        if (py >= h) break;
        for (let x = 0; x < 8; x++) {
          const px = bx * 8 + x;
          if (px >= w) break;
          out[py * w + px] = pix[y * 8 + x] + 128;
        }
      }
    }
  }
  return out;
}

/** Bilinear sample of a half-resolution chroma plane at full-resolution pixel (x, y). */
function sampleChroma(plane, cw, ch, x, y) {
  const fx = Math.min(Math.max((x - 0.5) / 2, 0), cw - 1);
  const fy = Math.min(Math.max((y - 0.5) / 2, 0), ch - 1);
  const x0 = fx | 0, y0 = fy | 0;
  const x1 = Math.min(x0 + 1, cw - 1), y1 = Math.min(y0 + 1, ch - 1);
  const tx = fx - x0, ty = fy - y0;
  const a = plane[y0 * cw + x0], b = plane[y0 * cw + x1];
  const c = plane[y1 * cw + x0], d = plane[y1 * cw + x1];
  return (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty;
}

function writeStream(w, bytes) {
  const { payload } = lzhCompress(bytes);
  w.u32(bytes.length);
  w.u32(payload.length);
  w.bytes(payload);
}

function readStream(r) {
  const raw = r.u32();
  const len = r.u32();
  return lzhDecompress(r.bytes(len), raw);
}

/**
 * Encodes RGBA pixels.
 * @param {{width: number, height: number, data: Uint8ClampedArray|Uint8Array}} image
 * @param {number} quality 1-100
 * @returns {Uint8Array} payload
 */
export function encodeImage({ width, height, data }, quality = 75) {
  if (!width || !height) throw new Error('Image has no pixels');
  if (width * height > MAX_PIXELS) throw new Error('Image is too large (max 50 megapixels)');
  if (data.length < width * height * 4) throw new Error('Pixel buffer is too small');
  quality = Math.min(100, Math.max(1, Math.round(quality)));

  let hasAlpha = false;
  for (let p = 3; p < data.length; p += 4) {
    if (data[p] !== 255) { hasAlpha = true; break; }
  }

  const planes = toPlanes(data, width, height);
  const qLuma = quantTable(LUMA_Q, quality);
  const qChroma = quantTable(CHROMA_Q, quality);

  const runs = new ByteWriter(width * height >> 2);
  const vals = new ByteWriter(width * height >> 2);
  encodePlane(planes[0], qLuma, runs, vals);
  encodePlane(planes[1], qChroma, runs, vals);
  encodePlane(planes[2], qChroma, runs, vals);

  const w = new ByteWriter(1024);
  w.u32(width);
  w.u32(height);
  w.u8(quality);
  w.u8(hasAlpha ? 1 : 0);
  writeStream(w, runs.finish());
  writeStream(w, vals.finish());
  if (hasAlpha) {
    const alpha = new Uint8Array(width * height);
    for (let i = 0; i < alpha.length; i++) alpha[i] = data[i * 4 + 3];
    writeStream(w, alpha);
  }
  return w.finish();
}

/** Decodes a payload produced by encodeImage into RGBA pixels. */
export function decodeImage(payload) {
  const r = new ByteReader(payload);
  const width = r.u32();
  const height = r.u32();
  const quality = r.u8();
  const flags = r.u8();
  if (!width || !height || width * height > MAX_PIXELS) throw new Error('Corrupt image header');

  const runs = readStream(r);
  const vals = new VarintReader(readStream(r));
  const alpha = flags & 1 ? readStream(r) : null;

  const qLuma = quantTable(LUMA_Q, quality);
  const qChroma = quantTable(CHROMA_Q, quality);
  const cw = (width + 1) >> 1, ch = (height + 1) >> 1;
  const rp = { p: 0 };
  const Y = decodePlane(width, height, qLuma, runs, rp, vals);
  const Cb = decodePlane(cw, ch, qChroma, runs, rp, vals);
  const Cr = decodePlane(cw, ch, qChroma, runs, rp, vals);

  return { width, height, quality, data: yuvToRgba(Y, Cb, Cr, width, height, alpha) };
}

/**
 * Converts a full-size Y plane and half-size Cb/Cr planes back to RGBA,
 * upsampling chroma bilinearly.
 */
export function yuvToRgba(Y, Cb, Cr, width, height, alpha = null, out = null) {
  const cw = (width + 1) >> 1, ch = (height + 1) >> 1;
  out = out || new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const yy = Y[i];
      const cb = sampleChroma(Cb, cw, ch, x, y) - 128;
      const cr = sampleChroma(Cr, cw, ch, x, y) - 128;
      const p = i * 4;
      out[p] = clamp255(yy + 1.402 * cr);
      out[p + 1] = clamp255(yy - 0.344136 * cb - 0.714136 * cr);
      out[p + 2] = clamp255(yy + 1.772 * cb);
      out[p + 3] = alpha ? alpha[i] : 255;
    }
  }
  return out;
}

/** Peak signal-to-noise ratio (dB) over RGB channels. Higher = closer to original. */
export function psnr(a, b) {
  let se = 0, n = 0;
  for (let p = 0; p < a.length; p += 4) {
    for (let c = 0; c < 3; c++) {
      const d = a[p + c] - b[p + c];
      se += d * d;
    }
    n += 3;
  }
  if (se === 0) return Infinity;
  return 10 * Math.log10((255 * 255) / (se / n));
}
