// UI controller: tabs, drag-and-drop, routing files to the right worker, stats.
import { EXTENSION, METHOD, METHOD_NAMES } from './format.js';
import { fitSize } from './algorithms/video.js';
import { runCompression, runMedia } from './workers.js';
import { formatBytes, formatMs, keyboardOpens } from './util.js';
import './transfer-ui.js';

const $ = (id) => document.getElementById(id);

// Image types the browser can decode and our DCT codec can compress.
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/bmp', 'image/gif', 'image/avif']);

/* ---------- Tabs ---------- */
document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => {
      t.classList.toggle('active', t === tab);
      t.setAttribute('aria-selected', t === tab);
    });
    document.querySelectorAll('.view').forEach((v) => {
      v.classList.toggle('active', v.id === `view-${tab.dataset.view}`);
    });
  });
});

/* ---------- Segmented controls ---------- */
function segmented(container, attr, onChange) {
  const buttons = container.querySelectorAll('button');
  buttons.forEach((b) =>
    b.addEventListener('click', () => {
      buttons.forEach((x) => {
        x.classList.toggle('on', x === b);
        x.setAttribute('aria-checked', x === b);
      });
      onChange(b.dataset[attr]);
    })
  );
  return (value) => buttons.forEach((x) => {
    x.classList.toggle('on', x.dataset[attr] === value);
    x.setAttribute('aria-checked', x.dataset[attr] === value);
  });
}

let level = 'balanced';
segmented(document.querySelector('#options .seg'), 'level', (v) => (level = v));

/* ---------- Formatting ---------- */
/** "Saved 42.0%" when smaller, "Grew +3.5%" when larger. */
function savedStat(originalSize, compressedSize) {
  if (!originalSize) return compressedSize > 0 ? ['Grew', `+${formatBytes(compressedSize)}`, 'bad'] : ['Saved', '0%', ''];
  const change = (compressedSize - originalSize) / originalSize;
  if (change > 0) {
    const value = change < 0.001 ? `+${formatBytes(compressedSize - originalSize)}` : `+${(change * 100).toFixed(1)}%`;
    return ['Grew', value, 'bad'];
  }
  return ['Saved', `${(-change * 100).toFixed(1)}%`, change < -0.02 ? 'good' : ''];
}

function psnrLabel(db) {
  if (!isFinite(db)) return 'Perfect (∞ dB)';
  const verdict = db >= 40 ? 'excellent' : db >= 30 ? 'good' : 'visible loss';
  return `${db.toFixed(1)} dB · ${verdict}`;
}

function stripCx(name) {
  return name.toLowerCase().endsWith(EXTENSION) ? name.slice(0, -EXTENSION.length) : name;
}

function withExtension(name, ext) {
  return name.replace(/\.[^./\\]+$/, '') + ext;
}

/* ---------- Result rendering ---------- */
function renderStats(el, items) {
  el.replaceChildren(
    ...items.map(([label, value, cls]) => {
      const div = document.createElement('div');
      const dt = document.createElement('dt');
      const dd = document.createElement('dd');
      dt.textContent = label;
      dd.textContent = value;
      if (cls) dd.className = cls;
      div.append(dt, dd);
      return div;
    })
  );
  el.hidden = items.length === 0;
}

function setNote(text) {
  $('note').hidden = !text;
  $('note').textContent = text || '';
}

let download = null; // { url, name }
function setDownload(data, name, type = 'application/octet-stream') {
  if (download) URL.revokeObjectURL(download.url);
  download = { url: URL.createObjectURL(new Blob([data], { type })), name };
  $('download').textContent = `Download ${name}`;
}

function drawFrequency(freq) {
  $('freq').hidden = !freq;
  if (!freq) return;
  const canvas = $('freq-chart');
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth, h = canvas.clientHeight;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, w, h);

  const max = Math.max(1, ...freq);
  ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
  const bw = w / 256;
  for (let i = 0; i < 256; i++) {
    if (!freq[i]) continue;
    const bh = Math.max(1, Math.sqrt(freq[i] / max) * h); // sqrt scale keeps rare bytes visible
    ctx.fillRect(i * bw, h - bh, Math.max(1, bw - 0.5), bh);
  }
  $('freq-info').textContent = `${freq.filter(Boolean).length} of 256 byte values used`;
}

function drawPixels(canvas, buffer, width, height) {
  canvas.width = width;
  canvas.height = height;
  canvas.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(buffer), width, height), 0, 0);
}

/* ---------- Job state ---------- */
const drop = $('drop');
const input = $('file-input');
let current = null; // { file, buffer, isImage, mode, imageLoaded, origUrl }
let busy = false;

function setProgress(done, total, verb) {
  const pct = total ? Math.round((done / total) * 100) : 100;
  $('bar-fill').style.width = `${pct}%`;
  $('job-state').textContent = `${verb} ${pct}%`;
}

function setBusy(text) {
  $('job').classList.add('busy');
  $('job').classList.remove('done', 'failed');
  $('job-state').textContent = text;
  $('error').hidden = true;
}

function setDone(text) {
  $('job').classList.remove('busy', 'failed');
  $('job').classList.add('done');
  $('bar-fill').style.width = '100%';
  $('job-state').textContent = text;
  $('result').hidden = false;
}

function setFailed(err) {
  console.error(err);
  $('job').classList.remove('busy', 'done');
  $('job').classList.add('failed');
  $('job-state').textContent = 'Failed';
  $('error').hidden = false;
  $('error').textContent = err.message || String(err);
  $('result').hidden = false;
}

function resetJob() {
  $('download').hidden = false;
  if (download) URL.revokeObjectURL(download.url);
  if (current?.origUrl) URL.revokeObjectURL(current.origUrl);
  download = null;
  current = null;
  $('job').hidden = true;
  $('job').classList.remove('done', 'failed', 'busy');
  $('result').hidden = true;
  $('error').hidden = true;
  $('img-controls').hidden = true;
  $('compare').hidden = true;
  $('compare').classList.remove('single');
  $('fig-orig').hidden = false;
  $('img-out').hidden = false;
  $('img-restored').hidden = true;
  $('img-restored').removeAttribute('src');
  $('stats-sub').hidden = true;
  $('cap-out-label').textContent = 'CompressX';
  $('vcap-out-label').textContent = 'CompressX';
  if (recording) {
    recording.discard = true; // stop without downloading
    recording.stop();
  }
  playerInfo = null;
  stopPlayer();
  cancelVideo = true;
  $('vid-controls').hidden = true;
  $('vid-go').textContent = 'Compress video';
  $('vcompare').hidden = true;
  $('vcompare').classList.remove('single');
  $('vfig-orig').hidden = false;
  $('vid-orig').removeAttribute('src');
  $('vid-orig').load();
  $('player').hidden = true;
  $('reset').textContent = 'Start over';
  setNote(null);
  $('bar-fill').style.width = '0';
  drop.hidden = false;
  $('options').hidden = false;
}

/* ---------- Drop zone ---------- */
['dragenter', 'dragover'].forEach((t) =>
  drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); })
);
['dragleave', 'drop'].forEach((t) =>
  drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove('over'); })
);
drop.addEventListener('drop', (e) => {
  const file = e.dataTransfer.files[0];
  if (file) handleFile(file);
});
input.addEventListener('change', () => {
  if (input.files[0]) handleFile(input.files[0]);
  input.value = '';
});
keyboardOpens(drop, input);


async function handleFile(file) {
  if (busy) return;
  resetJob();
  const buffer = await file.arrayBuffer();
  const head = new Uint8Array(buffer, 0, Math.min(4, buffer.byteLength));
  const isCx = head[0] === 0x43 && head[1] === 0x58 && file.name.toLowerCase().endsWith(EXTENSION);

  drop.hidden = true;
  $('options').hidden = true;
  $('job').hidden = false;
  $('job-name').textContent = file.name;

  current = { file, buffer, isImage: !isCx && IMAGE_TYPES.has(file.type), mode: 'dct' };

  if (isCx) return restore(head[3]);
  if (current.isImage) return startImage();
  if (file.type.startsWith('video/')) return startVideo();
  return compressLossless();
}

/* ---------- Lossless (any file) ---------- */
async function compressLossless() {
  const { file } = current;
  busy = true;
  setBusy('Compressing 0%');
  $('compare').hidden = true;
  $('stats-sub').hidden = true;
  try {
    const copy = current.buffer.slice(0); // keep the original for switching modes
    const msg = await runCompression(
      { op: 'compress', buffer: copy, name: file.name, mime: file.type, level },
      [copy],
      (d, t) => setProgress(d, t, 'Compressing')
    );
    if (current?.file !== file || (current.isImage && current.mode !== 'lossless')) return;
    $('compare').hidden = true;
    $('stats-sub').hidden = true;
    const s = msg.stats;
    setDone(`Done · ${METHOD_NAMES[s.method]}`);
    renderStats($('stats'), [
      ['Original', formatBytes(s.originalSize)],
      ['Compressed', formatBytes(s.compressedSize)],
      savedStat(s.originalSize, s.compressedSize),
      ['Time', formatMs(s.ms)],
    ]);
    if (s.compressedSize >= s.originalSize) {
      setNote(
        current.isImage
          ? 'Not worth compressing losslessly: this image format is already compressed. Switch to Image (DCT) mode to shrink it.'
          : `Not worth compressing: the .cx header adds ${s.compressedSize - s.originalSize} bytes and the data itself could not shrink. ` +
            'The file is probably already compressed (JPEG, PNG, MP4, ZIP, PDF…), so there is no repetition left to remove.'
      );
    } else if (1 - s.ratio < 0.05) {
      setNote('This file barely shrank. It is probably already compressed, so there is little repetition left to remove.');
    } else {
      setNote(null);
    }
    setDownload(msg.buffer, file.name + EXTENSION);
    drawFrequency(msg.freq);
  } catch (err) {
    setFailed(err);
  } finally {
    busy = false;
  }
}

/* ---------- Images (DCT) ---------- */
const setImageMode = segmented($('img-mode'), 'mode', (mode) => {
  if (!current) return;
  current.mode = mode;
  $('quality-wrap').hidden = mode !== 'dct';
  mode === 'dct' ? queueEncode() : queueLossless();
});

$('quality').addEventListener('input', () => {
  $('quality-val').textContent = $('quality').value;
  clearTimeout(qualityTimer);
  qualityTimer = setTimeout(queueEncode, 150);
});
let qualityTimer = 0;

let queued = null; // next task to run once the current one finishes
function schedule(task) {
  if (busy) { queued = task; return; }
  task();
}
function runQueued() {
  const task = queued;
  queued = null;
  if (task) task();
}
const queueEncode = () => current?.mode === 'dct' && schedule(() => encodeImage().finally(runQueued));
const queueLossless = () => schedule(() => compressLossless().finally(runQueued));

async function startImage() {
  const { file } = current;
  $('img-controls').hidden = false;
  $('quality-wrap').hidden = false;
  setImageMode('dct');
  current.origUrl = URL.createObjectURL(file);
  $('img-orig').src = current.origUrl;

  busy = true;
  setBusy('Reading image…');
  try {
    const copy = current.buffer.slice(0);
    const info = await runMedia({ op: 'image-load', buffer: copy, mime: file.type }, [copy]);
    current.width = info.width;
    current.height = info.height;
    $('cap-orig').textContent = formatBytes(file.size);
  } catch (err) {
    busy = false;
    $('img-controls').hidden = true;
    return setFailed(err);
  }
  busy = false;
  await encodeImage();
  runQueued();
}

async function encodeImage() {
  if (!current) return;
  const { file } = current;
  const quality = Number($('quality').value);
  busy = true;
  setBusy(`Encoding at quality ${quality}…`);
  try {
    const msg = await runMedia({
      op: 'image-encode',
      quality,
      name: file.name,
      mime: file.type,
      originalSize: file.size,
    });
    if (!current || current.mode !== 'dct') return;
    const s = msg.stats;
    setDone(`Done · ${METHOD_NAMES[METHOD.IMAGE]}`);
    $('compare').hidden = false;
    drawPixels($('img-out'), msg.preview, msg.width, msg.height);
    $('cap-out').textContent = formatBytes(s.compressedSize);

    renderStats($('stats'), [
      ['Original', formatBytes(s.originalSize)],
      ['Compressed', formatBytes(s.compressedSize)],
      savedStat(s.originalSize, s.compressedSize),
      ['Time', formatMs(s.ms)],
    ]);
    renderStats($('stats-sub'), [
      ['Dimensions', `${s.width} × ${s.height}`],
      ['Pixels (raw)', formatBytes(s.width * s.height * 4)],
      ['Quality (PSNR)', psnrLabel(s.psnr)],
    ]);
    setNote(
      s.compressedSize >= s.originalSize
        ? 'At this quality the result is larger than the original file. Lower the quality, or keep the original.'
        : null
    );
    drawFrequency(null);
    setDownload(msg.buffer, file.name + EXTENSION);
  } catch (err) {
    setFailed(err);
  } finally {
    busy = false;
  }
}

/* ---------- Video (I/P frames) ---------- */
const MAX_SECONDS = 60;
let videoSize = 480;
let videoFps = 15;
let videoEncoding = false;
let cancelVideo = false;
segmented($('vid-size'), 'size', (v) => (videoSize = Number(v)));
segmented($('vid-fps'), 'fps', (v) => (videoFps = Number(v)));
$('vquality').addEventListener('input', () => ($('vquality-val').textContent = $('vquality').value));

function once(el, ok, fail = [], timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Your browser could not read this video in time. Try MP4 (H.264) or WebM.'));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      el.removeEventListener(ok, onOk);
      fail.forEach((f) => el.removeEventListener(f, onFail));
    };
    const onOk = () => { cleanup(); resolve(); };
    const onFail = () => {
      cleanup();
      reject(new Error('Your browser cannot decode this video format. Try MP4 (H.264) or WebM.'));
    };
    el.addEventListener(ok, onOk);
    fail.forEach((f) => el.addEventListener(f, onFail));
  });
}

async function seek(video, t) {
  if (Math.abs(video.currentTime - t) < 1e-4 && video.readyState >= 2) return;
  const p = once(video, 'seeked', ['error'], 10000);
  video.currentTime = t;
  await p;
}

function clearCanvas(c) {
  c.width = 16;
  c.height = 9;
  c.getContext('2d').clearRect(0, 0, 16, 9);
}

async function startVideo() {
  const { file } = current;
  current.isVideo = true;
  current.origUrl = URL.createObjectURL(file);
  $('vid-orig').src = current.origUrl;

  // A second, hidden <video> is used for frame-accurate seeking during capture.
  const v = document.createElement('video');
  v.muted = true;
  v.playsInline = true;
  v.preload = 'auto';
  v.src = current.origUrl;
  current.captureVideo = v;

  setBusy('Reading video…');
  try {
    await once(v, 'loadeddata', ['error']);
    if (!isFinite(v.duration)) {
      // Some WebM files report Infinity until the end has been seeked once.
      await seek(v, 1e7).catch(() => {});
      await seek(v, 0);
    }
    if (!v.videoWidth || !isFinite(v.duration)) throw new Error('Could not read this video.');
  } catch (err) {
    // The browser cannot play this video (e.g. AVI/MPEG-4 Part 2): compress it losslessly instead.
    current.isVideo = false;
    $('vid-orig').removeAttribute('src');
    $('vcompare').hidden = true;
    await compressLossless();
    setNote(`${err.message.replace(/ Try .*$/, '')} It was compressed losslessly instead, so it restores byte-for-byte.`);
    return;
  }

  const secs = v.duration;
  $('job').classList.remove('busy');
  $('job-state').textContent = `${v.videoWidth} × ${v.videoHeight} · ${secs.toFixed(1)} s`;
  $('vid-controls').hidden = false;
  $('vcompare').hidden = false;
  $('vcap-orig').textContent = formatBytes(file.size);
  $('vcap-out').textContent = '';
  $('result').hidden = false;
  $('stats').hidden = true;
  $('download').hidden = true;
  setNote(
    (secs > MAX_SECONDS ? `Only the first ${MAX_SECONDS} seconds will be compressed. ` : '') +
      'Pick a size, frame rate and quality, then press Compress video. Audio is not included.'
  );
  drawFrequency(null);
  clearCanvas($('vid-out'));
}

$('vid-go').addEventListener('click', () => !busy && current?.isVideo && encodeVideo());

async function encodeVideo() {
  const { file, captureVideo: v } = current;
  const fps = videoFps;
  const quality = Number($('vquality').value);
  const { width, height } = fitSize(v.videoWidth, v.videoHeight, videoSize);
  const total = Math.max(1, Math.floor(Math.min(v.duration, MAX_SECONDS) * fps));

  busy = true;
  videoEncoding = true;
  cancelVideo = false;
  stopPlayer();
  $('player').hidden = true;
  $('download').hidden = true;
  $('vid-go').disabled = true;
  $('reset').textContent = 'Cancel';
  setBusy('Compressing 0%');
  $('stats').hidden = true;
  $('stats-sub').hidden = true;
  setNote(null);

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const preview = $('vid-out');

  try {
    await runMedia({
      op: 'video-begin', width, height, fps, quality, gop: 30,
      name: file.name, mime: file.type, originalSize: file.size,
    });
    let inFlight = null;
    for (let i = 0; i < total; i++) {
      if (cancelVideo) throw new Error('cancelled');
      await seek(v, Math.min((i + 0.5) / fps, v.duration - 0.001));
      ctx.drawImage(v, 0, 0, width, height);
      const frame = ctx.getImageData(0, 0, width, height).data.buffer;
      if (inFlight) await inFlight; // one frame in the worker while the next is captured
      if (i % 5 === 0) {
        preview.width = width;
        preview.height = height;
        preview.getContext('2d').drawImage(canvas, 0, 0);
      }
      inFlight = runMedia({ op: 'video-frame', buffer: frame }, [frame]);
      setProgress(i + 1, total, 'Compressing');
      $('job-state').textContent += ` · frame ${i + 1}/${total}`;
    }
    await inFlight;
    if (cancelVideo) throw new Error('cancelled');
    $('job-state').textContent = 'Packing streams…';
    const msg = await runMedia({ op: 'video-end' });
    showVideoResult(msg);
    await openPlayer(msg.stats, file.name);
  } catch (err) {
    if (err.message === 'cancelled') {
      await runMedia({ op: 'video-cancel' });
      $('job').classList.remove('busy');
      $('bar-fill').style.width = '0';
      $('job-state').textContent = 'Cancelled';
    } else {
      setFailed(err);
    }
  } finally {
    busy = false;
    videoEncoding = false;
    $('vid-go').disabled = false;
    if (current?.isVideo) $('vid-go').textContent = 'Compress again';
    $('reset').textContent = 'Start over';
  }
}

function showVideoResult(msg) {
  const s = msg.stats;
  setDone(`Done · ${METHOD_NAMES[s.method]}`);
  $('stats').hidden = false;
  renderStats($('stats'), [
    ['Original', formatBytes(s.originalSize)],
    ['Compressed', formatBytes(s.compressedSize)],
    savedStat(s.originalSize, s.compressedSize),
    ['Time', formatMs(s.ms)],
  ]);
  renderStats($('stats-sub'), [
    ['Output', `${s.width} × ${s.height} · ${s.fps} fps`],
    ['Frames (I / P)', `${s.frames} (${s.iFrames} / ${s.pFrames})`],
    ['Blocks skipped', `${s.skippedPct.toFixed(0)}%`],
    ['Quality (PSNR)', psnrLabel(s.psnr)],
  ]);
  $('vcap-out').textContent = formatBytes(s.compressedSize);
  const vsRaw = (s.compressedSize / s.rawSize) * 100;
  setNote(
    `Raw frames at this size would take ${formatBytes(s.rawSize)}; CompressX stores them in ${vsRaw.toFixed(1)}% of that. ` +
      (s.compressedSize >= s.originalSize
        ? 'The original is smaller because MP4/WebM codecs (H.264, VP9) use far more advanced tools. Try a smaller size, lower frame rate or lower quality. '
        : '') +
      'Audio is not included.'
  );
  $('download').hidden = false;
  setDownload(msg.buffer, current.file.name + EXTENSION);
}

/* ---------- Built-in player for .cx video ---------- */
let playerInfo = null; // { fps, frames, name }
let playing = false;
let playTimer = 0;
let atEnd = false;
let recording = null;

async function openPlayer(stats, name) {
  playerInfo = { fps: stats.fps, frames: stats.frames, name };
  $('player').hidden = false;
  $('play').textContent = 'Play';
  $('export-webm').disabled = !('MediaRecorder' in window);
  await runMedia({ op: 'video-rewind' });
  atEnd = false;
  await showNextFrame(); // show the first frame
}

async function showNextFrame() {
  const info = playerInfo;
  if (!info) return false;
  const msg = await runMedia({ op: 'video-next' });
  if (msg.end || playerInfo !== info) return false; // finished, or the player was reset meanwhile
  drawPixels($('vid-out'), msg.buffer, msg.width, msg.height);
  $('player-pos').textContent = `Frame ${msg.index} / ${info.frames}`;
  return true;
}

async function play() {
  if (!playerInfo || playing) return;
  playing = true;
  $('play').textContent = 'Pause';
  if (atEnd) {
    await runMedia({ op: 'video-rewind' });
    atEnd = false;
  }
  const interval = 1000 / playerInfo.fps;
  let next = performance.now();
  const tick = async () => {
    if (!playing) return;
    let more;
    try {
      more = await showNextFrame();
    } catch (err) {
      stopPlayer();
      return setFailed(err);
    }
    if (!playing) return; // paused or reset while the frame was decoding
    if (!more) {
      stopPlayer();
      atEnd = true;
      if (recording) {
        recording.stop();
        $('reset').textContent = 'Start over';
      }
      return;
    }
    next += interval;
    playTimer = setTimeout(tick, Math.max(0, next - performance.now()));
  };
  tick();
}

function stopPlayer() {
  playing = false;
  clearTimeout(playTimer);
  $('play').textContent = 'Play';
}

$('play').addEventListener('click', () => {
  if (recording) return;
  playing ? stopPlayer() : play();
});

$('export-webm').addEventListener('click', async () => {
  if (!playerInfo || recording || busy) return;
  stopPlayer();
  const canvas = $('vid-out');
  const stream = canvas.captureStream(playerInfo.fps);
  const type = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'].find((t) =>
    MediaRecorder.isTypeSupported(t)
  );
  const rec = new MediaRecorder(stream, { mimeType: type, videoBitsPerSecond: 4_000_000 });
  const chunks = [];
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  rec.onstop = () => {
    recording = null;
    $('export-webm').disabled = false;
    $('export-webm').textContent = 'Export WebM';
    if (rec.discard || !chunks.length) return;
    const blob = new Blob(chunks, { type: 'video/webm' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = withExtension(stripCx(playerInfo.name), '.webm');
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  };
  recording = rec;
  $('export-webm').disabled = true;
  $('export-webm').textContent = 'Recording…';
  $('reset').textContent = 'Stop recording';
  await runMedia({ op: 'video-rewind' });
  atEnd = false;
  rec.start();
  play();
});

/* ---------- Restore a .cx file ---------- */
async function restore(method) {
  const { file, buffer } = current;
  busy = true;
  setBusy('Restoring 0%');
  try {
    if (method === METHOD.VIDEO) {
      const msg = await runMedia({ op: 'video-open', buffer }, [buffer]);
      const s = msg.stats;
      setDone(`Restored · ${METHOD_NAMES[s.method]}`);
      $('vcompare').hidden = false;
      $('vcompare').classList.add('single');
      $('vfig-orig').hidden = true;
      $('vcap-out-label').textContent = 'Restored';
      $('vcap-out').textContent = `${s.width} × ${s.height} · ${s.fps} fps`;
      renderStats($('stats'), [
        ['Compressed', formatBytes(s.compressedSize)],
        ['Frames', String(s.frames)],
        ['Integrity', 'CRC ✓', 'good'],
        ['Duration', `${(s.frames / s.fps).toFixed(1)} s`],
      ]);
      renderStats($('stats-sub'), [
        ['Resolution', `${s.width} × ${s.height}`],
        ['Encoded at quality', String(s.quality)],
        ['Original file', formatBytes(s.originalSize)],
      ]);
      setNote('CompressX video plays in the built-in player. Use Export WebM to save a copy any video player can open (silent, recorded in real time).');
      drawFrequency(null);
      $('download').hidden = true;
      await openPlayer(s, msg.name || stripCx(file.name));
    } else if (method === METHOD.IMAGE) {
      const msg = await runMedia({ op: 'image-restore', buffer }, [buffer]);
      const s = msg.stats;
      setDone(`Restored · ${METHOD_NAMES[s.method]}`);
      const name = withExtension(msg.name || stripCx(file.name), '.png');
      setDownload(msg.buffer, name, 'image/png');
      $('compare').hidden = false;
      $('compare').classList.add('single');
      $('fig-orig').hidden = true;
      $('img-out').hidden = true;
      $('img-restored').hidden = false;
      $('img-restored').src = download.url;
      $('cap-out-label').textContent = 'Restored';
      $('cap-out').textContent = `${s.width} × ${s.height}`;
      renderStats($('stats'), [
        ['Compressed', formatBytes(s.compressedSize)],
        ['Restored PNG', formatBytes(msg.buffer.byteLength)],
        ['Integrity', 'CRC ✓', 'good'],
        ['Time', formatMs(s.ms)],
      ]);
      renderStats($('stats-sub'), [
        ['Dimensions', `${s.width} × ${s.height}`],
        ['Encoded at quality', String(s.quality)],
        ['Original file', formatBytes(s.originalSize)],
      ]);
      setNote('DCT compression is lossy, so the restored image is close to the original but not bit-identical. It is saved as PNG.');
      drawFrequency(null);
    } else {
      const msg = await runCompression({ op: 'decompress', buffer }, [buffer], (d, t) => setProgress(d, t, 'Restoring'));
      const s = msg.stats;
      setDone(`Restored · ${METHOD_NAMES[s.method] || ''}`);
      renderStats($('stats'), [
        ['Compressed', formatBytes(s.compressedSize)],
        ['Restored', formatBytes(s.originalSize)],
        ['Integrity', 'CRC ✓', 'good'],
        ['Time', formatMs(s.ms)],
      ]);
      setDownload(msg.buffer, msg.name || stripCx(file.name), msg.mime || 'application/octet-stream');
      drawFrequency(msg.freq);
    }
  } catch (err) {
    setFailed(err);
  } finally {
    busy = false;
  }
}

/* ---------- Actions ---------- */
$('download').addEventListener('click', () => {
  if (!download) return;
  const a = document.createElement('a');
  a.href = download.url;
  a.download = download.name;
  a.click();
});

$('reset').addEventListener('click', () => {
  if (videoEncoding) { cancelVideo = true; return; } // the encode loop cleans up
  if (!busy) resetJob();
});
