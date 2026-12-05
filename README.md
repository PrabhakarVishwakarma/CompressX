# CompressX

**Compress files, images and videos in your browser, and send them end-to-end encrypted.**
All compression algorithms are written from scratch in JavaScript, with no zlib, pako or codec libraries.

- **Live:** https://faqeer.in
- **Project:** BCA (Data Science & AI) final-year project, Shri Ramswaroop Memorial University
- **Team:** Udit Sahu, Prabhakar Vishwakarma
- **Guide:** Mr. Prem Kumar Yadav

---

## Features

### Compress
- **Any file:** lossless LZ77 + Huffman coding, restored byte-for-byte (CRC-32 checked)
- **Images:** DCT compression (JPEG-style) with a live quality slider, side-by-side preview and a PSNR quality score
- **Videos:** I/P-frame compression with motion search, a built-in player and WebM export
- **Smart routing:** the file type decides the method automatically
- **Honest stats:** original size, compressed size, % saved (or "Grew" when a file can't shrink), time and a byte-frequency chart

### Transfer
- **Room codes:** the sender gets a 6-character code, a share link and a **QR code**
- **End-to-end encryption:** ECDH P-256 key exchange, HKDF and AES-256-GCM
- **Security code:** the same 6 digits on both screens prove no one is in the middle
- **Integrity:** a SHA-256 check of the whole file
- **Optional compression** before sending
- **Large files:** up to 1 GB, sent in 64 KB chunks with backpressure
- **Nothing stored:** the server only relays encrypted chunks

### Interface
- **Minimal:** three tabs (Compress, Transfer, About) with light and dark themes
- **Works on phones:** usable at 375 px, keyboard accessible, respects reduced motion

---

## How it works

| Part | Method |
|---|---|
| Huffman | Byte frequencies → min-heap → canonical codes (max 15 bits) → 512-entry lookup-table decoder |
| LZ77 | 4 KB window, 3-byte hash chains, lazy matching |
| LZH (files) | LZ77 streams, each Huffman-coded, in 1 MB blocks; a block that won't shrink is stored raw |
| DCT (images) | RGB → YCbCr → 4:2:0 subsampling → 8×8 DCT → quantisation → zigzag → run-length → LZH |
| Video | I-frames like images; P-frames use 16×16 macroblocks: skip, or three-step motion search + DCT of the difference; half-pixel chroma; coded block pattern |
| QR code | Byte mode, level M, versions 1–10, Reed-Solomon over GF(256), best of 8 masks |
| Encryption | Fresh ECDH keys per receiver → HKDF-SHA-256 → AES-256-GCM; each chunk is bound to its transfer and position |
| Flow control | Sender buffer kept under 256 KB, server pauses the sender when the receiver lags, 64-chunk ack window |

All heavy work runs in Web Workers, so the page never freezes.

---

## Run locally

```bash
npm install
npm start          # http://localhost:3000
npm test           # 44 automated tests
npm run bench      # compression ratio and speed compared with gzip
```

- Requires Node.js 18 or newer.
- Encryption needs **HTTPS or localhost**: browsers only expose Web Crypto in a secure context.

---

## Project structure

```
server/
  index.js                 Express + gzip + security headers
  rooms.js                 WebSocket rooms, relay, backpressure
public/
  index.html, css/         Minimal UI
  js/app.js                Compress tab
  js/transfer-ui.js        Transfer tab
  js/transfer.js           Encrypted send/receive sessions
  js/secure-channel.js     ECDH, HKDF, AES-GCM, security code
  js/qr.js                 QR code encoder
  js/codec.js, format.js   .cx container (name, type, size, CRC-32)
  js/algorithms/           huffman, lz77, lzh, dct, video, bitio
  js/workers/              compression and media workers
tests/                     node:test suites + benchmark
docs/                      Report notes and screenshots
Dockerfile, DEPLOY.md      Production deployment
```

---

## The `.cx` file

- **Header:** magic `CX`, version, method, CRC-32, original size, file name, MIME type
- **Payload by method:** 1 = LZ77+Huffman, 2 = DCT image, 3 = I/P video

---

## Testing

- **44 tests** run with `npm test`:
  - Codecs: round trips, edge cases, corrupted input
  - Video: no drift between encoder and decoder
  - Encryption: tamper, replay and man-in-the-middle detection
  - QR: decoded by the independent `jsQR` library
  - Relay server
- **Manual checks** in Chrome: every feature, transfers up to 300 MB, cancelling from either side, phone layout
- **Results and benchmarks:** [docs/REPORT-NOTES.md](docs/REPORT-NOTES.md)

---

## Limitations

- **Video:** no audio, first 60 seconds only, and it plays in CompressX's own player (WebM export is available)
- **DCT is lossy:** restored images are close to the original, not identical
- **Relay, not peer-to-peer:** data goes through the server, but encrypted so the server can't read it
- **File size:** up to 1 GB, because files are held in memory

---

## Deployment

- **Live at https://faqeer.in:** Docker container behind Caddy (automatic HTTPS) on a VPS
- **Steps and update command:** [DEPLOY.md](DEPLOY.md)
