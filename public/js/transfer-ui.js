// Transfer tab: send a file with a room code, or join a room to receive.
import { SendSession, ReceiveSession } from './transfer.js';
import { formatBytes, formatMs, formatDuration, keyboardOpens } from './util.js';
import { encodeQR, qrPath } from './qr.js';

const $ = (id) => document.getElementById(id);

let session = null; // SendSession | ReceiveSession
let role = null; // 'send' | 'receive'
let pendingFile = null;
let downloadUrl = null;

/* ---------- View helpers ---------- */
function show(el, on = true) {
  $(el).hidden = !on;
}

function setState(text) {
  $('tx-state').textContent = text;
}

function setError(err) {
  if (err) console.error(err);
  show('tx-error', !!err);
  $('tx-error').textContent = err ? err.message || String(err) : '';
}

function setNote(text) {
  show('tx-note', !!text);
  $('tx-note').textContent = text || '';
}

function setBar(fraction, cls = '') {
  $('tx-bar').style.width = `${Math.round(Math.min(1, Math.max(0, fraction)) * 100)}%`;
  $('tx-session').classList.toggle('done', cls === 'done');
  $('tx-session').classList.toggle('failed', cls === 'failed');
}

function renderStats(items) {
  const el = $('tx-stats');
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

function progressStats({ done, total, speed }) {
  const left = speed > 0 ? (total - done) / speed : Infinity;
  setBar(total ? done / total : 1);
  renderStats([
    ['Progress', `${formatBytes(done)} / ${formatBytes(total)}`],
    ['Speed', speed ? `${formatBytes(speed)}/s` : '—'],
    ['Time left', done >= total ? '—' : formatDuration(left)],
  ]);
}

function resultStats(s, verb) {
  const saved = s.compressed ? 1 - s.wireSize / s.size : 0;
  const speed = s.transferMs ? (s.wireSize * 1000) / s.transferMs : 0;
  renderStats([
    ['File size', formatBytes(s.size)],
    [verb, formatBytes(s.wireSize)],
    ['Compression saved', s.compressed ? `${(saved * 100).toFixed(1)}%` : 'None', s.compressed ? 'good' : ''],
    ['Transfer time', formatMs(s.transferMs)],
    ['Average speed', `${formatBytes(speed)}/s`],
    ['Integrity', 'SHA-256 ✓', 'good'],
  ]);
}

function openSessionView(title) {
  show('tx-start', false);
  show('tx-session');
  $('tx-title').textContent = title;
  setState('');
  setError(null);
  setNote(null);
  setBar(0);
  renderStats([]);
  show('tx-code-box', false);
  show('tx-secure', false);
  show('rx-offer', false);
  show('tx-download', false);
  show('tx-another', false);
  show('tx-cancel', false);
}

function roomLink(code) {
  return `${location.origin}${location.pathname}?room=${code}`;
}

/** Draws the room link as a QR code (encoder in qr.js, written from scratch). */
function renderQR(text) {
  const svg = $('tx-qr');
  const margin = 2;
  try {
    const qr = encodeQR(text);
    const n = qr.size + margin * 2;
    svg.setAttribute('viewBox', `0 0 ${n} ${n}`);
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', qrPath(qr, margin));
    svg.replaceChildren(path);
  } catch {
    svg.replaceChildren(); // link too long for a QR code: the code and link still work
  }
}

function showSecure(code) {
  $('tx-secure-code').textContent = code;
  show('tx-secure');
}

function leave() {
  session?.close();
  session = null;
  role = null;
  pendingFile = null;
  if (downloadUrl) URL.revokeObjectURL(downloadUrl);
  downloadUrl = null;
  show('tx-session', false);
  show('tx-start');
  $('rx-code').value = '';
  if (location.search.includes('room=')) history.replaceState(null, '', location.pathname);
}

/* ---------- Sending ---------- */
async function startSending(file) {
  if (session) return;
  role = 'send';
  pendingFile = file;
  openSessionView(file.name);
  setState('Connecting…');

  session = new SendSession({
    onCode(code) {
      $('tx-code').textContent = code;
      renderQR(roomLink(code));
      show('tx-code-box');
      setState('Waiting for the receiver to join…');
      setNote(`Share the code or link. ${formatBytes(file.size)} will be sent when they join and accept.`);
    },
    onPeer(connected) {
      show('tx-secure', false);
      if (connected) {
        setState('Receiver connected · securing the connection…');
      } else {
        setState('Receiver left. Waiting for someone to join…');
      }
    },
    onSecure(code) {
      showSecure(code);
      setState('Secure connection established');
      if (pendingFile) sendPending();
    },
    onStatus: setState,
    onProgress: progressStats,
    onDeclined() {
      setState('The receiver declined the file');
      setBar(0);
      show('tx-cancel', false);
      show('tx-another');
    },
    onError(err) {
      setError(err);
      setBar(1, 'failed');
      setState('Failed');
    },
  });

  try {
    await session.start();
  } catch (err) {
    setError(err);
    setState('Failed');
  }
}

async function sendPending() {
  const file = pendingFile;
  if (!file || !session || session.busy) return;
  pendingFile = null;
  $('tx-title').textContent = file.name;
  setError(null);
  setNote(null);
  setBar(0);
  renderStats([]);
  show('tx-another', false);
  show('tx-cancel');
  try {
    const stats = await session.send(file, { compress: $('tx-compress').checked });
    if (!stats) return; // declined
    setBar(1, 'done');
    setState('Delivered and verified by the receiver');
    resultStats(stats, 'Sent over network');
  } catch (err) {
    const cancelled = /cancel/i.test(err.message);
    setError(cancelled && err.message === 'Cancelled' ? null : err);
    setBar(cancelled ? 0 : 1, cancelled ? '' : 'failed');
    setState(cancelled ? 'Cancelled' : 'Failed');
  } finally {
    show('tx-cancel', false);
    if (session) show('tx-another');
  }
}

/* ---------- Receiving ---------- */
async function startReceiving(code) {
  if (session) return;
  code = code.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code.length !== 6) return;
  role = 'receive';
  openSessionView(`Room ${code}`);
  setState('Connecting…');

  session = new ReceiveSession({
    onJoined() {
      setState('Connected · securing the connection…');
    },
    onSecure(code) {
      showSecure(code);
      setState('Secure connection established. Waiting for the sender…');
    },
    onOffer(o) {
      setError(null);
      setBar(0);
      renderStats([]);
      show('tx-download', false);
      $('tx-title').textContent = o.name;
      $('rx-offer-name').textContent = o.name;
      $('rx-offer-size').textContent =
        `${formatBytes(o.size)}` + (o.compressed ? ` · ${formatBytes(o.wireSize)} after compression` : '');
      show('rx-offer');
      setState('Incoming file');
    },
    onStatus: setState,
    onProgress: progressStats,
    onDone({ blob, name, stats }) {
      setBar(1, 'done');
      setState('Received and verified');
      resultStats(stats, 'Received over network');
      if (downloadUrl) URL.revokeObjectURL(downloadUrl);
      downloadUrl = URL.createObjectURL(blob);
      $('tx-download').textContent = `Download ${name}`;
      $('tx-download').dataset.name = name;
      show('tx-download');
      show('tx-cancel', false);
    },
    onError(err) {
      const cancelled = /sender cancelled/i.test(err.message);
      setError(cancelled ? null : err);
      setBar(cancelled ? 0 : 1, cancelled ? '' : 'failed');
      setState(cancelled ? 'The sender cancelled. Waiting for the sender…' : 'Failed');
      if (cancelled) renderStats([]);
      show('rx-offer', false);
      show('tx-cancel', false);
    },
    onPeerLeft() {
      show('tx-secure', false);
      show('rx-offer', false);
      setState('The sender left the room');
    },
  });

  try {
    await session.join(code);
  } catch (err) {
    setError(err);
    setState('Could not join');
    session?.close();
    session = null;
  }
}

/* ---------- Events ---------- */
const drop = $('tx-drop');
['dragenter', 'dragover'].forEach((t) =>
  drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); })
);
['dragleave', 'drop'].forEach((t) =>
  drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove('over'); })
);
drop.addEventListener('drop', (e) => e.dataTransfer.files[0] && startSending(e.dataTransfer.files[0]));
$('tx-file').addEventListener('change', (e) => {
  if (e.target.files[0]) startSending(e.target.files[0]);
  e.target.value = '';
});
keyboardOpens(drop, $('tx-file'));

$('rx-code').addEventListener('input', (e) => {
  e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
});
$('rx-form').addEventListener('submit', (e) => {
  e.preventDefault();
  startReceiving($('rx-code').value);
});

$('rx-accept').addEventListener('click', () => {
  show('rx-offer', false);
  show('tx-cancel');
  session?.accept();
});
$('rx-decline').addEventListener('click', () => {
  show('rx-offer', false);
  session?.decline();
  setState('Declined. Waiting for the sender…');
});

$('tx-copy').addEventListener('click', async () => {
  const link = roomLink($('tx-code').textContent);
  try {
    await navigator.clipboard.writeText(link);
    $('tx-copy').textContent = 'Copied';
  } catch {
    prompt('Copy this link:', link);
  }
  setTimeout(() => ($('tx-copy').textContent = 'Copy link'), 1500);
});

$('tx-another').addEventListener('click', () => $('tx-another-file').click());
$('tx-another-file').addEventListener('change', (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f || role !== 'send') return;
  pendingFile = f;
  if (session?.secure) sendPending();
  else {
    $('tx-title').textContent = f.name;
    setState('Waiting for the receiver to join…');
  }
});

$('tx-cancel').addEventListener('click', () => {
  session?.cancel();
  if (role === 'receive') {
    setState('Cancelled. Waiting for the sender…');
    setBar(0);
    renderStats([]);
    show('tx-cancel', false);
  }
});

$('tx-download').addEventListener('click', () => {
  if (!downloadUrl) return;
  const a = document.createElement('a');
  a.href = downloadUrl;
  a.download = $('tx-download').dataset.name || 'file';
  a.click();
});

$('tx-leave').addEventListener('click', leave);
window.addEventListener('beforeunload', () => session?.close());

/* ---------- Deep link: ?room=CODE opens the Transfer tab and joins ---------- */
const roomParam = new URLSearchParams(location.search).get('room');
if (roomParam) {
  // Wait one tick so app.js has wired up the tab buttons.
  setTimeout(() => {
    document.querySelector('.tab[data-view="transfer"]')?.click();
    $('rx-code').value = roomParam.toUpperCase().slice(0, 6);
    startReceiving(roomParam);
  });
}
