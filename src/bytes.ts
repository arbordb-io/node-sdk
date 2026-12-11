import { ArborError } from "./errors.js";

const U64_MAX = (1n << 64n) - 1n;
const utf8 = new TextEncoder();
const utf8Decode = new TextDecoder();

/** Little-endian append-only byte buffer. */
export class Writer {
  #buf: Uint8Array;
  #dv: DataView;
  #len = 0;

  constructor(capacity = 64) {
    this.#buf = new Uint8Array(Math.max(capacity, 16));
    this.#dv = new DataView(this.#buf.buffer);
  }

  #grow(extra: number): void {
    const need = this.#len + extra;
    if (need <= this.#buf.length) return;
    let cap = this.#buf.length * 2;
    while (cap < need) cap *= 2;
    const next = new Uint8Array(cap);
    next.set(this.#buf.subarray(0, this.#len));
    this.#buf = next;
    this.#dv = new DataView(next.buffer);
  }

  u8(v: number): void {
    this.#grow(1);
    this.#buf[this.#len++] = v;
  }

  u16(v: number): void {
    this.#grow(2);
    this.#dv.setUint16(this.#len, v, true);
    this.#len += 2;
  }

  u32(v: number): void {
    this.#grow(4);
    this.#dv.setUint32(this.#len, v, true);
    this.#len += 4;
  }

  u64(v: bigint): void {
    this.#grow(8);
    this.#dv.setBigUint64(this.#len, v, true);
    this.#len += 8;
  }

  f32(v: number): void {
    this.#grow(4);
    this.#dv.setFloat32(this.#len, v, true);
    this.#len += 4;
  }

  bytes(b: Uint8Array): void {
    this.#grow(b.length);
    this.#buf.set(b, this.#len);
    this.#len += b.length;
  }

  /** u16 length prefix, then the bytes. */
  str16(b: Uint8Array): void {
    if (b.length > 0xffff) {
      throw new ArborError(`arbor: field of ${b.length} bytes exceeds the u16 length prefix`);
    }
    this.u16(b.length);
    this.bytes(b);
  }

  finish(): Uint8Array {
    return this.#buf.subarray(0, this.#len);
  }
}

/** Little-endian cursor over a response. Any over-read latches `ok` to false and yields zeros. */
export class Reader {
  readonly #p: Uint8Array;
  readonly #dv: DataView;
  #o = 0;
  ok = true;

  constructor(p: Uint8Array) {
    this.#p = p;
    this.#dv = new DataView(p.buffer, p.byteOffset, p.byteLength);
  }

  get remaining(): number {
    return this.#p.length - this.#o;
  }

  #need(n: number): boolean {
    if (!this.ok || this.#p.length - this.#o < n) {
      this.ok = false;
      return false;
    }
    return true;
  }

  u8(): number {
    if (!this.#need(1)) return 0;
    return this.#p[this.#o++] as number;
  }

  u16(): number {
    if (!this.#need(2)) return 0;
    const v = this.#dv.getUint16(this.#o, true);
    this.#o += 2;
    return v;
  }

  u32(): number {
    if (!this.#need(4)) return 0;
    const v = this.#dv.getUint32(this.#o, true);
    this.#o += 4;
    return v;
  }

  u64(): bigint {
    if (!this.#need(8)) return 0n;
    const v = this.#dv.getBigUint64(this.#o, true);
    this.#o += 8;
    return v;
  }

  f32(): number {
    if (!this.#need(4)) return 0;
    const v = this.#dv.getFloat32(this.#o, true);
    this.#o += 4;
    return v;
  }

  f64(): number {
    if (!this.#need(8)) return 0;
    const v = this.#dv.getFloat64(this.#o, true);
    this.#o += 8;
    return v;
  }

  skip(n: number): void {
    if (this.#need(n)) this.#o += n;
  }

  /** Copies the next n bytes. */
  bytes(n: number): Uint8Array {
    if (!this.#need(n)) return new Uint8Array(0);
    const v = new Uint8Array(n);
    v.set(this.#p.subarray(this.#o, this.#o + n));
    this.#o += n;
    return v;
  }

  ref(): { refType: string; refId: Uint8Array } {
    const t = this.bytes(this.u16());
    const id = this.bytes(this.u16());
    return { refType: utf8Decode.decode(t), refId: id };
  }
}

/** Returns the UTF-8 bytes of a string, or the bytes unchanged. */
export function toBytes(v: Uint8Array | string): Uint8Array {
  return typeof v === "string" ? utf8.encode(v) : v;
}

/** Throws unless v is a bigint in 0 .. 2^64-1. */
export function checkU64(name: string, v: unknown): bigint {
  if (typeof v !== "bigint") {
    throw new ArborError(`arbor: ${name} must be a bigint`);
  }
  if (v < 0n || v > U64_MAX) {
    throw new ArborError(`arbor: ${name} must be in 0..2^64-1`);
  }
  return v;
}

/** Throws unless v is an integer in 0 .. max. */
export function checkUint(name: string, v: number, max: number): number {
  if (!Number.isInteger(v) || v < 0 || v > max) {
    throw new ArborError(`arbor: ${name} must be an integer in 0..${max}, got ${v}`);
  }
  return v;
}
