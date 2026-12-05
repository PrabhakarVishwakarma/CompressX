import { test } from 'node:test';
import assert from 'node:assert/strict';

import { fdct, idct, encodeImage, decodeImage, psnr, quantTable, ZIGZAG } from '../public/js/algorithms/dct.js';
import { compressImage, decompressFile } from '../public/js/codec.js';

// Synthetic "photo": smooth gradients, a circle and some texture.
function makeImage(w, h, { alpha = false } = {}) {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 4;
      const inCircle = (x - w / 2) ** 2 + (y - h / 2) ** 2 < (Math.min(w, h) / 3) ** 2;
      data[p] = inCircle ? 220 : (x / w) * 255;
      data[p + 1] = inCircle ? 60 : (y / h) * 255;
      data[p + 2] = 128 + 40 * Math.sin(x / 5) * Math.cos(y / 7);
      data[p + 3] = alpha ? (inCircle ? 255 : (x * 3) & 255) : 255;
    }
  }
  return { width: w, height: h, data };
}

test('Zigzag order is a permutation of 0..63', () => {
  assert.deepEqual([...ZIGZAG].sort((a, b) => a - b), Array.from({ length: 64 }, (_, i) => i));
});

test('DCT followed by IDCT reproduces the block', () => {
  const block = Float32Array.from({ length: 64 }, (_, i) => ((i * 37) % 255) - 128);
  const coef = new Float32Array(64), back = new Float32Array(64);
  fdct(block, coef);
  idct(coef, back);
  for (let i = 0; i < 64; i++) assert.ok(Math.abs(back[i] - block[i]) < 1e-3);
});

test('A flat block has only a DC coefficient', () => {
  const coef = new Float32Array(64);
  fdct(new Float32Array(64).fill(50), coef);
  assert.ok(Math.abs(coef[0] - 400) < 1e-3); // 8 * 50
  for (let i = 1; i < 64; i++) assert.ok(Math.abs(coef[i]) < 1e-3);
});

test('Quality scales the quantisation table', () => {
  const base = Array(64).fill(50);
  assert.equal(quantTable(base, 50)[0], 50);
  assert.equal(quantTable(base, 100)[0], 1);
  assert.ok(quantTable(base, 10)[0] > quantTable(base, 90)[0]);
});

test('Image round-trip keeps size and good quality', () => {
  const img = makeImage(123, 77); // odd sizes exercise edge padding and subsampling
  const out = decodeImage(encodeImage(img, 85));
  assert.equal(out.width, 123);
  assert.equal(out.height, 77);
  assert.equal(out.data.length, img.data.length);
  const q = psnr(img.data, out.data);
  assert.ok(q > 30, `PSNR ${q.toFixed(1)} dB`);
});

test('Lower quality gives smaller output and lower PSNR', () => {
  const img = makeImage(256, 256);
  const hi = encodeImage(img, 90);
  const lo = encodeImage(img, 20);
  assert.ok(lo.length < hi.length, `${lo.length} vs ${hi.length}`);
  assert.ok(psnr(img.data, decodeImage(lo).data) < psnr(img.data, decodeImage(hi).data));
  assert.ok(hi.length < img.data.length / 8, `compressed to ${hi.length} of ${img.data.length}`);
});

test('Transparency is preserved exactly', () => {
  const img = makeImage(64, 40, { alpha: true });
  const out = decodeImage(encodeImage(img, 60));
  for (let p = 3; p < img.data.length; p += 4) assert.equal(out.data[p], img.data[p]);
});

test('Tiny 1x1 image works', () => {
  const img = { width: 1, height: 1, data: new Uint8ClampedArray([10, 200, 30, 255]) };
  const out = decodeImage(encodeImage(img, 95));
  assert.ok(Math.abs(out.data[1] - 200) < 8);
});

test('.cx image container round-trips and detects corruption', () => {
  const img = makeImage(100, 100);
  const { file, stats } = compressImage(img, { name: 'pic.png', mime: 'image/png', quality: 70, originalSize: 30000 });
  assert.equal(stats.width, 100);
  const out = decompressFile(file);
  assert.equal(out.name, 'pic.png');
  assert.equal(out.image.width, 100);
  assert.equal(out.stats.quality, 70);

  const bad = file.slice();
  bad[bad.length - 3] ^= 0x55;
  assert.throws(() => decompressFile(bad), /CRC|Corrupt/);
});
