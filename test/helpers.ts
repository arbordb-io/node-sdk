import { readFileSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { decodeHeader, encodeFrame, HEADER_SIZE, Op, type Frame } from "../src/frame.js";

export function le16(v: number): Uint8Array {
  const b = new Uint8Array(2);
  new DataView(b.buffer).setUint16(0, v, true);
  return b;
}
export function le32(v: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, v, true);
  return b;
}
export function le64(v: bigint): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, v, true);
  return b;
}
export function lef32(v: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setFloat32(0, v, true);
  return b;
}
export function lef64(v: number): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setFloat64(0, v, true);
  return b;
}
export function cat(...parts: Array<Uint8Array | number[] | string>): Uint8Array {
  const arrs = parts.map((p) => (typeof p === "string" ? new TextEncoder().encode(p) : Uint8Array.from(p)));
  const out = new Uint8Array(arrs.reduce((n, a) => n + a.length, 0));
  let o = 0;
  for (const a of arrs) {
    out.set(a, o);
    o += a.length;
  }
  return out;
}
export function hex(b: Uint8Array): string {
  return Buffer.from(b).toString("hex");
}
export function refBytes(type: string, id: string): Uint8Array {
  return cat(le16(type.length), type, le16(id.length), id);
}

export const certPem = readFileSync(fileURLToPath(new URL("../../test/fixtures/test-cert.pem", import.meta.url)));
export const keyPem = readFileSync(fileURLToPath(new URL("../../test/fixtures/test-key.pem", import.meta.url)));

export interface ServerOptions {
  tls?: boolean;
  capab?: Uint8Array;
  /** Frames to answer a request with. Stream ids are echoed. Return undefined after writing to ctx.socket directly. */
  handle: (req: Frame, ctx: { conn: number; socket: net.Socket }) => Frame[] | undefined;
}

export class TestServer {
  readonly requests: Frame[] = [];
  readonly auths: Uint8Array[] = [];
  conns = 0;
  readonly #sockets = new Set<net.Socket>();
  readonly #server: net.Server;

  private constructor(server: net.Server) {
    this.#server = server;
  }

  static async start(opts: ServerOptions): Promise<TestServer> {
    let self!: TestServer;
    const onSocket = (socket: net.Socket): void => {
      const conn = ++self.conns;
      self.#sockets.add(socket);
      socket.on("close", () => self.#sockets.delete(socket));
      socket.on("error", () => {});
      let buf = Buffer.alloc(0);
      socket.on("data", (d) => {
        buf = Buffer.concat([buf, d]);
        for (;;) {
          if (buf.length < HEADER_SIZE) return;
          let h;
          try {
            h = decodeHeader(buf.subarray(0, HEADER_SIZE));
          } catch {
            socket.destroy();
            return;
          }
          if (buf.length < HEADER_SIZE + h.length) return;
          const f: Frame = {
            op: h.op,
            streamId: h.streamId,
            episodeId: h.episodeId,
            payload: new Uint8Array(buf.subarray(HEADER_SIZE, HEADER_SIZE + h.length)),
          };
          buf = buf.subarray(HEADER_SIZE + h.length);
          let replies: Frame[] | undefined;
          if (f.op === Op.Hello) replies = [];
          else if (f.op === Op.Auth) {
            self.auths.push(f.payload);
            replies = [{ op: Op.Capab, payload: opts.capab ?? new Uint8Array(0) }];
          } else if (f.op === Op.Capab) replies = [{ op: Op.Ready, payload: new Uint8Array(0) }];
          else {
            self.requests.push(f);
            replies = opts.handle(f, { conn, socket });
          }
          for (const r of replies ?? []) socket.write(encodeFrame({ ...r, streamId: f.streamId }));
        }
      });
    };
    const server = opts.tls
      ? tls.createServer({ cert: certPem, key: keyPem }, onSocket)
      : net.createServer(onSocket);
    self = new TestServer(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return self;
  }

  get addr(): string {
    return `127.0.0.1:${(this.#server.address() as net.AddressInfo).port}`;
  }

  async close(): Promise<void> {
    for (const s of this.#sockets) s.destroy();
    await new Promise<void>((r) => this.#server.close(() => r()));
  }
}

export function searchHit(reserved: bigint, score: number, hit: number, type: string, id: string): Uint8Array {
  return cat(le64(reserved), lef32(score), [hit], refBytes(type, id));
}
export function searchEnd(ep: bigint, returned: number, generated: number): Uint8Array {
  return cat(le64(ep), [returned, generated]);
}
export function recallHit(reserved: bigint, hit: number, cues: number, type: string, id: string): Uint8Array {
  return cat(le64(reserved), [hit, cues], refBytes(type, id), new Uint8Array(10));
}
export function recallEnd(
  ep: bigint,
  outcome: number,
  r: { capped?: number; carried?: number; generated?: number; generatedCues?: number } = {},
): Uint8Array {
  return cat(
    le64(ep),
    [outcome],
    new Uint8Array(11),
    [r.capped ?? 0, r.carried ?? 0, r.generated ?? 0, r.generatedCues ?? 0],
    new Uint8Array(2),
  );
}
export function predictHitFrame(rank: number, kind: number, share: number, type: string, id: string): Uint8Array {
  return cat(le16(rank), [kind], lef64(share), le64(0xa5a5a5a5a5a5a5a5n), refBytes(type, id));
}
export function predictEndFrame(
  status: number,
  flags: number,
  generation: bigint,
  unresolved: number,
  returned: number,
): Uint8Array {
  // Every byte the SDK skips is 0xAA, to prove it is ignored.
  return cat([3, 3, status, flags], le64(generation), new Uint8Array(26).fill(0xaa), le16(unresolved), le16(returned), new Uint8Array(36).fill(0xaa));
}
