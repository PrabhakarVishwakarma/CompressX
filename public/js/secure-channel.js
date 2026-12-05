// End-to-end encryption for transfers (Web Crypto API).
//
// 1. Each side creates a fresh ECDH P-256 key pair for every session and sends
//    only its PUBLIC key through the relay server.
// 2. Both sides combine their private key with the other's public key and get
//    the same shared secret; the server, which only saw public keys, cannot.
// 3. HKDF-SHA-256 turns the secret into an AES-256-GCM session key.
// 4. Every message is encrypted with a fresh random 96-bit IV. Additional
//    authenticated data (AAD) binds each ciphertext to its purpose, e.g.
//    "chunk:<transfer id>:<sequence>", so chunks cannot be reordered, replayed
//    or swapped between transfers without decryption failing.
// 5. A 6-digit verification code is derived from both public keys. If a
//    man-in-the-middle replaced the keys, the two screens show different codes.
//
// Works in browsers (secure contexts: https or localhost) and in Node >= 19.

const subtle = globalThis.crypto?.subtle;
const enc = new TextEncoder();
const HKDF_INFO = enc.encode('CompressX v1 transfer key');
export const IV_BYTES = 12;
export const TAG_BYTES = 16;

export function isSupported() {
  return !!subtle && (typeof isSecureContext === 'undefined' || isSecureContext);
}

export function assertSupported() {
  if (!isSupported()) {
    throw new Error('Encrypted transfer needs a secure connection. Open CompressX over https:// (or on localhost).');
  }
}

/** Fresh ephemeral key pair; returns the CryptoKeyPair and the raw public key bytes. */
export async function createKeyPair() {
  assertSupported();
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const pub = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
  return { pair, pub };
}

/**
 * Derives the session from my key pair and the peer's raw public key.
 * `senderPub` / `receiverPub` fix the byte order so both sides agree.
 * @returns {Promise<{key: CryptoKey, code: string}>}
 */
export async function deriveSession(myPair, peerPubRaw, senderPub, receiverPub) {
  assertSupported();
  if (!(peerPubRaw instanceof Uint8Array) || peerPubRaw.length !== 65 || peerPubRaw[0] !== 4) {
    throw new Error('Invalid public key from peer');
  }
  const peerKey = await subtle.importKey('raw', peerPubRaw, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const secret = await subtle.deriveBits({ name: 'ECDH', public: peerKey }, myPair.privateKey, 256);
  const hkdfKey = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  const salt = concat(senderPub, receiverPub);
  const key = await subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: HKDF_INFO },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  return { key, code: await verificationCode(senderPub, receiverPub) };
}

/** 6-digit code from SHA-256(senderPub || receiverPub), shown as "123 456". */
export async function verificationCode(senderPub, receiverPub) {
  const h = new Uint8Array(await subtle.digest('SHA-256', concat(enc.encode('CompressX code'), senderPub, receiverPub)));
  const n = ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) >>> 0;
  const digits = String(n % 1_000_000).padStart(6, '0');
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

/** Encrypts bytes. Output: IV (12 bytes) || ciphertext || GCM tag (16 bytes). */
export async function encrypt(key, plaintext, aad) {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = new Uint8Array(
    await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad), tagLength: 128 }, key, plaintext)
  );
  return concat(iv, ct);
}

/** Decrypts the output of encrypt(); throws if the data or AAD was tampered with. */
export async function decrypt(key, data, aad) {
  if (data.length < IV_BYTES + TAG_BYTES) throw new Error('Encrypted data is too short');
  try {
    const pt = await subtle.decrypt(
      { name: 'AES-GCM', iv: data.subarray(0, IV_BYTES), additionalData: enc.encode(aad), tagLength: 128 },
      key,
      data.subarray(IV_BYTES)
    );
    return new Uint8Array(pt);
  } catch {
    throw new Error('Decryption failed: the data was modified or the keys do not match');
  }
}

export async function encryptJson(key, obj, aad) {
  return toBase64(await encrypt(key, enc.encode(JSON.stringify(obj)), aad));
}

export async function decryptJson(key, b64, aad) {
  return JSON.parse(new TextDecoder().decode(await decrypt(key, fromBase64(b64), aad)));
}

export async function sha256Hex(data) {
  const h = new Uint8Array(await subtle.digest('SHA-256', data));
  return Array.from(h, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function toBase64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function fromBase64(b64) {
  if (typeof b64 !== 'string') throw new Error('Invalid encoded data');
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
