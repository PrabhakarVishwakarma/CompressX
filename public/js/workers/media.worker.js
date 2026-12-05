// Image work off the main thread: decoding the dropped file to pixels,
// DCT encoding at a chosen quality, and restoring .cx images to PNG.
import { compressImage, decompressFile, packVideo } from '../codec.js';
import { decodeImage, psnr } from '../algorithms/dct.js';
import { VideoEncoder, VideoDecoder } from '../algorithms/video.js';
import { METHOD } from '../format.js';

let source = null; // decoded pixels of the currently loaded image { width, height, data }
let encoder = null; // VideoEncoder while a video is being compressed
let encoderMeta = null;
let player = null; // VideoDecoder for preview / restored playback

async function fileToPixels(buffer, mime) {
  const bitmap = await createImageBitmap(new Blob([buffer], { type: mime }), {
    premultiplyAlpha: 'none',
    colorSpaceConversion: 'none',
  });
  const { width, height } = bitmap;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  return { width, height, data: ctx.getImageData(0, 0, width, height).data };
}

async function pixelsToPng({ width, height, data }) {
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext('2d').putImageData(new ImageData(data, width, height), 0, 0);
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  return blob.arrayBuffer();
}

const ops = {
  async 'image-load'({ buffer, mime }) {
    source = null;
    source = await fileToPixels(buffer, mime);
    return { reply: { width: source.width, height: source.height } };
  },

  async 'image-encode'({ quality, name, mime, originalSize }) {
    if (!source) throw new Error('No image loaded');
    const { file, payload, stats } = compressImage(source, { name, mime, quality, originalSize });
    const decoded = decodeImage(payload);
    stats.psnr = psnr(source.data, decoded.data);
    const cx = file.slice().buffer;
    const preview = decoded.data.buffer;
    return {
      reply: { buffer: cx, preview, width: decoded.width, height: decoded.height, stats },
      transfer: [cx, preview],
    };
  },

  /* ----- Video: the page captures frames and streams them here one by one ----- */

  'video-begin'({ width, height, fps, quality, gop, name, mime, originalSize }) {
    encoder = new VideoEncoder({ width, height, fps, quality, gop });
    encoderMeta = { name, mime, originalSize, t0: performance.now() };
    return { reply: {} };
  },

  'video-frame'({ buffer }) {
    if (!encoder) throw new Error('Video encoding has not started');
    const info = encoder.addFrame(new Uint8ClampedArray(buffer));
    return { reply: info };
  },

  'video-end'() {
    if (!encoder) throw new Error('Video encoding has not started');
    const payload = encoder.finish();
    const file = packVideo(payload, encoderMeta);
    const stats = {
      ...encoder.summary(),
      method: METHOD.VIDEO,
      width: encoder.width,
      height: encoder.height,
      fps: encoder.fps,
      quality: encoder.quality,
      originalSize: encoderMeta.originalSize,
      compressedSize: file.length,
      rawSize: encoder.frames * encoder.width * encoder.height * 1.5, // raw YCbCr 4:2:0
      ms: performance.now() - encoderMeta.t0,
    };
    encoder = null;
    player = new VideoDecoder(payload); // ready for the preview player
    const cx = file.slice().buffer;
    return { reply: { buffer: cx, stats }, transfer: [cx] };
  },

  'video-cancel'() {
    encoder = null;
    return { reply: {} };
  },

  'video-open'({ buffer }) {
    const out = decompressFile(new Uint8Array(buffer));
    if (!out.video) throw new Error('This .cx file is not a video');
    player = out.video;
    return { reply: { name: out.name, stats: out.stats } };
  },

  'video-next'() {
    if (!player) throw new Error('No video loaded');
    const t = performance.now();
    const frame = player.nextFrame();
    if (!frame) return { reply: { end: true } };
    const buf = frame.buffer;
    return {
      reply: { buffer: buf, index: player.index, width: player.width, height: player.height, ms: performance.now() - t },
      transfer: [buf],
    };
  },

  'video-rewind'() {
    if (player) player.rewind();
    return { reply: {} };
  },

  async 'image-restore'({ buffer }) {
    const out = decompressFile(new Uint8Array(buffer));
    if (!out.image) throw new Error('This .cx file is not an image');
    const png = await pixelsToPng(out.image);
    return { reply: { buffer: png, name: out.name, stats: out.stats }, transfer: [png] };
  },
};

self.onmessage = async (e) => {
  const { id, op, ...args } = e.data;
  try {
    if (!ops[op]) throw new Error(`Unknown operation: ${op}`);
    const { reply, transfer = [] } = await ops[op](args);
    self.postMessage({ ...reply, id, type: 'done' }, transfer);
  } catch (err) {
    const message =
      err && err.name === 'InvalidStateError'
        ? 'This image format cannot be decoded by your browser'
        : (err && err.message) || String(err);
    self.postMessage({ id, type: 'error', message });
  }
};
