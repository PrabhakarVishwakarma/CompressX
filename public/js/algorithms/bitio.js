// Low-level byte and bit I/O helpers shared by all compression algorithms.
// All multi-byte integers are little-endian unless noted otherwise.

/** Growable byte buffer. */
export class ByteWriter {
  constructor(initialSize = 1024) {
    this.buf = new Uint8Array(Math.max(16, initialSize));
    this.pos = 0;
  }

  ensure(extra) {
    const need = this.pos + extra;
    if (need <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < need) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
  }

  u8(v) {
    this.ensure(1);
    this.buf[this.pos++] = v;
  }

  u16(v) {
    this.ensure(2);
    this.buf[this.pos++] = v & 0xff;
    this.buf[this.pos++] = (v >>> 8) & 0xff;
  }

  u32(v) {
    this.ensure(4);
    this.buf[this.pos++] = v & 0xff;
    this.buf[this.pos++] = (v >>> 8) & 0xff;
    this.buf[this.pos++] = (v >>> 16) & 0xff;
    this.buf[this.pos++] = (v >>> 24) & 0xff;
  }

  bytes(arr) {
    this.ensure(arr.length);
    this.buf.set(arr, this.pos);
    this.pos += arr.length;
  }

  /** Returns a view of the written bytes (no copy). */
  finish() {
    return this.buf.subarray(0, this.pos);
  }
}

/** Sequential reader over a Uint8Array with bounds checking. */
export class ByteReader {
  constructor(data, offset = 0) {
    this.data = data;
    this.pos = offset;
  }

  need(n) {
    if (this.pos + n > this.data.length) {
      throw new Error('Unexpected end of data (file is truncated or corrupt)');
    }
  }

  u8() {
    this.need(1);
    return this.data[this.pos++];
  }

  u16() {
    this.need(2);
    const d = this.data, p = this.pos;
    this.pos += 2;
    return d[p] | (d[p + 1] << 8);
  }

  u32() {
    this.need(4);
    const d = this.data, p = this.pos;
    this.pos += 4;
    return (d[p] | (d[p + 1] << 8) | (d[p + 2] << 16) | (d[p + 3] << 24)) >>> 0;
  }

  bytes(n) {
    this.need(n);
    const out = this.data.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  get remaining() {
    return this.data.length - this.pos;
  }
}

/** MSB-first bit writer. Codes up to 24 bits per call. */
export class BitWriter {
  constructor(initialSize = 1024) {
    this.out = new ByteWriter(initialSize);
    this.acc = 0; // pending bits (always < 8 between calls)
    this.count = 0;
  }

  write(code, len) {
    this.acc = (this.acc << len) | code;
    this.count += len;
    while (this.count >= 8) {
      this.count -= 8;
      this.out.u8((this.acc >>> this.count) & 0xff);
    }
    this.acc &= (1 << this.count) - 1;
  }

  finish() {
    if (this.count > 0) {
      this.out.u8((this.acc << (8 - this.count)) & 0xff);
      this.acc = 0;
      this.count = 0;
    }
    return this.out.finish();
  }
}

/** MSB-first bit reader. peek() supports up to 16 bits; reads past the end yield zeros. */
export class BitReader {
  constructor(data) {
    this.data = data;
    this.pos = 0;
    this.acc = 0;
    this.count = 0;
  }

  refill() {
    // Keep acc below 2^24 before shifting so it never exceeds 32 bits.
    while (this.count <= 16) {
      const b = this.pos < this.data.length ? this.data[this.pos] : 0;
      this.pos++;
      this.acc = (this.acc << 8) | b;
      this.count += 8;
    }
  }

  peek(n) {
    if (this.count < n) this.refill();
    return (this.acc >>> (this.count - n)) & ((1 << n) - 1);
  }

  consume(n) {
    this.count -= n;
    this.acc &= (1 << this.count) - 1;
  }

  /** True once more bits were consumed than the input actually contains. */
  get overrun() {
    return (this.pos - this.data.length) * 8 > this.count;
  }
}
