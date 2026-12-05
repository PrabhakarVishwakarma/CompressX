import { test } from 'node:test';
import assert from 'node:assert/strict';
import jsQR from 'jsqr';
import { encodeQR, rsGenerator, rsRemainder, MAX_VERSION } from '../public/js/qr.js';

/** Renders the QR with a quiet zone and decodes it with the independent jsQR library. */
function decode(qr, scale = 4, margin = 4) {
  const n = (qr.size + margin * 2) * scale;
  const px = new Uint8ClampedArray(n * n * 4).fill(255);
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) {
      if (!qr.modules[y * qr.size + x]) continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const p = (((y + margin) * scale + dy) * n + (x + margin) * scale + dx) * 4;
          px[p] = px[p + 1] = px[p + 2] = 0;
        }
      }
    }
  }
  return jsQR(px, n, n)?.data ?? null;
}

test('Reed-Solomon matches the worked example from the QR specification', () => {
  // Version 1-M data codewords for "01234567" (ISO/IEC 18004 Annex I).
  const data = [16, 32, 12, 86, 97, 128, 236, 17, 236, 17, 236, 17, 236, 17, 236, 17];
  assert.deepEqual(rsRemainder(data, rsGenerator(10)), [165, 36, 212, 193, 237, 54, 199, 135, 44, 85]);
});

test('A room link is decoded back exactly by an independent decoder', () => {
  const link = 'https://faqeer.in/?room=ABC234';
  const qr = encodeQR(link);
  assert.equal(qr.version, 3);
  assert.equal(qr.size, 29);
  assert.equal(decode(qr), link);
});

test('Every version 1-10 and every mask decodes correctly', () => {
  const seen = new Set(), masks = new Set();
  for (let len = 1; len <= 213; len += 4) {
    const text = Array.from({ length: len }, (_, i) => 'Ab3:/?=-_~.'[(i * 7 + len) % 11]).join('').slice(0, len);
    const qr = encodeQR(text);
    seen.add(qr.version);
    masks.add(qr.mask);
    assert.equal(decode(qr), text, `length ${len}, version ${qr.version}, mask ${qr.mask}`);
  }
  assert.equal(seen.size, MAX_VERSION);
  assert.ok(masks.size >= 4, `masks used: ${[...masks]}`);
});

test('UTF-8 text decodes correctly', () => {
  const text = 'CompressX · résumé · नमस्ते';
  assert.equal(decode(encodeQR(text)), text);
});

test('Too much text is rejected', () => {
  assert.throws(() => encodeQR('x'.repeat(300)), /too long/);
});
