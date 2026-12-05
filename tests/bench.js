// Benchmark: CompressX LZ77+Huffman vs. Node's built-in gzip (reference only).
// Usage: npm run bench [-- path/to/file ...]
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { compressFile, decompressFile } from '../public/js/codec.js';

function collectJs(dir, limit) {
  const chunks = [];
  let total = 0;
  const walk = (d) => {
    for (const f of readdirSync(d)) {
      if (total >= limit) return;
      const p = path.join(d, f);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else if (f.endsWith('.js')) { const b = readFileSync(p); chunks.push(b); total += b.length; }
    }
  };
  walk(dir);
  return new Uint8Array(Buffer.concat(chunks).subarray(0, limit));
}

const corpus = {};
const args = process.argv.slice(2);
if (args.length) {
  for (const f of args) corpus[path.basename(f)] = new Uint8Array(readFileSync(f));
} else {
  corpus['source code'] = collectJs(path.resolve('node_modules'), 2 << 20);
  corpus['repetitive log'] = new TextEncoder().encode(
    Array.from({ length: 20000 }, (_, i) => `2026-11-24 10:${String(i % 60).padStart(2, '0')} INFO request id=${i % 97} ok\n`).join('')
  ).subarray(0, 1 << 20);
  corpus['random bytes'] = new Uint8Array(randomBytes(1 << 20));
}

const kb = (n) => (n / 1024).toFixed(1).padStart(9) + ' KB';
const pct = (a, b) => ((a / b) * 100).toFixed(1).padStart(6) + '%';

console.log('file'.padEnd(26), 'original'.padStart(12), 'CompressX'.padStart(12), 'ratio'.padStart(7), 'enc ms'.padStart(8), 'dec ms'.padStart(8), 'gzip'.padStart(12), 'ratio'.padStart(7));
for (const level of ['fast', 'balanced', 'max']) {
  console.log(`-- level: ${level}`);
  for (const [name, data] of Object.entries(corpus)) {
    const { file, stats } = compressFile(data, { name, level });
    const t = performance.now();
    const out = decompressFile(file);
    const decMs = performance.now() - t;
    if (out.data.length !== data.length) throw new Error('round-trip failed');
    const gz = gzipSync(data, { level: 6 });
    console.log(
      name.padEnd(26), kb(data.length), kb(file.length), pct(file.length, data.length),
      stats.ms.toFixed(0).padStart(8), decMs.toFixed(0).padStart(8), kb(gz.length), pct(gz.length, data.length)
    );
  }
}
