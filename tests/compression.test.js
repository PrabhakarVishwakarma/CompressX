import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import { huffmanEncode, huffmanDecode, buildCodeLengths, MAX_CODE_LEN } from '../public/js/algorithms/huffman.js';
import { lz77Encode, lz77Decode, LEVELS } from '../public/js/algorithms/lz77.js';
import { lzhCompress, lzhDecompress, BLOCK_SIZE } from '../public/js/algorithms/lzh.js';
import { compressFile, decompressFile } from '../public/js/codec.js';
import { crc32 } from '../public/js/format.js';

const text = (s) => new TextEncoder().encode(s);

function sampleText(n) {
  const words = ['compress', 'huffman', 'window', 'the', 'data', 'byte', 'tree', 'match', 'a', 'of'];
  let s = '';
  let seed = 7;
  while (s.length < n) {
    seed = (seed * 1103515245 + 12345) >>> 0;
    s += words[seed % words.length] + (seed % 13 === 0 ? '.\n' : ' ');
  }
  return text(s.slice(0, n));
}

// Skewed distribution that forces very deep Huffman trees (Fibonacci-like counts).
function fibonacciBytes() {
  const parts = [];
  let a = 1, b = 1;
  for (let s = 0; s < 25; s++) {
    parts.push(new Uint8Array(a).fill(s));
    [a, b] = [b, a + b];
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

const cases = {
  empty: new Uint8Array(0),
  oneByte: new Uint8Array([42]),
  twoBytes: new Uint8Array([1, 2]),
  singleSymbol: new Uint8Array(10000).fill(7),
  allBytes: Uint8Array.from({ length: 256 }, (_, i) => i),
  text: sampleText(50000),
  random: new Uint8Array(randomBytes(20000)),
  repeats: text('abcabcabcabcabcabcabcabcabcabcxyzxyzabcabc'.repeat(500)),
  fibonacci: fibonacciBytes(),
};

test('CRC-32 matches the standard check value', () => {
  assert.equal(crc32(text('123456789')), 0xcbf43926);
});

test('Huffman round-trips all cases', () => {
  for (const [name, data] of Object.entries(cases)) {
    const enc = huffmanEncode(data);
    assert.deepEqual(huffmanDecode(enc), data, name);
  }
});

test('Huffman code lengths never exceed the limit', () => {
  const freq = new Uint32Array(256);
  let a = 1, b = 1;
  for (let s = 0; s < 40; s++) { freq[s] = a; [a, b] = [b, a + b]; }
  const lengths = buildCodeLengths(freq);
  assert.ok(Math.max(...lengths) <= MAX_CODE_LEN);
  assert.deepEqual(huffmanDecode(huffmanEncode(fibonacciBytes())), fibonacciBytes());
});

test('Huffman shrinks skewed data', () => {
  const enc = huffmanEncode(cases.text);
  assert.ok(enc.length < cases.text.length * 0.7, `got ${enc.length}`);
});

test('LZ77 round-trips all cases at every level', () => {
  for (const level of Object.keys(LEVELS)) {
    for (const [name, data] of Object.entries(cases)) {
      const s = lz77Encode(data, level);
      assert.deepEqual(lz77Decode(s, data.length), data, `${name} @ ${level}`);
    }
  }
});

test('LZ77 finds overlapping runs', () => {
  const s = lz77Encode(cases.singleSymbol);
  assert.ok(s.lens.length > 0 && s.lits.length <= 2);
});

test('LZH round-trips multi-block input', () => {
  const big = new Uint8Array(BLOCK_SIZE * 2 + 12345);
  for (let i = 0; i < big.length; i++) big[i] = (i * 31) ^ (i >>> 9);
  const { payload } = lzhCompress(big);
  assert.deepEqual(lzhDecompress(payload, big.length), big);
});

test('Incompressible data is stored, not expanded', () => {
  const data = new Uint8Array(randomBytes(BLOCK_SIZE + 500));
  const { payload, stats } = lzhCompress(data);
  assert.equal(stats.storedBlocks, 2);
  assert.ok(payload.length <= data.length + 32);
});

test('.cx container keeps name and MIME and verifies CRC', () => {
  const data = sampleText(100000);
  const { file, stats } = compressFile(data, { name: 'notes – ünïcode.txt', mime: 'text/plain' });
  assert.ok(stats.ratio < 0.5, `ratio ${stats.ratio}`);
  const out = decompressFile(file);
  assert.equal(out.name, 'notes – ünïcode.txt');
  assert.equal(out.mime, 'text/plain');
  assert.deepEqual(out.data, data);
});

test('Corrupted files are rejected', () => {
  const { file } = compressFile(sampleText(20000), { name: 'a.txt' });
  const bad = file.slice();
  bad[bad.length - 10] ^= 0xff;
  assert.throws(() => decompressFile(bad));
  assert.throws(() => decompressFile(file.subarray(0, file.length - 50)));
  assert.throws(() => decompressFile(text('not a cx file')), /Not a CompressX/);
});
