import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { createServer } from '../server/index.js';
import { CODE_ALPHABET, CODE_LENGTH, MAX_FAILED_JOINS } from '../server/rooms.js';

let srv, url, base;

before(async () => {
  srv = createServer({ log: () => {} });
  await new Promise((r) => srv.server.listen(0, r));
  const { port } = srv.server.address();
  url = `ws://localhost:${port}/ws`;
  base = `http://localhost:${port}`;
});

after(() => new Promise((r) => srv.server.close(r)));

/** Connects a client that queues incoming JSON and binary messages. */
async function client(ip) {
  const ws = new WebSocket(url, ip ? { headers: { 'x-forwarded-for': ip } } : undefined);
  ws.binaryType = 'arraybuffer';
  const queue = [];
  const waiters = [];
  ws.on('message', (data, isBinary) => {
    const msg = isBinary ? { binary: new Uint8Array(data) } : JSON.parse(data.toString());
    const w = waiters.shift();
    w ? w(msg) : queue.push(msg);
  });
  await new Promise((r, j) => { ws.once('open', r); ws.once('error', j); });
  return {
    ws,
    send: (m) => ws.send(JSON.stringify(m)),
    next: () =>
      new Promise((resolve, reject) => {
        if (queue.length) return resolve(queue.shift());
        const t = setTimeout(() => reject(new Error('timeout')), 2000);
        waiters.push((m) => { clearTimeout(t); resolve(m); });
      }),
    close: () => ws.close(),
  };
}

async function pair() {
  const a = await client();
  a.send({ t: 'create' });
  const { code } = await a.next();
  const b = await client();
  b.send({ t: 'join', code: code.toLowerCase() }); // codes are case-insensitive
  assert.equal((await b.next()).t, 'joined');
  assert.equal((await a.next()).t, 'peer-joined');
  return { a, b, code };
}

test('Health endpoint and static page are served', async () => {
  const h = await (await fetch(`${base}/health`)).json();
  assert.equal(h.ok, true);
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /CompressX/);
});

test('Room codes are 6 characters from the unambiguous alphabet', async () => {
  const a = await client();
  a.send({ t: 'create' });
  const msg = await a.next();
  assert.equal(msg.t, 'created');
  assert.equal(msg.code.length, CODE_LENGTH);
  for (const ch of msg.code) assert.ok(CODE_ALPHABET.includes(ch));
  a.close();
});

test('JSON control messages and binary chunks are relayed both ways', async () => {
  const { a, b } = await pair();
  a.send({ t: 'offer', name: 'x.txt', size: 3 });
  assert.deepEqual(await b.next(), { t: 'offer', name: 'x.txt', size: 3 });
  b.send({ t: 'accept' });
  assert.equal((await a.next()).t, 'accept');

  const chunk = new Uint8Array([1, 2, 3, 250]);
  a.ws.send(chunk);
  assert.deepEqual((await b.next()).binary, chunk);
  a.close();
  b.close();
});

test('Unknown codes, full rooms and unknown types are rejected', async () => {
  const c = await client();
  c.send({ t: 'join', code: 'ZZZZZZ' });
  assert.match((await c.next()).message, /not found/);

  const { a, b, code } = await pair();
  c.send({ t: 'join', code });
  assert.match((await c.next()).message, /full/);

  a.send({ t: 'nonsense' });
  assert.match((await a.next()).message, /Unknown/);
  for (const x of [a, b, c]) x.close();
});

test('Room is removed when the sender leaves, and the receiver is told', async () => {
  const { a, b, code } = await pair();
  assert.ok(srv.rooms.rooms.has(code));
  a.close();
  assert.deepEqual(await b.next(), { t: 'peer-left', role: 'sender' });
  assert.equal(srv.rooms.rooms.has(code), false);
  b.close();
});

test('A new receiver can join after the first one leaves', async () => {
  const { a, b, code } = await pair();
  b.close();
  assert.deepEqual(await a.next(), { t: 'peer-left', role: 'receiver' });
  const c = await client();
  c.send({ t: 'join', code });
  assert.equal((await c.next()).t, 'joined');
  assert.equal((await a.next()).t, 'peer-joined');
  a.close();
  c.close();
});

test('Large binary stream arrives complete and in order', async () => {
  const { a, b } = await pair();
  const N = 200, SIZE = 64 * 1024; // 12.5 MB through the relay
  (async () => {
    for (let i = 0; i < N; i++) {
      const buf = new Uint8Array(SIZE).fill(i & 255);
      new DataView(buf.buffer).setUint32(0, i, true);
      a.ws.send(buf);
      while (a.ws.bufferedAmount > 1 << 20) await new Promise((r) => setTimeout(r, 1));
    }
  })();
  for (let i = 0; i < N; i++) {
    const { binary } = await b.next();
    assert.equal(binary.length, SIZE);
    assert.equal(new DataView(binary.buffer).getUint32(0, true), i);
  }
  a.close();
  b.close();
});

test('Guessing room codes is rate-limited per client', async () => {
  const { a, b, code } = await pair(); // the real room exists...
  const g = await client('203.0.113.7'); // a guesser with its own address
  try {
    for (let i = 0; i < MAX_FAILED_JOINS; i++) {
      g.send({ t: 'join', code: 'QQQQ' + String(i).padStart(2, '0') });
      assert.match((await g.next()).message, /not found/);
    }
    b.close();
    await a.next(); // peer-left, so the room has a free slot
    g.send({ t: 'join', code }); // ...but even the right code is refused after too many misses
    assert.match((await g.next()).message, /Too many wrong codes/);
    const other = await client('198.51.100.9'); // other people are not affected
    other.send({ t: 'join', code });
    assert.equal((await other.next()).t, 'joined');
    other.close();
  } finally {
    a.close();
    b.close();
    g.close();
  }
});
