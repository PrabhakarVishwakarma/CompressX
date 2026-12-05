// End-to-end encrypted file transfer over the WebSocket relay.
//
// Flow
//   sender:   create room -> wait for receiver
//   both:     exchange ECDH public keys ('key' messages) -> derive AES-256-GCM
//             session key + 6-digit verification code (secure-channel.js)
//   sender:   (compress) -> encrypted offer (file name, size, SHA-256 hidden from the server)
//   receiver: accept
//   sender:   stream encrypted chunks; receiver acknowledges every ACK_EVERY chunks
//   receiver: decrypt + verify each chunk (GCM) -> verify SHA-256 of the whole
//             file -> decompress (if compressed) -> done
//
// Flow control works at two levels:
//   1. Sender buffer: never queue more than BUFFER_LIMIT (256 KB) in the
//      browser's WebSocket buffer; wait for it to drain first.
//   2. End-to-end window: at most WINDOW chunks may be sent but not yet
//      acknowledged by the receiver, so a slow receiver slows the sender.
// The relay server also pauses the sender's socket when the receiver's
// buffer exceeds 256 KB (see server/rooms.js).
//
// Chunk frame (binary): u32 sequence number (little-endian) + IV (12) + ciphertext + tag (16).
// The ciphertext's additional authenticated data is "chunk:<transfer id>:<sequence>".

import { runCompression } from './workers.js';
import { SpeedMeter } from './util.js';
import {
  assertSupported, createKeyPair, deriveSession, encrypt, decrypt, encryptJson, decryptJson,
  sha256Hex, toBase64, fromBase64, IV_BYTES, TAG_BYTES,
} from './secure-channel.js';

export const CHUNK_SIZE = 64 * 1024;
export const WINDOW = 64; // 4 MB in flight
export const ACK_EVERY = 16;
export const BUFFER_LIMIT = 256 * 1024;
export const MAX_FILE_SIZE = 1024 * 1024 * 1024; // 1 GB (whole file is held in memory)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const noop = () => {};
const randomId = () => toBase64(crypto.getRandomValues(new Uint8Array(9))).replace(/[+/=]/g, 'x');

export function wsUrl() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws`;
}

/** Thin wrapper over WebSocket with typed JSON handlers. */
export class Channel {
  constructor() {
    this.handlers = new Map();
    this.waiters = [];
    this.onBinary = null;
    this.ws = null;
    this.closed = false;
  }

  open() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl());
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error('Could not connect to the CompressX server'));
      ws.onclose = () => {
        this.closed = true;
        this.emit({ t: 'close' });
      };
      ws.onmessage = (e) => {
        if (typeof e.data === 'string') {
          let msg;
          try { msg = JSON.parse(e.data); } catch { return; }
          if (msg && typeof msg.t === 'string') this.emit(msg);
        } else if (this.onBinary) {
          this.onBinary(e.data);
        }
      };
    });
  }

  emit(msg) {
    const waiter = this.waiters.find((w) => w.types.includes(msg.t));
    if (waiter) {
      this.waiters = this.waiters.filter((w) => w !== waiter);
      if (msg.t === 'error') return waiter.reject(new Error(msg.message));
      if (msg.t === 'close') return waiter.reject(new Error('Connection closed'));
      return waiter.resolve(msg);
    }
    this.handlers.get(msg.t)?.(msg);
  }

  on(type, fn) {
    this.handlers.set(type, fn);
  }

  /** Sends a message and resolves with the first reply of one of `types` (rejects on server error). */
  request(msg, types) {
    return new Promise((resolve, reject) => {
      this.waiters.push({ types: [...types, 'error', 'close'], resolve, reject });
      this.send(msg);
    });
  }

  send(msg) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  sendBinary(buf) {
    if (this.ws?.readyState !== WebSocket.OPEN) throw new Error('Connection closed');
    this.ws.send(buf);
  }

  /** Waits until the browser's outgoing buffer is below BUFFER_LIMIT. */
  async drain() {
    while (this.ws.bufferedAmount > BUFFER_LIMIT) {
      if (this.closed) throw new Error('Connection closed');
      await sleep(4);
    }
  }

  close() {
    this.closed = true;
    try { this.ws?.close(); } catch {}
  }
}

function frame(seq, payload) {
  const buf = new Uint8Array(4 + payload.length);
  new DataView(buf.buffer).setUint32(0, seq, true);
  buf.set(payload, 4);
  return buf.buffer;
}

/**
 * Sender side.
 * hooks: onCode(code), onPeer(connected), onSecure(verificationCode), onStatus(text),
 *        onProgress({done, total, speed}), onDone(stats), onError(err), onDeclined()
 */
export class SendSession {
  constructor(hooks = {}) {
    this.h = {
      onCode: noop, onPeer: noop, onSecure: noop, onStatus: noop, onProgress: noop,
      onDone: noop, onError: noop, onDeclined: noop, ...hooks,
    };
    this.ch = new Channel();
    this.peer = false;
    this.secure = null; // { key, code } once the handshake with the current receiver is done
    this.gen = 0; // increments for every receiver, so late handshakes for old peers are ignored
    this.busy = false;
    this.closing = false;
  }

  async start() {
    assertSupported();
    await this.ch.open();
    const ch = this.ch;

    ch.on('peer-joined', () => {
      const gen = ++this.gen;
      this.peer = true;
      this.secure = null;
      this.keys = createKeyPair();
      this.keys
        .then(({ pub }) => gen === this.gen && ch.send({ t: 'key', pub: toBase64(pub) }))
        .catch((err) => this.h.onError(err));
      this.h.onPeer(true);
    });
    ch.on('key', async (m) => {
      const gen = this.gen;
      try {
        const mine = await this.keys;
        const peerPub = fromBase64(m.pub);
        const session = await deriveSession(mine.pair, peerPub, mine.pub, peerPub);
        if (gen !== this.gen || !this.peer) return;
        this.secure = session;
        this.h.onSecure(session.code);
      } catch (err) {
        this.h.onError(err);
      }
    });
    ch.on('peer-left', () => {
      this.gen++;
      this.peer = false;
      this.secure = null;
      this.h.onPeer(false);
      if (this.busy) this.fail(new Error('The receiver disconnected'));
    });
    ch.on('ack', (m) => {
      if (!this.job || m.id !== this.job.id) return;
      this.job.acked = Math.max(this.job.acked, Number(m.count) || 0);
      this.job.wake?.();
    });
    ch.on('done', (m) => this.job && m.id === this.job.id && this.job.finish?.(m));
    ch.on('accept', (m) => this.job && m.id === this.job.id && this.job.accept?.());
    ch.on('decline', (m) => this.job && m.id === this.job.id && this.job.decline?.());
    ch.on('cancel', () => this.busy && this.fail(new Error('The receiver cancelled the transfer')));
    ch.on('close', () => {
      if (this.closing) return;
      this.fail(new Error('Connection to the server was lost'));
      this.h.onError(new Error('Connection to the server was lost'));
    });
    ch.on('error', (m) => this.h.onError(new Error(m.message)));

    const { code } = await ch.request({ t: 'create' }, ['created']);
    this.code = code;
    this.h.onCode(code);
    return code;
  }

  fail(err) {
    this.job?.reject?.(err);
  }

  /** Prepares (optionally compresses) and sends a file. Resolves with stats when the receiver confirms. */
  async send(file, { compress = true } = {}) {
    if (!this.peer || !this.secure) throw new Error('No secure connection to a receiver yet');
    if (this.busy) throw new Error('A transfer is already running');
    if (file.size > MAX_FILE_SIZE) throw new Error('File is too large (max 1 GB)');
    this.busy = true;
    this.cancelRequested = false;
    const { key } = this.secure;
    const gen = this.gen;
    const t0 = performance.now();
    try {
      let data = new Uint8Array(await file.arrayBuffer());
      let compressed = false;
      let compressMs = 0;
      if (compress && data.length > 0) {
        this.h.onStatus('Compressing…');
        const tc = performance.now();
        const copy = data.slice().buffer;
        const msg = await runCompression(
          { op: 'compress', buffer: copy, name: file.name, mime: file.type, level: 'fast' },
          [copy],
          (d, t) => this.h.onStatus(`Compressing ${Math.round((d / t) * 100)}%`)
        );
        compressMs = performance.now() - tc;
        if (msg.buffer.byteLength < data.length * 0.98) {
          data = new Uint8Array(msg.buffer);
          compressed = true;
        }
      }
      if (this.cancelRequested) throw new Error('Cancelled');
      if (gen !== this.gen || !this.peer) throw new Error('The receiver disconnected');

      this.h.onStatus('Hashing…');
      const sha256 = await sha256Hex(data);
      const chunks = Math.max(1, Math.ceil(data.length / CHUNK_SIZE));
      const job = (this.job = { id: randomId(), acked: 0 });
      const meta = {
        name: file.name,
        mime: file.type,
        size: file.size,
        wireSize: data.length,
        chunks,
        chunkSize: CHUNK_SIZE,
        compressed,
        sha256,
      };

      this.h.onStatus('Waiting for the receiver to accept…');
      const offer = { t: 'offer', id: job.id, enc: await encryptJson(key, meta, `offer:${job.id}`) };
      const accepted = await new Promise((resolve, reject) => {
        job.accept = () => resolve(true);
        job.decline = () => resolve(false);
        job.reject = reject;
        this.ch.send(offer);
      });
      if (!accepted) {
        this.h.onDeclined();
        return null;
      }

      // Stream encrypted chunks with buffer + window flow control.
      this.h.onStatus('Sending (encrypted)…');
      const ts = performance.now();
      const meter = new SpeedMeter();
      let failed = null;
      const done = new Promise((resolve, reject) => {
        job.finish = (m) => (m.ok ? resolve(m) : reject(new Error(m.message || 'Receiver reported an error')));
        job.reject = reject;
      });
      done.catch((e) => (failed = e));

      for (let seq = 0; seq < chunks; seq++) {
        while (seq - job.acked >= WINDOW && !failed) {
          await new Promise((r) => {
            job.wake = r;
            setTimeout(r, 200);
          });
        }
        if (failed) throw failed;
        const plain = data.subarray(seq * CHUNK_SIZE, Math.min(data.length, (seq + 1) * CHUNK_SIZE));
        const sealed = await encrypt(key, plain, `chunk:${job.id}:${seq}`);
        await this.ch.drain();
        if (failed) throw failed;
        this.ch.sendBinary(frame(seq, sealed));
        const sent = Math.min(data.length, (seq + 1) * CHUNK_SIZE);
        meter.add(sent);
        if (seq % 4 === 0 || seq === chunks - 1) {
          this.h.onProgress({ done: sent, total: data.length, speed: meter.bytesPerSecond });
        }
      }
      this.h.onStatus('Waiting for the receiver to verify…');
      await done;

      const stats = {
        name: file.name,
        size: file.size,
        wireSize: data.length,
        compressed,
        compressMs,
        transferMs: performance.now() - ts,
        totalMs: performance.now() - t0,
      };
      this.h.onDone(stats);
      return stats;
    } finally {
      this.busy = false;
      this.job = null;
    }
  }

  cancel() {
    if (this.busy) {
      this.cancelRequested = true;
      if (this.job) this.ch.send({ t: 'cancel' });
      this.fail(new Error('Cancelled'));
    }
  }

  close() {
    this.closing = true;
    this.cancel();
    this.ch.close();
  }
}

/**
 * Receiver side.
 * hooks: onJoined(code), onSecure(verificationCode), onOffer(meta), onStatus(text),
 *        onProgress({done, total, speed}), onDone({blob, name, mime, stats}), onError(err), onPeerLeft()
 */
export class ReceiveSession {
  constructor(hooks = {}) {
    this.h = {
      onJoined: noop, onSecure: noop, onOffer: noop, onStatus: noop, onProgress: noop,
      onDone: noop, onError: noop, onPeerLeft: noop, ...hooks,
    };
    this.ch = new Channel();
    this.offer = null;
    this.closing = false;
    this.queue = Promise.resolve(); // incoming messages are processed strictly in order
    this.secure = null;
  }

  enqueue(fn) {
    this.queue = this.queue.then(fn).catch((err) => this.failTransfer(err));
  }

  async join(code) {
    assertSupported();
    this.keys = createKeyPair();
    await this.ch.open();
    const ch = this.ch;
    let resolveReady, rejectReady;
    this.ready = new Promise((res, rej) => { resolveReady = res; rejectReady = rej; });
    this.ready.catch(() => {});

    ch.on('key', (m) =>
      this.enqueue(async () => {
        try {
          const mine = await this.keys;
          const senderPub = fromBase64(m.pub);
          this.secure = await deriveSession(mine.pair, senderPub, senderPub, mine.pub);
          this.h.onSecure(this.secure.code);
          resolveReady();
        } catch (err) {
          rejectReady(err);
          throw err;
        }
      })
    );
    ch.on('offer', (m) => this.enqueue(() => this.handleOffer(m)));
    ch.on('cancel', () => this.enqueue(() => this.abort(new Error('The sender cancelled the transfer'))));
    ch.on('peer-left', () => {
      this.enqueue(() => this.abort(new Error('The sender disconnected')));
      this.h.onPeerLeft();
    });
    ch.on('close', () => !this.closing && this.h.onError(new Error('Connection to the server was lost')));
    ch.on('error', (m) => this.h.onError(new Error(m.message)));
    ch.onBinary = (buf) => this.enqueue(() => this.onChunk(buf));

    await ch.request({ t: 'join', code }, ['joined']);
    const { pub } = await this.keys;
    ch.send({ t: 'key', pub: toBase64(pub) });
    this.h.onJoined(code);
  }

  async handleOffer(m) {
    if (this.offer?.active) return; // ignore new offers while a transfer is running
    await this.ready;
    const meta = await decryptJson(this.secure.key, m.enc, `offer:${m.id}`);
    const valid =
      typeof meta.name === 'string' &&
      Number.isSafeInteger(meta.size) && meta.size >= 0 &&
      Number.isSafeInteger(meta.wireSize) && meta.wireSize >= 0 && meta.wireSize <= MAX_FILE_SIZE &&
      Number.isSafeInteger(meta.chunkSize) && meta.chunkSize > 0 && meta.chunkSize <= CHUNK_SIZE &&
      meta.chunks === Math.max(1, Math.ceil(meta.wireSize / meta.chunkSize)) &&
      typeof meta.sha256 === 'string';
    if (!valid) {
      this.ch.send({ t: 'decline', id: m.id });
      throw new Error('Received an invalid offer');
    }
    this.offer = { ...meta, id: m.id, active: false };
    this.h.onOffer(meta);
  }

  accept() {
    const o = this.offer;
    if (!o || o.active) return;
    o.active = true;
    o.buf = new Uint8Array(o.wireSize);
    o.next = 0;
    o.received = 0;
    o.meter = new SpeedMeter();
    o.t0 = performance.now();
    this.h.onStatus('Receiving (encrypted)…');
    this.ch.send({ t: 'accept', id: o.id });
  }

  decline() {
    if (!this.offer || this.offer.active) return;
    this.ch.send({ t: 'decline', id: this.offer.id });
    this.offer = null;
  }

  abort(err) {
    if (this.offer?.active) {
      this.offer = null;
      this.h.onError(err);
    } else {
      this.offer = null;
    }
  }

  async onChunk(buf) {
    const o = this.offer;
    if (!o?.active || buf.byteLength < 4 + IV_BYTES + TAG_BYTES) return;
    const seq = new DataView(buf).getUint32(0, true);
    if (seq !== o.next) throw new Error(`Chunk ${seq} arrived out of order (expected ${o.next})`);
    const plain = await decrypt(this.secure.key, new Uint8Array(buf, 4), `chunk:${o.id}:${seq}`);
    if (this.offer !== o) return; // cancelled while decrypting
    const offset = seq * o.chunkSize;
    const expected = Math.min(o.chunkSize, o.wireSize - offset);
    if (plain.length !== expected) throw new Error('Chunk has the wrong size');
    o.buf.set(plain, offset);
    o.next++;
    o.received += plain.length;
    o.meter.add(o.received);

    const last = o.next === o.chunks;
    if (o.next % ACK_EVERY === 0 || last) this.ch.send({ t: 'ack', id: o.id, count: o.next });
    if (o.next % 4 === 0 || last) this.h.onProgress({ done: o.received, total: o.wireSize, speed: o.meter.bytesPerSecond });
    if (last) await this.finish();
  }

  failTransfer(err) {
    const o = this.offer;
    if (o) this.ch.send({ t: 'done', id: o.id, ok: false, message: err.message });
    this.offer = null;
    this.h.onError(err);
  }

  async finish() {
    const o = this.offer;
    const transferMs = performance.now() - o.t0;
    this.h.onStatus('Verifying…');
    if ((await sha256Hex(o.buf)) !== o.sha256) throw new Error('Integrity check failed: SHA-256 does not match');
    let data = o.buf, name = o.name, mime = o.mime;
    let decompressMs = 0;
    if (o.compressed) {
      this.h.onStatus('Decompressing…');
      const td = performance.now();
      const msg = await runCompression({ op: 'decompress', buffer: o.buf.buffer }, [o.buf.buffer]);
      decompressMs = performance.now() - td;
      data = new Uint8Array(msg.buffer);
      name = msg.name || name;
      mime = msg.mime || mime;
    }
    if (data.length !== o.size) throw new Error('Size mismatch after decompression');
    this.ch.send({ t: 'done', id: o.id, ok: true });
    this.offer = null;
    this.h.onDone({
      blob: new Blob([data], { type: mime || 'application/octet-stream' }),
      name: safeName(name),
      mime,
      stats: { size: o.size, wireSize: o.wireSize, compressed: o.compressed, transferMs, decompressMs },
    });
  }

  cancel() {
    if (this.offer?.active) {
      this.ch.send({ t: 'cancel' });
      this.offer = null;
    }
  }

  close() {
    this.closing = true;
    this.cancel();
    this.ch.close();
  }
}

/** Strips path separators and control characters from a received file name. */
export function safeName(name) {
  const cleaned = String(name || 'file').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
  return cleaned.slice(0, 200) || 'file';
}
