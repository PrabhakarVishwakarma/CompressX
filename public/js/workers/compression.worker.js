// Runs compression off the main thread so the UI never freezes.
// Buffers are passed as Transferable objects (zero-copy).
import { compressFile, decompressFile } from '../codec.js';
import { byteFrequencies } from '../algorithms/huffman.js';

self.onmessage = (e) => {
  const { id, op, buffer, name, mime, level } = e.data;
  const progress = (done, total) => self.postMessage({ id, type: 'progress', done, total });

  try {
    const input = new Uint8Array(buffer);
    if (op === 'compress') {
      const freq = byteFrequencies(input);
      const { file, stats } = compressFile(input, { name, mime, level, onProgress: progress });
      const out = file.slice().buffer; // own buffer so it can be transferred
      self.postMessage({ id, type: 'done', buffer: out, stats, freq: Array.from(freq) }, [out]);
    } else if (op === 'decompress') {
      const { data, name: outName, mime: outMime, stats } = decompressFile(input, { onProgress: progress });
      const freq = byteFrequencies(data);
      const out = data.buffer.byteLength === data.length ? data.buffer : data.slice().buffer;
      self.postMessage(
        { id, type: 'done', buffer: out, name: outName, mime: outMime, stats, freq: Array.from(freq) },
        [out]
      );
    } else {
      throw new Error(`Unknown operation: ${op}`);
    }
  } catch (err) {
    self.postMessage({ id, type: 'error', message: err.message || String(err) });
  }
};
