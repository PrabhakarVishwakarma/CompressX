# CompressX: Notes for the Project Report

Material for the results, testing and limitations chapters. All numbers were measured on the development laptop (Windows 11, Node 22, Chrome) on 24 November 2026. Re-run `npm test` and `npm run bench` before submitting to refresh them.

## 1. Architecture

| Layer | Technology | Role |
|---|---|---|
| Frontend | HTML5, CSS3, vanilla JavaScript (ES modules) | UI, file routing, frame capture |
| Background threads | Web Workers (`compression.worker.js`, `media.worker.js`) | All compression runs off the main thread; buffers move as Transferable objects (zero copy) |
| Algorithms | Written from scratch, no zlib/pako | Huffman, LZ77, DCT image, I/P-frame video |
| Cryptography | Web Crypto API | ECDH P-256, HKDF-SHA-256, AES-256-GCM, SHA-256 |
| Server | Node.js, Express (gzip), `ws` | Serves the static app; relays WebSocket messages between two peers |
| Storage | None | Rooms live only in memory and are deleted when the sender leaves or after 30 idle minutes |

**Smart routing.** The page looks at the dropped file:
- A `.cx` file is restored; the method byte in its header picks the decoder.
- An image (PNG, JPEG, WebP, BMP, GIF, AVIF) goes to the DCT pipeline. Lossless mode is still available.
- A video goes to the I/P-frame pipeline.
- Anything else uses LZ77 + Huffman.

## 2. The `.cx` file format

| Bytes | Field |
|---|---|
| 2 | Magic `CX` |
| 1 | Version (1) |
| 1 | Method: 1 = LZ77+Huffman, 2 = DCT image, 3 = I/P video |
| 4 | CRC-32: of the original bytes (lossless), or of the payload (image and video, since they are lossy) |
| 8 | Original size |
| 2 + N | File name (UTF-8) |
| 1 + M | MIME type |
| … | Method-specific payload |

## 3. Results

### 3.1 Lossless (LZ77 + Huffman) compared with gzip level 6

Output size as a percentage of the input. Lower is better.

| Data | CompressX Fast | CompressX Balanced | gzip -6 | Encode (Balanced) | Decode |
|---|---|---|---|---|---|
| Source code (1.06 MB of JavaScript) | 26.4% | 25.8% | 21.9% | 40 ms | 11 ms |
| Repetitive server log (760 KB) | 5.4% | **3.5%** | 8.8% | 12 ms | 4 ms |
| Random bytes (1 MB) | 100% (stored) | 100% (stored) | 100% | 23 ms | 2 ms |

Discussion points:
- **Repetitive data:** CompressX beats gzip by 2.5×. Each LZ77 stream (literals, lengths, distances) gets its own Huffman table, so the statistics of each are modelled separately.
- **Source code:** gzip is slightly better because its window is 32 KB while ours is 4 KB, as the synopsis specifies. Increasing `WINDOW_SIZE` in `lz77.js` closes the gap.
- **Already-compressed data:** random bytes, JPEG, PNG, MP4 and ZIP cannot shrink. Blocks that would grow are stored raw, so the output is at most about 70 bytes larger (the header). The UI reports this honestly as "Grew +x".

### 3.2 DCT image compression

Synthetic 640×480 photo-like image. Raw RGBA size is 1.2 MB.

| Quality | Size | % of raw | PSNR | Encode time |
|---|---|---|---|---|
| 10 | 2.1 KB | 0.17% | 29.4 dB | 45 ms |
| 25 | 5.6 KB | 0.46% | 33.0 dB | 30 ms |
| 50 | 12.3 KB | 1.03% | 34.1 dB | 39 ms |
| 75 | 32.2 KB | 2.68% | 34.1 dB | 33 ms |
| 90 | 76.9 KB | 6.41% | 36.3 dB | 48 ms |
| 100 | 244.0 KB | 20.33% | 38.7 dB | 73 ms |

Measured in the browser:
- A 530 KB photo-style PNG became **39 KB** at quality 75 (−92.6%, 31.3 dB).
- A small 3.3 KB logo with transparency became 2.27 KB (−31%). Lossless mode made the same logo *grow* by 1.4%, because PNG is already DEFLATE-compressed.

PSNR scale: above 40 dB looks identical, 30–40 dB is good, and below 30 dB the loss is visible. PSNR levels off near 39 dB because 4:2:0 chroma subsampling throws away colour detail at any quality setting.

### 3.3 I/P-frame video

| Test | Result |
|---|---|
| 4 s, 640×360 clip with a moving object, encoded at 480×272, 15 fps, quality 60 | 299 KB → **79 KB**; 95% of macroblocks skipped; 44.3 dB |
| Same clip, compressed size compared with raw YCbCr frames | 0.7% of raw |
| Panning texture, 30 frames at 320×192: I-frames only | 194 KB |
| Same clip, I+P frames without half-pixel chroma or coded block pattern | 155 KB |
| + half-pixel chroma interpolation | 102 KB |
| + coded block pattern (all-zero blocks not stored) | **95 KB** (49% of I-only) |
| Static background clip: I+P compared with I-only | 15 KB vs 167 KB (11×) |

The ablation rows in this table show the effect of each technique on its own.

### 3.4 End-to-end encrypted transfer

Two browser tabs on the same laptop (localhost), so these numbers measure software overhead, not network speed.

| File | Compression | Sent over the network | Throughput | Verified |
|---|---|---|---|---|
| CSV log, 2.41 MB | On | 384 KB (−84%) | 32.9 MB/s | ✓ |
| Patterned binary, 8 MB | On | 528 KB (−94%) | 32.2 MB/s | SHA-256 ✓ |
| Random binary, 60 MB, plaintext (Phase 4) | Skipped automatically | 60 MB | 47.5 MB/s | CRC ✓ |
| Random binary, 60 MB, AES-256-GCM (Phase 5) | Skipped automatically | 60 MB | 34.9 MB/s | SHA-256 ✓ |

Encryption costs about 27% of localhost throughput. Over a real internet link, network speed is the bottleneck, not the encryption.

## 4. Security design (transfer)

| Threat | Mitigation |
|---|---|
| Server or network reads the file | AES-256-GCM with a key derived via ECDH P-256 + HKDF. Only public keys pass through the server. File name, size and hash are also encrypted. |
| Tampering with a chunk | GCM authentication tag. Any modified byte makes decryption fail. |
| Reordering, replaying or swapping chunks | AAD = `chunk:<transfer id>:<sequence>`. A chunk only decrypts at its own position in its own transfer. |
| Man-in-the-middle (for example a malicious server swapping keys) | 6-digit security code from SHA-256(sender public key ‖ receiver public key), shown on both screens. A swapped key gives different codes. |
| Corrupted or incomplete file | SHA-256 of the whole transmitted file checked by the receiver. Decompression also verifies CRC-32. |
| Key reuse or a later key leak | Fresh ephemeral keys for every receiver; nothing is stored (forward secrecy). |
| Malicious file names | Received names are sanitised (no path separators or control characters). |
| Cross-site scripting | Strict Content-Security-Policy (`script-src 'self'`); all user strings rendered with `textContent`. |
| Overload | 1 MB maximum frame; a full room rejects a third peer; idle rooms expire; dead sockets are dropped by ping/pong. |

## 5. Flow control (backpressure)

1. **Sender buffer:** the sender waits whenever `WebSocket.bufferedAmount` is above 256 KB.
2. **Server:** if the receiver's socket buffer is above 256 KB, the server pauses reading the sender's TCP socket until the receiver's socket emits `drain`.
3. **End-to-end window:** at most 64 chunks (4 MB) may be unacknowledged. The receiver sends an ack every 16 chunks.

Result: a 150 MB transfer ran steadily at about 44 MB/s and could be cancelled from either side mid-stream.

## 6. Testing

`npm test` runs 39 automated tests (node:test):

| Area | Tests | Examples |
|---|---|---|
| Huffman, LZ77, LZH, container | 10 | Round trips for empty, 1-byte, all-256-byte, random and highly skewed (Fibonacci) inputs; 15-bit code length limit; multi-block files; stored fallback; corrupted and truncated files rejected; CRC-32 check value |
| DCT image | 9 | DCT/IDCT inverse, flat block → DC only, quality scaling, odd sizes, 1×1 image, alpha preserved exactly, corruption detected |
| Video | 7 | Every frame decodes; decoder output equals the encoder's reconstruction (no drift); still scenes skipped; motion compensation beats I-only; corruption detected |
| Secure channel | 6 | Both sides derive the same key and code; tamper, replay and wrong-key failures; MITM gives different codes; malformed keys rejected; SHA-256 test vector |
| Relay server | 7 | Room codes, JSON and binary relay, full and unknown rooms, cleanup when the sender leaves, rejoin, 12.5 MB in-order stream |

Manual browser tests (Chrome):
- Compress and restore for text, image and video
- Quality slider and lossless switch
- Transparency
- Built-in player and WebM export, including stopping a recording midway
- Encrypted transfers of 2.4 MB, 8 MB, 60 MB and 150 MB between two tabs
- Cancel from either side
- Sender leaving
- 375 px phone layout
- Light and dark theme

## 7. Known limitations (be upfront about these in the viva)

- **Video has no audio**, and only the first 60 seconds are compressed. Frames are captured by seeking a `<video>` element in the page. The output plays in CompressX's built-in player; WebM export re-encodes in real time.
- **Our video files are often larger than the original MP4/WebM** at the same resolution. H.264 and VP9 use sub-pixel motion search, multiple reference frames, intra prediction, deblocking and arithmetic coding. Our output is compared fairly against raw frames.
- **DCT is lossy**, so restored images are close to the original, not bit-identical (PSNR is reported). JPEG input can come out larger, because JPEG is already a DCT codec with tuned entropy coding.
- **The LZ77 window is 4 KB** (per the synopsis), which is about 15% behind gzip on source code.
- **Files up to 1 GB**, held in memory during compression and transfer.
- **Data goes through a relay**, not peer-to-peer: "end-to-end" means the relay only ever sees ciphertext. True peer-to-peer would need WebRTC.
- **Encryption needs a secure context** (HTTPS or localhost), because browsers only expose Web Crypto there.
- **Only Chrome was tested** in depth. Module workers need Chrome 80+, Edge 80+, Firefox 114+ or Safari 15+.

## 8. Future work

- WebRTC data channels for direct peer-to-peer transfer
- Audio (for example ADPCM) and sub-pixel luma motion search for video
- Larger LZ77 window and an optimal-parsing encoder
- Streaming compression (`File.stream()`) to remove the 1 GB memory limit
- Resumable transfers
