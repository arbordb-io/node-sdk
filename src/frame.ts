import { ArborError, FrameTooLargeError } from "./errors.js";

/** Op codes of the wire protocol. */
export const Op = {
  Hello: 0x01,
  Auth: 0x02,
  Capab: 0x03,
  Ping: 0x05,
  Upsert: 0x10,
  Delete: 0x11,
  Learn: 0x12,
  Flush: 0x13,
  Search: 0x20,
  Recall: 0x24,
  Observe: 0x26,
  Predict: 0x27,
  Ack: 0x30,
  Error: 0x31,
  Ready: 0x32,
  Pong: 0x33,
  Result: 0x35,
  ResultEnd: 0x36,
} as const;

export const FRAME_MAGIC = 0x41524252;
export const PROTOCOL_VERSION = 1;
export const HEADER_SIZE = 28;

/** Caps one frame's payload before it is allocated. */
export const MAX_FRAME_PAYLOAD = 16 << 20;

/** Hard maximum of Result frames in one response when the request states no smaller limit. */
export const MAX_RESULT_HITS = 4096;

/** Mutable only so tests can lower the cap on one response's total payload bytes. */
export const limits = { maxResponseBytes: 64 << 20 };

/** Episode id meaning "no episode": a pure read that teaches nothing. */
export const EPISODE_NONE = 0n;

export interface Frame {
  op: number;
  flags?: number;
  streamId?: bigint;
  episodeId?: bigint;
  payload: Uint8Array;
}

/** Serializes a frame: 28-byte little-endian header, then the payload. */
export function encodeFrame(f: Frame): Uint8Array {
  const payload = f.payload;
  const out = new Uint8Array(HEADER_SIZE + payload.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, FRAME_MAGIC, true);
  dv.setUint16(4, PROTOCOL_VERSION, true);
  out[6] = f.op;
  out[7] = f.flags ?? 0;
  dv.setBigUint64(8, f.streamId ?? 0n, true);
  dv.setBigUint64(16, f.episodeId ?? 0n, true);
  dv.setUint32(24, payload.length, true);
  out.set(payload, HEADER_SIZE);
  return out;
}

export interface FrameHeader {
  op: number;
  flags: number;
  streamId: bigint;
  episodeId: bigint;
  length: number;
}

/** Parses and checks a frame header. Rejects an oversized payload before any is read. */
export function decodeHeader(h: Uint8Array): FrameHeader {
  const dv = new DataView(h.buffer, h.byteOffset, h.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== FRAME_MAGIC) {
    throw new ArborError(
      `arbor: bad magic: expected 0x${FRAME_MAGIC.toString(16).padStart(8, "0")}, got 0x${magic.toString(16).padStart(8, "0")}`,
    );
  }
  const version = dv.getUint16(4, true);
  if (version !== PROTOCOL_VERSION) {
    throw new ArborError(`arbor: unsupported protocol version: ${version}`);
  }
  const length = dv.getUint32(24, true);
  if (length > MAX_FRAME_PAYLOAD) throw new FrameTooLargeError(length, MAX_FRAME_PAYLOAD);
  return {
    op: h[6] as number,
    flags: h[7] as number,
    streamId: dv.getBigUint64(8, true),
    episodeId: dv.getBigUint64(16, true),
    length,
  };
}

/** Decodes one whole frame from bytes (header and exact payload). */
export function decodeFrame(b: Uint8Array): Frame {
  if (b.length < HEADER_SIZE) throw new ArborError("arbor: truncated frame header");
  const h = decodeHeader(b.subarray(0, HEADER_SIZE));
  if (b.length - HEADER_SIZE < h.length) throw new ArborError("arbor: failed to read payload");
  return {
    op: h.op,
    flags: h.flags,
    streamId: h.streamId,
    episodeId: h.episodeId,
    payload: b.subarray(HEADER_SIZE, HEADER_SIZE + h.length),
  };
}
