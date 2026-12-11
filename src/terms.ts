import { randomBytes } from "node:crypto";
import { toBytes } from "./bytes.js";
import type { TokenWeight } from "./types.js";

/** Version of the tokenizer this package implements. All writers to a namespace must match. */
export const TOKENIZER_VERSION = 1;

/** Most term ids one search or recall feature cue may carry. */
export const MAX_QUERY_TERMS = 256;

/** Most reference types a search, recall or predict filter may name. */
export const MAX_TYPES = 8;

const FNV_OFFSET = 14695981039346656037n;
const FNV_PRIME = 1099511628211n;
const U64 = (1n << 64n) - 1n;
const MAX_TERM_LEN = 64;

function fnv1a(bytes: Uint8Array): bigint {
  let h = FNV_OFFSET;
  for (let i = 0; i < bytes.length; i++) {
    h ^= BigInt(bytes[i] as number);
    h = (h * FNV_PRIME) & U64;
  }
  return h;
}

/**
 * Hashes one already-normalized token to its u64 term id (FNV-1a 64 over the UTF-8 bytes).
 * The token is not lowercased or truncated; {@link tokenize} does that.
 */
export function termId(token: Uint8Array | string): bigint {
  return fnv1a(toBytes(token));
}

function isAlnum(b: number): boolean {
  return (b >= 0x30 && b <= 0x39) || (b >= 0x61 && b <= 0x7a) || (b >= 0x41 && b <= 0x5a);
}

function cmp(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Tokenizes text into sparse features (tokenizer version 1): split on every byte that is not
 * ASCII alphanumeric (so any non-ASCII byte separates), lowercase ASCII, truncate tokens to 64
 * bytes, hash with {@link termId}, count occurrences. Sorted ascending by id, deduplicated.
 * No stemming, stopwords or Unicode folding; single-character tokens are kept.
 */
export function tokenize(text: string): TokenWeight[] {
  const b = toBytes(text);
  const tf = new Map<bigint, number>();
  const buf = new Uint8Array(MAX_TERM_LEN);
  let i = 0;
  while (i < b.length) {
    while (i < b.length && !isAlnum(b[i] as number)) i++;
    const start = i;
    while (i < b.length && isAlnum(b[i] as number)) i++;
    if (i === start) continue;
    const n = Math.min(i - start, MAX_TERM_LEN);
    for (let k = 0; k < n; k++) {
      let c = b[start + k] as number;
      if (c >= 0x41 && c <= 0x5a) c += 0x20;
      buf[k] = c;
    }
    const id = fnv1a(buf.subarray(0, n));
    tf.set(id, (tf.get(id) ?? 0) + 1);
  }
  return [...tf].map(([id, weight]) => ({ id, weight })).sort((a, c) => cmp(a.id, c.id));
}

/** Tokenizes text into a query term run: sorted, deduplicated ids, no weights. */
export function queryTerms(text: string): bigint[] {
  return termIds(tokenize(text));
}

/** The ids of a sparse feature run, in order. */
export function termIds(pairs: readonly TokenWeight[]): bigint[] {
  return pairs.map((p) => p.id);
}

/** Sorted ascending and deduplicated. The input is not modified. */
export function normalizeTerms(ids: readonly bigint[]): bigint[] {
  return [...new Set(ids)].sort(cmp);
}

/** Sorted by id; duplicate ids are merged by summing weights as float32. */
export function normalizeSparse(pairs: readonly TokenWeight[]): TokenWeight[] {
  const sorted = pairs.map((p) => ({ id: p.id, weight: Math.fround(p.weight) })).sort((a, b) => cmp(a.id, b.id));
  const out: TokenWeight[] = [];
  for (const p of sorted) {
    const last = out[out.length - 1];
    if (last !== undefined && last.id === p.id) last.weight = Math.fround(last.weight + p.weight);
    else out.push(p);
  }
  return out;
}

/**
 * Derives a u64 isolation key from bytes (FNV-1a 64). A partition label, not a security
 * boundary: derive it from server-issued ids, never user-controlled strings. Every writer to a
 * namespace must derive keys the same way. 0n means no isolation.
 */
export function hashIsolationKey(b: Uint8Array | string): bigint {
  return fnv1a(toBytes(b));
}

/** A random non-zero episode id for a client-chosen episode. */
export function newEpisodeId(): bigint {
  for (;;) {
    const id = randomBytes(8).readBigUInt64LE(0);
    if (id !== 0n) return id;
  }
}
