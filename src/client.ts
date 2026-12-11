import { connect as netConnect } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { inspect } from "node:util";
import { Writer } from "./bytes.js";
import {
  decodeKeyStatus,
  decodeLearnAck,
  decodePredictShareEnd,
  decodePredictShareHit,
  decodeRecallEnd,
  decodeRecallHit,
  decodeSearchEnd,
  decodeSearchHit,
  decodeUpsertAck,
  encodeDelete,
  encodeLearn,
  encodeObserveStatus,
  encodePredictShare,
  encodeRecall,
  encodeSearch,
  encodeUpsert,
} from "./codec.js";
import { ClientConfig, buildTlsOptions, configSecrets, parseAddr, type ConfigInit } from "./config.js";
import { FrameConn } from "./conn.js";
import { ArborError, PredictShareUnsupportedError, ServerError } from "./errors.js";
import { EPISODE_NONE, MAX_RESULT_HITS, Op, PROTOCOL_VERSION, limits } from "./frame.js";
import type {
  CallOptions,
  Client,
  DeleteRequest,
  KeyStatus,
  LearnReport,
  LearnRequest,
  PredictShareHit,
  PredictShareRequest,
  PredictShareResult,
  RecallHit,
  RecallRequest,
  RecallResult,
  SearchHit,
  SearchRequest,
  SearchResult,
  UpsertRequest,
  UpsertResult,
} from "./types.js";

const MAX_SERVER_MESSAGE = 512;
const TLS_HINT = "(TLS is the default; set plaintext only for a local or trusted-network server without TLS)";

/** Truncates a server message to 512 bytes and replaces control characters and invalid UTF-8 with "?". */
export function sanitizeServerMessage(p: Uint8Array): string {
  const b = p.length > MAX_SERVER_MESSAGE ? p.subarray(0, MAX_SERVER_MESSAGE) : p;
  let out = "";
  let i = 0;
  while (i < b.length) {
    const c = b[i] as number;
    let cp = -1;
    let n = 1;
    if (c < 0x80) {
      cp = c;
    } else if (c >= 0xc2 && c <= 0xdf && cont(b, i + 1)) {
      cp = ((c & 0x1f) << 6) | ((b[i + 1] as number) & 0x3f);
      n = 2;
    } else if (c >= 0xe0 && c <= 0xef && cont(b, i + 1) && cont(b, i + 2)) {
      const v = ((c & 0x0f) << 12) | (((b[i + 1] as number) & 0x3f) << 6) | ((b[i + 2] as number) & 0x3f);
      if (v >= 0x800 && (v < 0xd800 || v > 0xdfff)) {
        cp = v;
        n = 3;
      }
    } else if (c >= 0xf0 && c <= 0xf4 && cont(b, i + 1) && cont(b, i + 2) && cont(b, i + 3)) {
      const v =
        ((c & 0x07) << 18) |
        (((b[i + 1] as number) & 0x3f) << 12) |
        (((b[i + 2] as number) & 0x3f) << 6) |
        ((b[i + 3] as number) & 0x3f);
      if (v >= 0x10000 && v <= 0x10ffff) {
        cp = v;
        n = 4;
      }
    }
    i += n;
    if (cp < 0 || cp === 0xfffd || cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) out += "?";
    else out += String.fromCodePoint(cp);
  }
  return out;
}

function cont(b: Uint8Array, i: number): boolean {
  return i < b.length && ((b[i] as number) & 0xc0) === 0x80;
}

function hitCap(limit: number | undefined): number {
  return limit === undefined || limit === 0 || limit > MAX_RESULT_HITS ? MAX_RESULT_HITS : limit;
}

/** Interrupts `conn` when `signal` aborts. Returns a function that detaches and reports whether the call stayed clean. */
function watchSignal(conn: FrameConn, signal: AbortSignal | undefined): () => boolean {
  if (!signal) return () => true;
  let interrupted = false;
  const onAbort = (): void => {
    interrupted = true;
    conn.fail(signal.reason);
  };
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  return () => {
    signal.removeEventListener("abort", onAbort);
    return !interrupted;
  };
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Connects to one namespace for the client's whole life and returns a pooled client. Dials and
 * authenticates one connection to validate the config. Share one client per process and namespace.
 */
export async function connect(config: ClientConfig | ConfigInit, opts?: CallOptions): Promise<Client> {
  const cfg = config instanceof ClientConfig ? config : new ClientConfig(config);
  const client = new ArborClient(cfg);
  try {
    const conn = await client.dial(opts?.signal);
    client.release(conn, true);
  } catch (e) {
    await client.close();
    throw e;
  }
  return client;
}

/** The pooled client returned by {@link connect}. Its string, JSON and inspect forms never include the API key. */
export class ArborClient implements Client {
  readonly #cfg: ClientConfig;
  readonly #idle: FrameConn[] = [];
  #closed = false;
  #streamId = 0n;

  /** @internal Use {@link connect}. */
  constructor(cfg: ClientConfig) {
    this.#cfg = cfg;
  }

  toString(): string {
    return `ArborClient{${this.#cfg.toString()}}`;
  }

  toJSON(): Record<string, unknown> {
    return { config: this.#cfg.toJSON() };
  }

  [inspect.custom](): string {
    return this.toString();
  }

  // ---- connections ----

  /** @internal */
  async dial(signal: AbortSignal | undefined): Promise<FrameConn> {
    signal?.throwIfAborted();
    const cfg = this.#cfg;
    const { host, port } = parseAddr(cfg.addr);
    const socket = cfg.plaintext ? netConnect({ host, port }) : tlsConnect(buildTlsOptions(cfg));
    const conn = new FrameConn(socket);
    const timer = setTimeout(
      () => conn.fail(new ArborError(`arbor: connect timed out after ${cfg.connectTimeoutMs}ms`)),
      cfg.connectTimeoutMs,
    );
    const detach = watchSignal(conn, signal);
    let phase: "connect" | "handshake" = "connect";
    try {
      await new Promise<void>((resolve, reject) => {
        const ready = cfg.plaintext ? "connect" : "secureConnect";
        const onReady = (): void => {
          socket.off("error", onFail);
          socket.off("close", onFail);
          resolve();
        };
        const onFail = (): void => {
          socket.off(ready, onReady);
          reject(conn.error ?? new ArborError("arbor: connection closed"));
        };
        socket.once(ready, onReady);
        socket.once("error", onFail);
        socket.once("close", onFail);
      });
      phase = "handshake";
      await this.#handshake(conn);
      return conn;
    } catch (e) {
      conn.destroy();
      if (signal?.aborted) throw signal.reason;
      if (e instanceof ServerError) throw e;
      if (phase === "connect") {
        throw new ArborError(
          `arbor: failed to connect to ${cfg.addr}: ${errMsg(e)}${cfg.plaintext ? "" : ` ${TLS_HINT}`}`,
          { cause: e },
        );
      }
      throw new ArborError(`arbor: handshake failed: ${errMsg(e)}`, { cause: e });
    } finally {
      clearTimeout(timer);
      detach();
    }
  }

  /** Hello (no reply), Auth, server Capab (ignored), client Capab, Ready. */
  async #handshake(conn: FrameConn): Promise<void> {
    const cfg = this.#cfg;
    const hello = new Writer(8);
    hello.u32(PROTOCOL_VERSION);
    hello.u32(1);
    await this.#write(conn, Op.Hello, EPISODE_NONE, hello.finish());
    const auth = new Writer(32);
    auth.str16(new TextEncoder().encode(configSecrets(cfg).token));
    auth.str16(new TextEncoder().encode(cfg.namespace));
    await this.#write(conn, Op.Auth, EPISODE_NONE, auth.finish());
    await this.#expect(conn, Op.Auth, Op.Capab);
    await this.#write(conn, Op.Capab, EPISODE_NONE, new Uint8Array([0x07]));
    await this.#expect(conn, Op.Capab, Op.Ready);
  }

  async #getConn(signal: AbortSignal | undefined): Promise<FrameConn> {
    if (this.#closed) throw new ArborError("arbor: client is closed");
    signal?.throwIfAborted();
    for (;;) {
      const c = this.#idle.pop();
      if (c === undefined) break;
      if (c.reusable) return c;
      c.destroy();
    }
    return this.dial(signal);
  }

  /** @internal */
  release(conn: FrameConn, reuse: boolean): void {
    if (reuse && !this.#closed && conn.reusable && this.#idle.length < this.#cfg.maxConns) {
      this.#idle.push(conn);
    } else {
      conn.destroy();
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const c of this.#idle.splice(0)) c.destroy();
  }

  // ---- framing ----

  #write(conn: FrameConn, op: number, episode: bigint, payload: Uint8Array): Promise<void> {
    this.#streamId += 1n;
    return conn.writeFrame({ op, streamId: this.#streamId, episodeId: episode, payload });
  }

  async #expect(conn: FrameConn, reqOp: number, want: number): Promise<{ payload: Uint8Array }> {
    const f = await conn.readFrame();
    if (f.op === Op.Error) throw new ServerError(reqOp, sanitizeServerMessage(f.payload));
    if (f.op !== want) {
      throw new ArborError(`arbor: expected op 0x${want.toString(16).padStart(2, "0")}, got 0x${f.op.toString(16).padStart(2, "0")}`);
    }
    return f;
  }

  /** One request, one reply frame of op `want`. A server Error keeps the connection; any other failure drops it. */
  async #roundTrip(
    op: number,
    episode: bigint,
    payload: Uint8Array,
    want: number,
    signal: AbortSignal | undefined,
  ): Promise<Uint8Array> {
    const conn = await this.#getConn(signal);
    const detach = watchSignal(conn, signal);
    let reuse = false;
    try {
      await this.#write(conn, op, episode, payload);
      const f = await this.#expect(conn, op, want);
      reuse = true;
      return f.payload;
    } catch (e) {
      if (e instanceof ServerError) reuse = true;
      throw e;
    } finally {
      const clean = detach();
      this.release(conn, reuse && clean);
    }
  }

  /**
   * One request, then onResult per Result frame until ResultEnd, whose payload is returned. At
   * most `maxHits` Result frames and `limits.maxResponseBytes` of payload are accepted; exceeding
   * either, or any other op, drops the connection.
   */
  async #stream(
    op: number,
    episode: bigint,
    payload: Uint8Array,
    maxHits: number,
    onResult: (p: Uint8Array) => void,
    signal: AbortSignal | undefined,
  ): Promise<Uint8Array> {
    const conn = await this.#getConn(signal);
    const detach = watchSignal(conn, signal);
    let reuse = false;
    try {
      await this.#write(conn, op, episode, payload);
      let hits = 0;
      let total = 0;
      for (;;) {
        const f = await conn.readFrame();
        total += f.payload.length;
        if (total > limits.maxResponseBytes) {
          throw new ArborError(`arbor: response to op 0x${op.toString(16).padStart(2, "0")} exceeds ${limits.maxResponseBytes} bytes`);
        }
        if (f.op === Op.Result) {
          if (++hits > maxHits) {
            throw new ArborError(
              `arbor: server sent more than the ${maxHits} results allowed for op 0x${op.toString(16).padStart(2, "0")}`,
            );
          }
          onResult(f.payload);
        } else if (f.op === Op.ResultEnd) {
          reuse = true;
          return f.payload;
        } else if (f.op === Op.Error) {
          reuse = true;
          throw new ServerError(op, sanitizeServerMessage(f.payload));
        } else {
          throw new ArborError(
            `arbor: unexpected response op 0x${f.op.toString(16).padStart(2, "0")} to op 0x${op.toString(16).padStart(2, "0")}`,
          );
        }
      }
    } finally {
      const clean = detach();
      this.release(conn, reuse && clean);
    }
  }

  // ---- operations ----

  async ping(opts?: CallOptions): Promise<void> {
    await this.#roundTrip(Op.Ping, EPISODE_NONE, new Uint8Array(0), Op.Pong, opts?.signal);
  }

  async flush(opts?: CallOptions): Promise<void> {
    await this.#roundTrip(Op.Flush, EPISODE_NONE, new Uint8Array(0), Op.Ack, opts?.signal);
  }

  async upsertAtom(req: UpsertRequest, opts?: CallOptions): Promise<UpsertResult> {
    const body = encodeUpsert(req);
    const ack = await this.#roundTrip(Op.Upsert, req.episode ?? EPISODE_NONE, body, Op.Ack, opts?.signal);
    return decodeUpsertAck(ack);
  }

  async delete(req: DeleteRequest, opts?: CallOptions): Promise<void> {
    await this.#roundTrip(Op.Delete, EPISODE_NONE, encodeDelete(req), Op.Ack, opts?.signal);
  }

  async search(req: SearchRequest, opts?: CallOptions): Promise<SearchResult> {
    const body = encodeSearch(req);
    const hits: SearchHit[] = [];
    const end = await this.#stream(
      Op.Search,
      req.episode ?? EPISODE_NONE,
      body,
      hitCap(req.limit),
      (p) => void hits.push(decodeSearchHit(p)),
      opts?.signal,
    );
    return { hits, ...decodeSearchEnd(end) };
  }

  async recall(req: RecallRequest, opts?: CallOptions): Promise<RecallResult> {
    const body = encodeRecall(req);
    const hits: RecallHit[] = [];
    const end = await this.#stream(
      Op.Recall,
      req.episode ?? EPISODE_NONE,
      body,
      hitCap(req.limit),
      (p) => void hits.push(decodeRecallHit(p)),
      opts?.signal,
    );
    return { hits, ...decodeRecallEnd(end) };
  }

  async learn(req: LearnRequest, opts?: CallOptions): Promise<LearnReport> {
    const body = encodeLearn(req);
    const ack = await this.#roundTrip(Op.Learn, req.episode, body, Op.Ack, opts?.signal);
    return decodeLearnAck(ack);
  }

  async predictShare(req: PredictShareRequest, opts?: CallOptions): Promise<PredictShareResult> {
    const body = encodePredictShare(req);
    const hits: PredictShareHit[] = [];
    let end: Uint8Array;
    try {
      end = await this.#stream(
        Op.Predict,
        EPISODE_NONE,
        body,
        MAX_RESULT_HITS,
        (p) => void hits.push(decodePredictShareHit(p)),
        opts?.signal,
      );
    } catch (e) {
      if (e instanceof ServerError && (e.serverMessage === "unknown op" || e.serverMessage === "predict version unsupported")) {
        throw new PredictShareUnsupportedError(e.serverMessage);
      }
      throw e;
    }
    return decodePredictShareEnd(end, hits);
  }

  async observeStatus(isolationKey: bigint, opts?: CallOptions): Promise<KeyStatus> {
    const p = await this.#roundTrip(Op.Observe, EPISODE_NONE, encodeObserveStatus(isolationKey), Op.Result, opts?.signal);
    return decodeKeyStatus(p);
  }
}
