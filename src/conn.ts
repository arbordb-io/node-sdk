import { ArborError } from "./errors.js";
import { HEADER_SIZE, decodeHeader, encodeFrame, type Frame } from "./frame.js";
import type { Socket } from "node:net";

interface Waiter {
  n: number;
  resolve: (b: Uint8Array) => void;
  reject: (e: unknown) => void;
}

const PAUSE_ABOVE = 64 * 1024;

/** One framed connection. The first failure is kept and fails every pending and later call. */
export class FrameConn {
  readonly socket: Socket;
  #chunks: Uint8Array[] = [];
  #buffered = 0;
  #waiter: Waiter | null = null;
  #error: unknown = null;
  #closed = false;

  constructor(socket: Socket) {
    this.socket = socket;
    socket.on("data", (c: Uint8Array) => this.#onData(c));
    socket.on("error", (e) => this.fail(e));
    socket.on("close", () => this.#onClose());
  }

  get error(): unknown {
    return this.#error;
  }

  /** True when nothing unread or failed is attached: safe to pool. */
  get reusable(): boolean {
    return this.#error === null && !this.#closed && !this.socket.destroyed && this.#buffered === 0 && this.#waiter === null;
  }

  /** Fails the connection with `err` (kept if first) and destroys the socket. */
  fail(err: unknown): void {
    if (this.#error === null) this.#error = err;
    const w = this.#waiter;
    this.#waiter = null;
    if (!this.socket.destroyed) this.socket.destroy();
    w?.reject(this.#error);
  }

  destroy(): void {
    this.fail(new ArborError("arbor: connection closed"));
  }

  #onClose(): void {
    this.#closed = true;
    const w = this.#waiter;
    this.#waiter = null;
    w?.reject(this.#error ?? new ArborError("arbor: connection closed"));
  }

  #onData(c: Uint8Array): void {
    this.#chunks.push(c);
    this.#buffered += c.length;
    const w = this.#waiter;
    if (w && this.#buffered >= w.n) {
      this.#waiter = null;
      w.resolve(this.#take(w.n));
    } else if (!w && this.#buffered >= PAUSE_ABOVE) {
      this.socket.pause();
    }
  }

  #take(n: number): Uint8Array {
    const first = this.#chunks[0] as Uint8Array;
    this.#buffered -= n;
    if (first.length === n) {
      this.#chunks.shift();
      return first;
    }
    if (first.length > n) {
      this.#chunks[0] = first.subarray(n);
      return first.subarray(0, n);
    }
    const out = new Uint8Array(n);
    let off = 0;
    while (off < n) {
      const c = this.#chunks[0] as Uint8Array;
      const need = n - off;
      if (c.length <= need) {
        out.set(c, off);
        off += c.length;
        this.#chunks.shift();
      } else {
        out.set(c.subarray(0, need), off);
        this.#chunks[0] = c.subarray(need);
        off += need;
      }
    }
    return out;
  }

  #readExact(n: number): Promise<Uint8Array> {
    if (n === 0) return this.#error === null ? Promise.resolve(new Uint8Array(0)) : Promise.reject(this.#error);
    if (this.#error !== null) return Promise.reject(this.#error);
    if (this.#buffered >= n) return Promise.resolve(this.#take(n));
    if (this.#closed) return Promise.reject(new ArborError("arbor: connection closed"));
    return new Promise((resolve, reject) => {
      this.#waiter = { n, resolve, reject };
      this.socket.resume();
    });
  }

  /** Reads one frame. A payload over the cap fails before any of it is read. */
  async readFrame(): Promise<Frame> {
    const h = decodeHeader(await this.#readExact(HEADER_SIZE));
    const payload = await this.#readExact(h.length);
    return { op: h.op, flags: h.flags, streamId: h.streamId, episodeId: h.episodeId, payload };
  }

  writeFrame(f: Frame): Promise<void> {
    if (this.#error !== null) return Promise.reject(this.#error);
    const bytes = encodeFrame(f);
    return new Promise((resolve, reject) => {
      this.socket.write(bytes, (err) => {
        if (err) reject(this.#error ?? err);
        else resolve();
      });
    });
  }
}
