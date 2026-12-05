// I/P-frame video codec, written from scratch on top of the DCT image tools.
//
// Frames are converted to YCbCr 4:2:0 and processed in 16x16 macroblocks
// (four 8x8 luma blocks + one 8x8 block each of Cb and Cr).
//
// I-frame (keyframe, every `gop` frames): every block is DCT-coded on its own,
//   exactly like a still image.
// P-frame: each macroblock is predicted from the previous *reconstructed* frame
//   (the same frame the decoder will have, so errors never accumulate):
//   - SKIP:  nearly unchanged -> copy the block from the previous frame (0 bytes
//            of residual; just one mode byte).
//   - INTER: find where the block came from with a three-step motion search
//            (+-7 pixels), store the motion vector, then DCT-code only the
//            difference between the actual pixels and the prediction.
//            Chroma uses half-pixel interpolation; all-zero residual blocks
//            are flagged in a coded-block pattern and not stored.
//
// Payload layout:
//   u32 width, u32 height, u32 fps*1000, u32 frameCount, u8 quality, u8 gop
//   streams (each u32 rawLength, u32 packedLength, LZH payload):
//     types  1 byte per frame (0 = I, 1 = P)
//     modes  1 byte per P-frame macroblock (0 = SKIP, 1 = INTER)
//     mvs    2 signed bytes (dx, dy) per INTER macroblock
//     cbp    1 byte per INTER macroblock: bit b set = block b has a residual
//     runs   zero-run lengths / end-of-block markers for all coded blocks
//     vals   signed varint coefficient values for all coded blocks

import { ByteWriter, ByteReader } from './bitio.js';
import { lzhCompress, lzhDecompress } from './lzh.js';
import {
  fdct, idct, quantTable, toPlanes, yuvToRgba, writeVarint, VarintReader,
  ZIGZAG, EOB, LUMA_Q, CHROMA_Q,
} from './dct.js';

export const MB = 16; // macroblock size (luma pixels)
export const MAX_FRAMES = 3600;
const FRAME_I = 0, FRAME_P = 1;
const STREAMS = ['types', 'modes', 'mvs', 'cbp', 'runs', 'vals'];
const MODE_SKIP = 0, MODE_INTER = 1;
const FLAT_Q = new Array(64).fill(16); // residual quantiser base (MPEG-style flat)

function tables(quality) {
  return {
    luma: quantTable(LUMA_Q, quality),
    chroma: quantTable(CHROMA_Q, quality),
    inter: quantTable(FLAT_Q, quality),
  };
}

/** Average |difference| per pixel below which a macroblock is skipped. */
function skipThreshold(quality) {
  return 1 + (100 - quality) / 25; // q=100 -> 1, q=50 -> 3, q=1 -> ~5
}

/* ---------- Block coefficient coding (shared by I and P blocks) ---------- */

const blk = new Float32Array(64);
const coef = new Float32Array(64);
const pix = new Float32Array(64);
const zz = new Int32Array(64);

/** Quantises `coef` into zigzag order in `dst`. Returns true if any value is non-zero. */
function quantize(q, dst) {
  let nz = false;
  for (let k = 0; k < 64; k++) {
    const idx = ZIGZAG[k];
    const v = Math.round(coef[idx] / q[idx]);
    dst[k] = v;
    if (v) nz = true;
  }
  return nz;
}

/** Writes quantised coefficients: DC as a delta from dcBase, AC as (zero run, value) pairs. */
function emit(src, dcBase, runs, vals) {
  writeVarint(vals, src[0] - dcBase);
  let run = 0;
  for (let k = 1; k < 64; k++) {
    if (src[k] === 0) run++;
    else {
      runs.u8(run);
      writeVarint(vals, src[k]);
      run = 0;
    }
  }
  runs.u8(EOB);
}

/** Dequantises `src` back into `coef` (natural order), exactly as the decoder does. */
function dequantize(src, q) {
  coef.fill(0);
  for (let k = 0; k < 64; k++) if (src[k]) coef[ZIGZAG[k]] = src[k] * q[ZIGZAG[k]];
}

/** Quantises `coef`, writes it, and leaves the dequantised values in `coef`. Returns the DC. */
function writeBlock(q, dcBase, runs, vals) {
  quantize(q, zz);
  emit(zz, dcBase, runs, vals);
  dequantize(zz, q);
  return zz[0];
}

/** Reads one block into `coef` (dequantised). Returns the quantised DC. */
function readBlock(q, dcBase, runs, rp, vals) {
  coef.fill(0);
  const dc = dcBase + vals.next();
  coef[0] = dc * q[0];
  let k = 1;
  for (;;) {
    if (rp.p >= runs.length) throw new Error('Corrupt video data');
    const r = runs[rp.p++];
    if (r === EOB) break;
    k += r;
    if (k > 63) throw new Error('Corrupt video data');
    const idx = ZIGZAG[k];
    coef[idx] = vals.next() * q[idx];
    k++;
  }
  return dc;
}

/* ---------- Frame-level helpers ---------- */

/** I-frame: code every 8x8 block of one plane; write reconstruction into `ref`. */
function intraPlane(src, ref, w, h, q, runs, vals, reader) {
  let prevDC = 0;
  for (let by = 0; by < h; by += 8) {
    for (let bx = 0; bx < w; bx += 8) {
      if (reader) {
        prevDC = readBlock(q, prevDC, reader.runs, reader.rp, reader.vals);
      } else {
        for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) blk[y * 8 + x] = src[(by + y) * w + bx + x] - 128;
        fdct(blk, coef);
        prevDC = writeBlock(q, prevDC, runs, vals);
      }
      idct(coef, pix);
      for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) ref[(by + y) * w + bx + x] = pix[y * 8 + x] + 128;
    }
  }
}

/** Sum of absolute differences between a 16x16 source block and a shifted reference block. */
function sad16(src, ref, w, x, y, dx, dy, limit) {
  let s = 0;
  for (let j = 0; j < MB; j++) {
    let si = (y + j) * w + x;
    let ri = (y + j + dy) * w + x + dx;
    for (let i = 0; i < MB; i++) {
      const d = src[si++] - ref[ri++];
      s += d < 0 ? -d : d;
    }
    if (s >= limit) return s; // early exit: already worse than the best
  }
  return s;
}

/** Three-step motion search (steps 4, 2, 1). Returns [dx, dy, sad]. */
function motionSearch(src, ref, w, h, x, y, sad0) {
  let bx = 0, by = 0, best = sad0;
  for (let step = 4; step >= 1; step >>= 1) {
    const cx = bx, cy = by;
    for (let oy = -step; oy <= step; oy += step) {
      for (let ox = -step; ox <= step; ox += step) {
        if (!ox && !oy) continue;
        const dx = cx + ox, dy = cy + oy;
        if (x + dx < 0 || y + dy < 0 || x + dx + MB > w || y + dy + MB > h) continue;
        const s = sad16(src, ref, w, x, y, dx, dy, best);
        if (s < best) { best = s; bx = dx; by = dy; }
      }
    }
  }
  return [bx, by, best];
}

const prd = new Float32Array(64);

/**
 * Builds the 8x8 prediction at (x, y) shifted by a motion vector given in
 * half-pixel units (hx, hy). Odd values average neighbouring pixels
 * (bilinear half-pel interpolation); luma always uses even values.
 */
function predict(ref, w, x, y, hx, hy) {
  const fx = hx >> 1, fy = hy >> 1, ox = hx & 1, oy = hy & 1;
  for (let j = 0; j < 8; j++) {
    const r0 = (y + j + fy) * w + x + fx;
    const r1 = r0 + oy * w;
    for (let i = 0; i < 8; i++) {
      prd[j * 8 + i] = ox || oy
        ? (ref[r0 + i] + ref[r0 + i + ox] + ref[r1 + i] + ref[r1 + i + ox]) * 0.25
        : ref[r0 + i];
    }
  }
}

const mbCoeffs = Array.from({ length: 6 }, () => new Int32Array(64));

/** Writes prediction (+ decoded residual, if coded) for one 8x8 block into `out`. */
function reconstruct(out, w, x, y, coded) {
  if (coded) idct(coef, pix);
  for (let j = 0; j < 8; j++) {
    for (let i = 0; i < 8; i++) out[(y + j) * w + x + i] = prd[j * 8 + i] + (coded ? pix[j * 8 + i] : 0);
  }
}

/**
 * Codes (or decodes) one INTER macroblock: four luma blocks + Cb + Cr.
 * A coded-block-pattern byte (cbp) has one bit per block; blocks whose
 * residual quantises to all zeros are not stored at all.
 */
function interMacroblock(cur, ref, out, w, x, y, dx, dy, q, enc, reader) {
  const cw = w >> 1, cx = x >> 1, cy = y >> 1;
  // [plane, plane width, x, y, motion in half-pixels]
  const blocks = [
    [0, w, x, y, dx * 2, dy * 2], [0, w, x + 8, y, dx * 2, dy * 2],
    [0, w, x, y + 8, dx * 2, dy * 2], [0, w, x + 8, y + 8, dx * 2, dy * 2],
    // Chroma is half resolution, so the same vector in chroma half-pixels is (dx, dy).
    [1, cw, cx, cy, dx, dy], [2, cw, cx, cy, dx, dy],
  ];

  if (reader) {
    const cbp = reader.cbp[reader.cp++];
    if (cbp === undefined) throw new Error('Corrupt video data');
    for (let b = 0; b < 6; b++) {
      const [p, pw, bx, by, hx, hy] = blocks[b];
      predict(ref[p], pw, bx, by, hx, hy);
      const coded = (cbp >> b) & 1;
      if (coded) readBlock(q, 0, reader.runs, reader.rp, reader.vals);
      reconstruct(out[p], pw, bx, by, coded);
    }
    return;
  }

  let cbp = 0;
  for (let b = 0; b < 6; b++) {
    const [p, pw, bx, by, hx, hy] = blocks[b];
    predict(ref[p], pw, bx, by, hx, hy);
    const src = cur[p];
    for (let j = 0; j < 8; j++) {
      for (let i = 0; i < 8; i++) blk[j * 8 + i] = src[(by + j) * pw + bx + i] - prd[j * 8 + i];
    }
    fdct(blk, coef);
    if (quantize(q, mbCoeffs[b])) cbp |= 1 << b;
  }
  enc.cbp.u8(cbp);
  for (let b = 0; b < 6; b++) {
    const [p, pw, bx, by, hx, hy] = blocks[b];
    const coded = (cbp >> b) & 1;
    if (coded) {
      emit(mbCoeffs[b], 0, enc.runs, enc.vals);
      dequantize(mbCoeffs[b], q);
    }
    predict(ref[p], pw, bx, by, hx, hy);
    reconstruct(out[p], pw, bx, by, coded);
  }
}

function copyBlock(ref, out, w, x, y, size) {
  for (let j = 0; j < size; j++) {
    const o = (y + j) * w + x;
    out.set(ref.subarray(o, o + size), o);
  }
}

/**
 * Shared P-frame routine. With `reader`, decodes; otherwise encodes `cur`.
 * Reference and output planes are Uint8ClampedArray, so reconstructions are
 * rounded and clamped identically in encoder and decoder.
 */
function predictFrame(cur, ref, out, w, h, t, quality, enc, reader) {
  const cw = w >> 1;
  const skipLimit = skipThreshold(quality) * MB * MB;
  let skipped = 0;

  for (let y = 0; y < h; y += MB) {
    for (let x = 0; x < w; x += MB) {
      let mode, dx = 0, dy = 0;
      if (reader) {
        mode = reader.modes[reader.mp++];
        if (mode === MODE_INTER) {
          dx = (reader.mvs[reader.vp++] << 24) >> 24; // signed byte
          dy = (reader.mvs[reader.vp++] << 24) >> 24;
          if (x + dx < 0 || y + dy < 0 || x + dx + MB > w || y + dy + MB > h) throw new Error('Corrupt video data');
        } else if (mode !== MODE_SKIP) {
          throw new Error('Corrupt video data');
        }
      } else {
        const sad0 = sad16(cur[0], ref[0], w, x, y, 0, 0, Infinity);
        if (sad0 < skipLimit) {
          mode = MODE_SKIP;
        } else {
          mode = MODE_INTER;
          [dx, dy] = motionSearch(cur[0], ref[0], w, h, x, y, sad0);
          enc.mvs.u8(dx & 0xff);
          enc.mvs.u8(dy & 0xff);
        }
        enc.modes.u8(mode);
      }

      const cx = x >> 1, cy = y >> 1;
      if (mode === MODE_SKIP) {
        skipped++;
        copyBlock(ref[0], out[0], w, x, y, MB);
        copyBlock(ref[1], out[1], cw, cx, cy, 8);
        copyBlock(ref[2], out[2], cw, cx, cy, 8);
        continue;
      }

      interMacroblock(cur, ref, out, w, x, y, dx, dy, t.inter, enc, reader);
    }
  }
  return skipped;
}

function newPlanes(w, h) {
  const cw = w >> 1, ch = h >> 1;
  return [new Uint8ClampedArray(w * h), new Uint8ClampedArray(cw * ch), new Uint8ClampedArray(cw * ch)];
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

/** Picks an encode size: fits within maxWidth, keeps aspect ratio, multiples of 16. */
export function fitSize(srcW, srcH, maxWidth) {
  const scale = Math.min(1, maxWidth / srcW);
  const r16 = (v) => Math.max(MB, Math.round((v * scale) / MB) * MB);
  return { width: r16(srcW), height: r16(srcH) };
}

/* ---------- Public API ---------- */

export class VideoEncoder {
  /**
   * @param {{width: number, height: number, fps: number, quality?: number, gop?: number}} opts
   * width and height must be multiples of 16 (see fitSize).
   */
  constructor({ width, height, fps, quality = 60, gop = 30 }) {
    if (width % MB || height % MB || !width || !height) throw new Error('Video size must be a multiple of 16');
    this.width = width;
    this.height = height;
    this.fps = fps;
    this.quality = Math.min(100, Math.max(1, Math.round(quality)));
    this.gop = Math.min(255, Math.max(1, gop | 0));
    this.t = tables(this.quality);
    this.frames = 0;
    this.ref = newPlanes(width, height);
    this.out = newPlanes(width, height);
    const est = width * height;
    this.s = {
      types: new ByteWriter(256),
      modes: new ByteWriter(est >> 6),
      mvs: new ByteWriter(est >> 6),
      cbp: new ByteWriter(est >> 8),
      runs: new ByteWriter(est),
      vals: new ByteWriter(est),
    };
    this.stats = { iFrames: 0, pFrames: 0, macroblocks: 0, skipped: 0, psnrSum: 0 };
  }

  /**
   * Encodes one RGBA frame (width*height*4 bytes).
   * @returns {{frameType: 'I'|'P', psnr: number, skipped: number}}
   */
  addFrame(rgba) {
    if (this.frames >= MAX_FRAMES) throw new Error(`Too many frames (max ${MAX_FRAMES})`);
    const { width: w, height: h, t, s } = this;
    const planes = toPlanes(rgba, w, h).map((p) => p.data);
    const isKey = this.frames % this.gop === 0;
    let skipped = 0;

    if (isKey) {
      s.types.u8(FRAME_I);
      intraPlane(planes[0], this.out[0], w, h, t.luma, s.runs, s.vals);
      intraPlane(planes[1], this.out[1], w >> 1, h >> 1, t.chroma, s.runs, s.vals);
      intraPlane(planes[2], this.out[2], w >> 1, h >> 1, t.chroma, s.runs, s.vals);
      this.stats.iFrames++;
    } else {
      s.types.u8(FRAME_P);
      skipped = predictFrame(planes, this.ref, this.out, w, h, t, this.quality, s, null);
      this.stats.pFrames++;
      this.stats.macroblocks += (w / MB) * (h / MB);
      this.stats.skipped += skipped;
    }

    const psnr = lumaPsnr(planes[0], this.out[0]);
    this.stats.psnrSum += psnr;
    [this.ref, this.out] = [this.out, this.ref];
    this.frames++;
    return { frameType: isKey ? 'I' : 'P', psnr, skipped };
  }

  /** @returns {Uint8Array} payload */
  finish() {
    const w = new ByteWriter(1024);
    w.u32(this.width);
    w.u32(this.height);
    w.u32(Math.round(this.fps * 1000));
    w.u32(this.frames);
    w.u8(this.quality);
    w.u8(this.gop);
    for (const name of STREAMS) writeStream(w, this.s[name].finish());
    return w.finish();
  }

  summary() {
    const st = this.stats;
    return {
      frames: this.frames,
      iFrames: st.iFrames,
      pFrames: st.pFrames,
      skippedPct: st.macroblocks ? (st.skipped / st.macroblocks) * 100 : 0,
      psnr: this.frames ? st.psnrSum / this.frames : 0,
    };
  }
}

export class VideoDecoder {
  /** @param {Uint8Array} payload */
  constructor(payload) {
    const r = new ByteReader(payload);
    this.width = r.u32();
    this.height = r.u32();
    this.fps = r.u32() / 1000;
    this.frameCount = r.u32();
    this.quality = r.u8();
    this.gop = r.u8();
    const { width: w, height: h } = this;
    if (!w || !h || w % MB || h % MB || w * h > 16_000_000 || !this.fps || this.frameCount > MAX_FRAMES) {
      throw new Error('Corrupt video header');
    }
    this.streams = {};
    for (const name of STREAMS) this.streams[name] = readStream(r);
    if (this.streams.types.length !== this.frameCount) throw new Error('Corrupt video data');
    this.t = tables(this.quality);
    this.rewind();
  }

  rewind() {
    this.index = 0;
    this.reader = {
      modes: this.streams.modes, mp: 0,
      mvs: this.streams.mvs, vp: 0,
      cbp: this.streams.cbp, cp: 0,
      runs: this.streams.runs, rp: { p: 0 },
      vals: new VarintReader(this.streams.vals),
    };
    this.ref = newPlanes(this.width, this.height);
    this.out = newPlanes(this.width, this.height);
  }

  /** Decodes the next frame as RGBA, or returns null at the end. */
  nextFrame() {
    if (this.index >= this.frameCount) return null;
    const { width: w, height: h, t, reader } = this;
    const type = this.streams.types[this.index];
    if (type === FRAME_I) {
      intraPlane(null, this.out[0], w, h, t.luma, null, null, reader);
      intraPlane(null, this.out[1], w >> 1, h >> 1, t.chroma, null, null, reader);
      intraPlane(null, this.out[2], w >> 1, h >> 1, t.chroma, null, null, reader);
    } else if (type === FRAME_P) {
      if (this.index === 0) throw new Error('Corrupt video data');
      predictFrame(null, this.ref, this.out, w, h, t, this.quality, null, reader);
    } else {
      throw new Error('Corrupt video data');
    }
    [this.ref, this.out] = [this.out, this.ref];
    this.index++;
    return yuvToRgba(this.ref[0], this.ref[1], this.ref[2], w, h);
  }
}

function lumaPsnr(src, rec) {
  let se = 0;
  for (let i = 0; i < src.length; i++) {
    const d = src[i] - rec[i];
    se += d * d;
  }
  return se === 0 ? 99 : 10 * Math.log10((255 * 255) / (se / src.length));
}
