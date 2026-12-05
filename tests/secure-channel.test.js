import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createKeyPair, deriveSession, encrypt, decrypt, encryptJson, decryptJson, sha256Hex, toBase64, fromBase64,
} from '../public/js/secure-channel.js';

async function handshake() {
  const s = await createKeyPair();
  const r = await createKeyPair();
  const senderSide = await deriveSession(s.pair, r.pub, s.pub, r.pub);
  const receiverSide = await deriveSession(r.pair, s.pub, s.pub, r.pub);
  return { s, r, senderSide, receiverSide };
}

test('Both sides derive the same key and verification code', async () => {
  const { senderSide, receiverSide } = await handshake();
  assert.match(senderSide.code, /^\d{3} \d{3}$/);
  assert.equal(senderSide.code, receiverSide.code);
  const msg = new TextEncoder().encode('hello receiver');
  const ct = await encrypt(senderSide.key, msg, 'chunk:t1:0');
  assert.deepEqual(await decrypt(receiverSide.key, ct, 'chunk:t1:0'), msg);
});

test('Ciphertext does not contain the plaintext and IVs are unique', async () => {
  const { senderSide } = await handshake();
  const msg = new TextEncoder().encode('secret secret secret secret');
  const a = await encrypt(senderSide.key, msg, 'x');
  const b = await encrypt(senderSide.key, msg, 'x');
  assert.notDeepEqual(a.subarray(0, 12), b.subarray(0, 12));
  assert.ok(!Buffer.from(a).includes(Buffer.from('secret')));
  assert.equal(a.length, msg.length + 12 + 16);
});

test('Tampering, wrong chunk number or wrong key all fail', async () => {
  const { senderSide, receiverSide } = await handshake();
  const ct = await encrypt(senderSide.key, new Uint8Array([1, 2, 3, 4]), 'chunk:t1:5');
  const flipped = ct.slice();
  flipped[20] ^= 1;
  await assert.rejects(decrypt(receiverSide.key, flipped, 'chunk:t1:5'), /Decryption failed/);
  await assert.rejects(decrypt(receiverSide.key, ct, 'chunk:t1:6'), /Decryption failed/); // replay/reorder
  const other = await handshake();
  await assert.rejects(decrypt(other.receiverSide.key, ct, 'chunk:t1:5'), /Decryption failed/);
});

test('A man-in-the-middle produces different verification codes', async () => {
  const s = await createKeyPair(), r = await createKeyPair(), m = await createKeyPair();
  // Attacker swaps keys: sender talks to M, receiver talks to M.
  const senderView = await deriveSession(s.pair, m.pub, s.pub, m.pub);
  const receiverView = await deriveSession(r.pair, m.pub, m.pub, r.pub);
  assert.notEqual(senderView.code, receiverView.code);
});

test('Rejects malformed public keys', async () => {
  const s = await createKeyPair();
  await assert.rejects(deriveSession(s.pair, new Uint8Array(65), s.pub, s.pub), /Invalid public key/);
  await assert.rejects(deriveSession(s.pair, s.pub.subarray(1), s.pub, s.pub), /Invalid public key/);
});

test('JSON metadata round-trips and base64 / SHA-256 helpers work', async () => {
  const { senderSide, receiverSide } = await handshake();
  const meta = { name: 'résumé.pdf', size: 12345 };
  const b64 = await encryptJson(senderSide.key, meta, 'offer:abc');
  assert.deepEqual(await decryptJson(receiverSide.key, b64, 'offer:abc'), meta);
  await assert.rejects(decryptJson(receiverSide.key, b64, 'offer:xyz'));
  const bytes = Uint8Array.from({ length: 70000 }, (_, i) => i & 255);
  assert.deepEqual(fromBase64(toBase64(bytes)), bytes);
  assert.equal(
    await sha256Hex(new TextEncoder().encode('abc')),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  );
});
