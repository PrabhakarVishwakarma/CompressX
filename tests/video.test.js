import { test } from 'node:test';
import assert from 'node:assert/strict';

import { VideoEncoder, VideoDecoder, fitSize } from '../public/js/algorithms/video.js';
import { psnr } from '../public/js/algorithms/dct.js';
import { packVideo, decompressFile } from '../public/js/codec.js';

// A textured background with a square moving 3 px right and 2 px down per frame.
function frame(w, h, t, { still = false } = {}) {
  const d = new Uint8ClampedArray(w * h * 4);
  const sx = 10 + (still ? 0 : t * 3), sy = 8 + (still ? 0 : t * 2);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 4;
      const inSq = x >= sx && x < sx + 20 && y >= sy && y < sy + 20;
      d[p] = inSq ? 230 : 60 + ((x * 7 + y * 3) % 50);
      d[p + 1] = inSq ? 40 : 90 + ((x * 3) % 40);
      d[p + 2] = inSq ? 70 : 140 + ((y * 5) % 30);
      d[p + 3] = 255;
    }
  }
  return d;
}

function encodeClip(n, opts = {}, frameOpts) {
  const enc = new VideoEncoder({ width: 96, height: 64, fps: 10, quality: 70, gop: 10, ...opts });
  const frames = [];
  for (let t = 0; t < n; t++) {
    const f = frame(96, 64, t, frameOpts);
    frames.push(f);
    enc.addFrame(f);
  }
  return { enc, frames, payload: enc.finish() };
}

test('fitSize keeps aspect ratio and rounds to multiples of 16', () => {
  assert.deepEqual(fitSize(1920, 1080, 640), { width: 640, height: 368 });
  assert.deepEqual(fitSize(300, 200, 640), { width: 304, height: 208 });
  assert.deepEqual(fitSize(5, 5, 640), { width: 16, height: 16 });
});

test('Video round-trip decodes every frame with good quality', () => {
  const { enc, frames, payload } = encodeClip(25);
  const dec = new VideoDecoder(payload);
  assert.equal(dec.frameCount, 25);
  assert.equal(dec.fps, 10);
  let i = 0, f;
  while ((f = dec.nextFrame())) {
    const q = psnr(frames[i], f);
    assert.ok(q > 26, `frame ${i}: ${q.toFixed(1)} dB`);
    i++;
  }
  assert.equal(i, 25);
  const s = enc.summary();
  assert.equal(s.iFrames, 3); // frames 0, 10, 20
  assert.equal(s.pFrames, 22);
});

test('Decoder output matches the encoder reconstruction (no drift)', () => {
  const { payload } = encodeClip(15);
  const a = new VideoDecoder(payload);
  const first = [];
  let f;
  while ((f = a.nextFrame())) first.push(f);
  a.rewind();
  for (const prev of first) assert.deepEqual(a.nextFrame(), prev);
});

test('A still scene is mostly skipped and much smaller', () => {
  const still = encodeClip(20, {}, { still: true });
  const moving = encodeClip(20);
  assert.ok(still.enc.summary().skippedPct > 90, `skipped ${still.enc.summary().skippedPct}%`);
  assert.ok(still.payload.length < moving.payload.length);
});

test('Motion-compensated P-frames beat I-frames only on a panning shot', () => {
  // Frames must be large enough that LZ77's 4 KB window cannot simply match a
  // whole previous I-frame, so use 320x192 with a smooth texture panning (2, 1) px/frame.
  const W = 320, H = 192;
  const cell = (x, y) => { const s = Math.sin((x >> 2) * 12.9898 + (y >> 2) * 78.233) * 43758.5453; return s - Math.floor(s); };
  const tex = (x, y) => 128 + 60 * Math.sin(x / 9) * Math.cos(y / 13) + 25 * cell(x, y);
  const panFrame = (t) => {
    const d = new Uint8ClampedArray(W * H * 4);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const v = tex(x + t * 2, y + t), p = (y * W + x) * 4;
        d[p] = v; d[p + 1] = v * 0.8; d[p + 2] = 255 - v; d[p + 3] = 255;
      }
    }
    return d;
  };
  const sizes = {};
  for (const gop of [30, 1]) {
    const enc = new VideoEncoder({ width: W, height: H, fps: 10, quality: 60, gop });
    for (let t = 0; t < 12; t++) enc.addFrame(panFrame(t));
    sizes[gop] = enc.finish().length;
  }
  assert.ok(sizes[30] < sizes[1] * 0.7, `${sizes[30]} vs ${sizes[1]}`);
});

test('.cx video container round-trips and detects corruption', () => {
  const { payload } = encodeClip(5);
  const file = packVideo(payload, { name: 'clip.mp4', mime: 'video/mp4', originalSize: 1000 });
  const out = decompressFile(file);
  assert.equal(out.name, 'clip.mp4');
  assert.equal(out.stats.frames, 5);
  assert.ok(out.video.nextFrame());

  const bad = file.slice();
  bad[bad.length - 4] ^= 0x33;
  assert.throws(() => decompressFile(bad), /CRC|Corrupt/);
});

test('Rejects sizes that are not multiples of 16', () => {
  assert.throws(() => new VideoEncoder({ width: 100, height: 64, fps: 10 }), /multiple of 16/);
});
