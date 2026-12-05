// WebSocket rooms: pairs a sender and a receiver under a 6-character code and
// relays their messages. The server never stores, inspects or decrypts file
// data: binary chunks are forwarded as-is and kept only in socket buffers.
//
// Protocol (JSON text frames):
//   client -> server  {t:'create'}                 create a room (caller is the sender)
//   server -> client  {t:'created', code}
//   client -> server  {t:'join', code}             join as the receiver
//   server -> client  {t:'joined', code}           to the receiver
//   server -> client  {t:'peer-joined'}            to the sender
//   server -> client  {t:'peer-left', role}        when the other side disconnects
//   server -> client  {t:'error', message}
//   any RELAY_TYPES message is forwarded unchanged to the other peer.
// Binary frames are forwarded unchanged to the other peer.

import { WebSocketServer } from 'ws';
import { randomInt } from 'node:crypto';

export const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I, O, 0, 1
export const CODE_LENGTH = 6;
export const HIGH_WATER = 256 * 1024; // pause the sender if the receiver's buffer exceeds this
export const MAX_CHUNK = 1024 * 1024; // largest accepted frame
export const MAX_FAILED_JOINS = 20; // wrong room codes allowed per IP...
export const FAILED_JOIN_WINDOW_MS = 10 * 60 * 1000; // ...per 10 minutes

const RELAY_TYPES = new Set(['hello', 'key', 'offer', 'accept', 'decline', 'ack', 'done', 'cancel']);

export function attachRooms(server, opts = {}) {
  const {
    path = '/ws',
    maxRooms = 1000,
    idleMs = 30 * 60 * 1000,
    heartbeatMs = 30 * 1000,
    log = () => {},
  } = opts;

  const wss = new WebSocketServer({ server, path, maxPayload: MAX_CHUNK + 1024 });
  /** @type {Map<string, {sender: any, receiver: any, lastActive: number}>} */
  const rooms = new Map();
  /** Wrong-code attempts per client IP, to stop anyone guessing room codes. */
  const failedJoins = new Map(); // ip -> { count, since }

  function clientIp(req) {
    const remote = req.socket.remoteAddress || '';
    // Behind the local reverse proxy (Caddy), trust its X-Forwarded-For header.
    const local = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
    const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    return local && fwd ? fwd : remote;
  }

  function tooManyFailures(ip) {
    const f = failedJoins.get(ip);
    if (!f) return false;
    if (Date.now() - f.since > FAILED_JOIN_WINDOW_MS) {
      failedJoins.delete(ip);
      return false;
    }
    return f.count >= MAX_FAILED_JOINS;
  }

  function recordFailure(ip) {
    const f = failedJoins.get(ip);
    if (!f || Date.now() - f.since > FAILED_JOIN_WINDOW_MS) failedJoins.set(ip, { count: 1, since: Date.now() });
    else f.count++;
  }

  function newCode() {
    for (let attempt = 0; attempt < 100; attempt++) {
      let code = '';
      for (let i = 0; i < CODE_LENGTH; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
      if (!rooms.has(code)) return code;
    }
    throw new Error('Could not allocate a room code');
  }

  const send = (ws, msg) => ws && ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg));
  const peerOf = (ws) => {
    const room = ws.room && rooms.get(ws.room);
    if (!room) return null;
    return ws.role === 'sender' ? room.receiver : room.sender;
  };

  function leave(ws) {
    const room = ws.room && rooms.get(ws.room);
    if (!room) return;
    const peer = peerOf(ws);
    if (ws.role === 'sender') {
      // The sender owns the room: close it entirely.
      rooms.delete(ws.room);
      if (peer) {
        send(peer, { t: 'peer-left', role: 'sender' });
        peer.room = null;
        resume(peer);
      }
      log(`room ${ws.room} closed`);
    } else {
      room.receiver = null;
      send(peer, { t: 'peer-left', role: 'receiver' });
      resume(peer);
    }
    ws.room = null;
  }

  // Server-side backpressure: if the receiver's outgoing buffer is above the
  // high-water mark, stop reading from the sender's TCP socket until it drains.
  function relayBinary(from, to, data) {
    to.send(data, { binary: true });
    if (to.bufferedAmount > HIGH_WATER && !from.paused && to._socket) {
      from.paused = true;
      from._socket.pause();
      to._socket.once('drain', () => resume(from));
    }
  }

  function resume(ws) {
    if (ws && ws.paused) {
      ws.paused = false;
      ws._socket?.resume();
    }
  }

  wss.on('connection', (ws, req) => {
    ws.ip = clientIp(req);
    ws.isAlive = true;
    ws.room = null;
    ws.role = null;
    ws.on('pong', () => (ws.isAlive = true));

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const peer = peerOf(ws);
        if (!peer) return send(ws, { t: 'error', message: 'No peer connected' });
        rooms.get(ws.room).lastActive = Date.now();
        return relayBinary(ws, peer, data);
      }

      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return send(ws, { t: 'error', message: 'Invalid message' });
      }
      if (!msg || typeof msg.t !== 'string') return send(ws, { t: 'error', message: 'Invalid message' });

      if (msg.t === 'create') {
        if (ws.room) leave(ws);
        if (rooms.size >= maxRooms) return send(ws, { t: 'error', message: 'Server is busy, try again later' });
        const code = newCode();
        rooms.set(code, { sender: ws, receiver: null, lastActive: Date.now() });
        ws.room = code;
        ws.role = 'sender';
        log(`room ${code} created`);
        return send(ws, { t: 'created', code });
      }

      if (msg.t === 'join') {
        if (tooManyFailures(ws.ip)) {
          return send(ws, { t: 'error', message: 'Too many wrong codes. Wait 10 minutes and try again.' });
        }
        const code = String(msg.code || '').toUpperCase().trim();
        const room = rooms.get(code);
        if (!room) {
          recordFailure(ws.ip);
          return send(ws, { t: 'error', message: 'Room not found. Check the code.' });
        }
        if (room.sender === ws) return send(ws, { t: 'error', message: 'You cannot join your own room' });
        if (room.receiver) return send(ws, { t: 'error', message: 'Room is full' });
        if (ws.room) leave(ws);
        room.receiver = ws;
        room.lastActive = Date.now();
        ws.room = code;
        ws.role = 'receiver';
        send(ws, { t: 'joined', code });
        send(room.sender, { t: 'peer-joined' });
        return;
      }

      if (msg.t === 'leave') return leave(ws);

      if (RELAY_TYPES.has(msg.t)) {
        const peer = peerOf(ws);
        if (!peer) return send(ws, { t: 'error', message: 'No peer connected' });
        rooms.get(ws.room).lastActive = Date.now();
        return peer.send(data.toString());
      }

      send(ws, { t: 'error', message: `Unknown message type: ${msg.t}` });
    });

    ws.on('close', () => leave(ws));
    ws.on('error', () => leave(ws));
  });

  // Heartbeat: drop dead connections; expire idle rooms.
  const timer = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
    const now = Date.now();
    for (const [ip, f] of failedJoins) if (now - f.since > FAILED_JOIN_WINDOW_MS) failedJoins.delete(ip);
    for (const [code, room] of rooms) {
      if (now - room.lastActive > idleMs) {
        for (const ws of [room.sender, room.receiver]) {
          if (ws) {
            send(ws, { t: 'error', message: 'Room expired' });
            ws.room = null;
          }
        }
        rooms.delete(code);
      }
    }
  }, heartbeatMs);
  timer.unref?.();

  wss.on('close', () => clearInterval(timer));

  return {
    wss,
    rooms,
    close() {
      clearInterval(timer);
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      rooms.clear();
    },
  };
}
