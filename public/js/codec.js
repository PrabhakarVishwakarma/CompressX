// High-level compress/decompress API used by the workers and the tests.
// Works the same in the browser and in Node (pure ES modules, no DOM).

import { lzhCompress, lzhDecompress } from './algorithms/lzh.js';
import { encodeImage, decodeImage } from './algorithms/dct.js';
import { VideoDecoder } from './algorithms/video.js';
import { METHOD, crc32, packFile, unpackFile } from './format.js';

/**
 * Lossless compression (LZ77 + Huffman) of any file.
 * The header CRC is computed over the original bytes.
 * @param {Uint8Array} data original file bytes
 * @param {{name?: string, mime?: string, level?: string, onProgress?: Function}} opts
 */
export function compressFile(data, opts = {}) {
  const { name = 'file', mime = '', level, onProgress } = opts;
  const t0 = now();
  const { payload, stats } = lzhCompress(data, { level, onProgress });
  const file = packFile({
    method: METHOD.LZH,
    name,
    mime,
    crc: crc32(data),
    originalSize: data.length,
    payload,
  });
  return { file, stats: sizeStats(METHOD.LZH, data.length, file.length, t0, stats) };
}

/**
 * Lossy DCT compression of decoded RGBA pixels.
 * The original pixels cannot be reproduced exactly, so the header CRC is
 * computed over the compressed payload instead (detects corruption in transit).
 * @param {{width: number, height: number, data: Uint8ClampedArray}} image
 * @param {{name?: string, mime?: string, quality?: number, originalSize?: number}} opts
 */
export function compressImage(image, opts = {}) {
  const { name = 'image', mime = '', quality = 75, originalSize = image.data.length } = opts;
  const t0 = now();
  const payload = encodeImage(image, quality);
  const file = packFile({
    method: METHOD.IMAGE,
    name,
    mime,
    crc: crc32(payload),
    originalSize,
    payload,
  });
  return {
    file,
    payload,
    stats: {
      ...sizeStats(METHOD.IMAGE, originalSize, file.length, t0),
      width: image.width,
      height: image.height,
      quality,
    },
  };
}

/**
 * Wraps a finished VideoEncoder payload in a .cx container.
 * Like images, video is lossy, so the CRC covers the payload.
 */
export function packVideo(payload, { name = 'video', mime = '', originalSize = 0 } = {}) {
  return packFile({ method: METHOD.VIDEO, name, mime, crc: crc32(payload), originalSize, payload });
}

/**
 * Restores a .cx file.
 * Returns { data } for lossless files, or { image: {width, height, data} } for images.
 * @param {Uint8Array} bytes
 */
export function decompressFile(bytes, opts = {}) {
  const t0 = now();
  const h = unpackFile(bytes);
  const base = { name: h.name, mime: h.mime, method: h.method };

  switch (h.method) {
    case METHOD.LZH: {
      const data = lzhDecompress(h.payload, h.originalSize, opts.onProgress);
      if (crc32(data) !== h.crc) throw new Error('Integrity check failed: CRC-32 mismatch');
      return {
        ...base,
        data,
        stats: { method: h.method, compressedSize: bytes.length, originalSize: data.length, ms: now() - t0 },
      };
    }
    case METHOD.IMAGE: {
      if (crc32(h.payload) !== h.crc) throw new Error('Integrity check failed: CRC-32 mismatch');
      const image = decodeImage(h.payload);
      return {
        ...base,
        image,
        stats: {
          method: h.method,
          compressedSize: bytes.length,
          originalSize: h.originalSize,
          width: image.width,
          height: image.height,
          quality: image.quality,
          ms: now() - t0,
        },
      };
    }
    case METHOD.VIDEO: {
      if (crc32(h.payload) !== h.crc) throw new Error('Integrity check failed: CRC-32 mismatch');
      const video = new VideoDecoder(h.payload);
      return {
        ...base,
        video,
        stats: {
          method: h.method,
          compressedSize: bytes.length,
          originalSize: h.originalSize,
          width: video.width,
          height: video.height,
          fps: video.fps,
          frames: video.frameCount,
          quality: video.quality,
          ms: now() - t0,
        },
      };
    }
    default:
      throw new Error(`Compression method ${h.method} is not supported`);
  }
}

function sizeStats(method, originalSize, compressedSize, t0, extra = {}) {
  return {
    method,
    originalSize,
    compressedSize,
    ratio: originalSize ? compressedSize / originalSize : 1,
    ms: now() - t0,
    ...extra,
  };
}

function now() {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}
