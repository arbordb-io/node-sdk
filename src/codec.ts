import { Reader, Writer, checkU64, checkUint, toBytes } from "./bytes.js";
import { ArborError, NoEpisodeError, PredictShareUnsupportedError } from "./errors.js";
import { normalizeSparse, normalizeTerms, MAX_QUERY_TERMS, MAX_TYPES } from "./terms.js";
import type {
  Cue,
  DeleteRequest,
  KeyStatus,
  LearnReport,
  LearnRequest,
  LearningOutcome,
  PredictShareHit,
  PredictShareRequest,
  PredictShareResult,
  PredictStatus,
  RecallHit,
  RecallLearning,
  RecallRequest,
  Ref,
  SearchHit,
  SearchRequest,
  UpsertRequest,
  UpsertResult,
} from "./types.js";

export const DEFAULT_REF_TYPE = "uuid";
export const MAX_CUES = 8;
export const MAX_CARRIED = 3;
export const MAX_DREW_ON = 16;
export const MAX_PREDICT_CUES = 8;
export const MAX_PREDICT_SHARE_WORK = 16384;
export const PREDICT_SHARE_VERSION = 3;

const utf8 = new TextEncoder();

// Request body flag bits.
const SF_ISO = 0x01;
const SF_MODE_SHIFT = 1;
const SF_MODE_MASK = 0x07;
const SF_DVEC = 0x10;
const SF_TYPES = 0x20;
const RF_ISO = 0x01;
const RF_TYPES = 0x02;
const RF_NEW_EPISODE = 0x04;
const LF_ACTED = 0x01;
const LF_REWARD = 0x02;
const LF_CLOSE = 0x04;
const LF_DREW = 0x08;
const LF_SCOPED = 0x20;
const DF_ISO = 0x01;
const UF_DENSE = 0x01;
const UF_SPARSE = 0x02;
const UF_ISO = 0x04;
const UF_PROVENANCE = 0x20;
const PF_GENERATED = 0x20;
const PDF_ISO = 0x01;
const PDF_TYPES = 0x02;
const PDF_MIN_GEN = 0x04;

const CUE_FEATURES = 1;
const CUE_REFERENCE = 2;
const CUE_CARRIED = 3;

const HIT_LEARNED = 0x01 | 0x02 | 0x10;
const HIT_GENERATED = 0x04;
const HIT_FIRED = 0x08;

// ---- shared helpers ----

interface NormRef {
  type: Uint8Array;
  id: Uint8Array;
}

function normRef(r: Ref, what: string): NormRef {
  const refType = r.refType ?? DEFAULT_REF_TYPE;
  const type = utf8.encode(refType);
  const id = toBytes(r.refId);
  if (type.length === 0 || id.length === 0) {
    throw new ArborError(`arbor: ${what} needs a non-empty type and id`);
  }
  if (type.length > 0xffff || id.length > 0xffff) {
    throw new ArborError(`arbor: ${what} exceeds the u16 length prefix`);
  }
  return { type, id };
}

function putRef(w: Writer, r: NormRef): void {
  w.str16(r.type);
  w.str16(r.id);
}

function putTypes(w: Writer, types: readonly string[]): void {
  if (types.length === 0 || types.length > MAX_TYPES) {
    throw new ArborError(`arbor: a type filter names 1..${MAX_TYPES} types, got ${types.length}`);
  }
  w.u8(types.length);
  for (const t of types) w.str16(utf8.encode(t));
}

function checkTypes(types: readonly string[] | undefined): void {
  if (types !== undefined && types.length > MAX_TYPES) {
    throw new ArborError(`arbor: a type filter names at most ${MAX_TYPES} types, got ${types.length}`);
  }
}

function putDense(w: Writer, v: ArrayLike<number>): void {
  w.u32(v.length);
  for (let i = 0; i < v.length; i++) w.f32(v[i] as number);
}

function putTerms(w: Writer, terms: readonly bigint[]): void {
  w.u16(terms.length);
  for (const t of terms) w.u64(t);
}

function checkFeatures(terms: readonly bigint[] | undefined, dim: number): bigint[] {
  const t = normalizeTerms(terms ?? []);
  for (const id of t) checkU64("term id", id);
  if (t.length > MAX_QUERY_TERMS) {
    throw new ArborError(`arbor: ${t.length} query terms, at most ${MAX_QUERY_TERMS}`);
  }
  if (t.length === 0 && dim === 0) {
    throw new ArborError("arbor: a query needs terms or a dense embedding");
  }
  if (dim > 0xffff) {
    throw new ArborError(`arbor: embedding of ${dim} dims exceeds 65535`);
  }
  return t;
}

function iso(v: bigint | undefined): bigint {
  return v === undefined ? 0n : checkU64("isolationKey", v);
}

function limitOf(v: number | undefined): number {
  return v === undefined ? 0 : checkUint("limit", v, 0xffffffff);
}

// ---- upsert ----

/**
 * Upsert body: {ref_type, ref_id, u8 flags, u32 text_len=0, [dense], [sparse], [u64 iso],
 * [provenance]}. No text and no metadata block are sent.
 */
export function encodeUpsert(r: UpsertRequest): Uint8Array {
  const ref = normRef(r, "a reference");
  const sparse = normalizeSparse(r.sparse ?? []);
  for (const p of sparse) checkU64("term id", p.id);
  if (sparse.length > 0xffff) {
    throw new ArborError(`arbor: ${sparse.length} sparse terms exceeds 65535`);
  }
  const dense = r.dense ?? [];
  if (dense.length > 0xffff) {
    throw new ArborError(`arbor: embedding of ${dense.length} dims exceeds 65535`);
  }
  const isoKey = iso(r.isolationKey);
  if (r.episode !== undefined) checkU64("episode", r.episode);

  const w = new Writer(32 + ref.type.length + ref.id.length + 4 * dense.length + 12 * sparse.length);
  putRef(w, ref);
  let flags = 0;
  if (dense.length > 0) flags |= UF_DENSE;
  if (sparse.length > 0) flags |= UF_SPARSE;
  if (isoKey !== 0n) flags |= UF_ISO;
  if (r.generated) flags |= UF_PROVENANCE;
  w.u8(flags);
  w.u32(0);
  if (flags & UF_DENSE) putDense(w, dense);
  if (flags & UF_SPARSE) {
    w.u16(sparse.length);
    for (const p of sparse) w.u64(p.id);
    for (const p of sparse) w.f32(p.weight);
  }
  if (flags & UF_ISO) w.u64(isoKey);
  if (flags & UF_PROVENANCE) w.u8(PF_GENERATED);
  return w.finish();
}

/** Upsert Ack: {u64 reserved}{u8 flags}, exactly 9 bytes. */
export function decodeUpsertAck(p: Uint8Array): UpsertResult {
  if (p.length !== 9) throw new ArborError(`arbor: upsert Ack payload of ${p.length} bytes (want 9)`);
  return { fired: ((p[8] as number) & HIT_FIRED) !== 0 };
}

// ---- delete ----

/** Delete body: {ref_type, ref_id}[u8 flags, u64 iso]; no trailer without an isolation key. */
export function encodeDelete(r: DeleteRequest): Uint8Array {
  const ref = normRef(r, "a reference");
  const isoKey = iso(r.isolationKey);
  const w = new Writer(16 + ref.type.length + ref.id.length);
  putRef(w, ref);
  if (isoKey !== 0n) {
    w.u8(DF_ISO);
    w.u64(isoKey);
  }
  return w.finish();
}

// ---- search ----

const MATCH_WIRE: Record<string, number> = { sparse: 0, dense: 1, hybrid: 2 };

function resolveMatch(m: SearchRequest["match"], terms: number, dim: number): "sparse" | "dense" | "hybrid" {
  if (m === undefined || m === "auto") {
    if (terms > 0 && dim > 0) return "hybrid";
    return dim > 0 ? "dense" : "sparse";
  }
  if (!(m in MATCH_WIRE)) throw new ArborError(`arbor: unknown search match "${String(m)}" (learned ranking is recall)`);
  return m;
}

/** Throws if the request is not one the server's search accepts. */
export function validateSearch(q: SearchRequest): void {
  encodeSearch(q);
}

/**
 * Search body: {u16 n, n x u64 term (sorted asc), u32 limit, u8 flags, [u64 iso],
 * [u32 dim, dim x f32], [u8 n_types, n_types x (u16 len, type)]}.
 */
export function encodeSearch(q: SearchRequest): Uint8Array {
  checkTypes(q.types);
  const emb = q.embedding ?? [];
  if (q.match !== undefined && q.match !== "auto" && !(q.match in MATCH_WIRE)) {
    throw new ArborError(`arbor: unknown search match "${String(q.match)}" (learned ranking is recall)`);
  }
  const terms = checkFeatures(q.terms, emb.length);
  const match = resolveMatch(q.match, terms.length, emb.length);
  const limit = limitOf(q.limit);
  const isoKey = iso(q.isolationKey);
  if (q.episode !== undefined) checkU64("episode", q.episode);
  const types = q.types ?? [];

  const w = new Writer(16 + 8 * terms.length + 4 * emb.length);
  let flags = ((MATCH_WIRE[match] as number) & SF_MODE_MASK) << SF_MODE_SHIFT;
  if (isoKey !== 0n) flags |= SF_ISO;
  if (emb.length > 0) flags |= SF_DVEC;
  if (types.length > 0) flags |= SF_TYPES;
  putTerms(w, terms);
  w.u32(limit);
  w.u8(flags);
  if (flags & SF_ISO) w.u64(isoKey);
  if (flags & SF_DVEC) putDense(w, emb);
  if (flags & SF_TYPES) putTypes(w, types);
  return w.finish();
}

/** Search Result frame: {u64 reserved, f32 score, u8 flags, u16 len, type, u16 len, id}. */
export function decodeSearchHit(p: Uint8Array): SearchHit {
  const c = new Reader(p);
  c.skip(8);
  const score = c.f32();
  const fired = (c.u8() & HIT_FIRED) !== 0;
  const ref = c.ref();
  if (!c.ok) throw new ArborError("arbor: truncated search result frame");
  return { ...ref, score, fired };
}

export const SEARCH_END_LEN = 10;

/** Search ResultEnd: {u64 episode_id}{u8 reserved}{u8 generated}, exactly 10 bytes. */
export function decodeSearchEnd(p: Uint8Array): { episodeId: bigint; generated: number } {
  if (p.length !== SEARCH_END_LEN) {
    throw new ArborError(`arbor: search ResultEnd payload of ${p.length} bytes (want ${SEARCH_END_LEN})`);
  }
  const c = new Reader(p);
  return { episodeId: c.u64(), generated: p[9] as number };
}

// ---- recall ----

interface CheckedRecall {
  terms: bigint[][];
  refs: (NormRef | null)[];
}

function checkRecall(r: RecallRequest): CheckedRecall {
  const n = r.cues?.length ?? 0;
  if (n === 0 || n > MAX_CUES) {
    throw new ArborError(`arbor: a recall carries 1..${MAX_CUES} cues, got ${n}`);
  }
  if (r.newEpisode && r.episode !== undefined && r.episode !== 0n) {
    throw new ArborError("arbor: newEpisode asks the server for an episode; episode must be unset");
  }
  checkTypes(r.types);
  const terms: bigint[][] = [];
  const refs: (NormRef | null)[] = [];
  let carried = 0;
  r.cues.forEach((q: Cue, i: number) => {
    if (q.carried) {
      if (q.ref === undefined) {
        throw new ArborError(`arbor: cue ${i} is carried but has no ref; only a reference is carried`);
      }
      carried++;
    }
    if (q.ref !== undefined) {
      if ((q.terms?.length ?? 0) > 0 || (q.embedding?.length ?? 0) > 0) {
        throw new ArborError(`arbor: cue ${i} is a reference and features; a cue is one or the other`);
      }
      refs.push(normRef(q.ref, `reference cue ${i}`));
      terms.push([]);
      return;
    }
    refs.push(null);
    try {
      terms.push(checkFeatures(q.terms, q.embedding?.length ?? 0));
    } catch (e) {
      throw new ArborError(`cue ${i}: ${(e as Error).message}`, { cause: e });
    }
  });
  if (carried > MAX_CARRIED) {
    throw new ArborError(`arbor: a recall holds at most ${MAX_CARRIED} carried cues, got ${carried}`);
  }
  return { terms, refs };
}

/** Throws if the request is not one the server's recall accepts. */
export function validateRecall(r: RecallRequest): void {
  checkRecall(r);
}

/**
 * Recall body: {u8 n_cues}, per cue {u8 kind} then features {u16 n, n x u64 term, u32 dim,
 * dim x f32} or reference / carried {u16 len, type, u16 len, id}; then {u32 limit}{u8 flags}
 * [u64 iso][u8 n_types, n_types x (u16 len, type)].
 */
export function encodeRecall(r: RecallRequest): Uint8Array {
  const { terms, refs } = checkRecall(r);
  const limit = limitOf(r.limit);
  const isoKey = iso(r.isolationKey);
  if (r.episode !== undefined) checkU64("episode", r.episode);
  const types = r.types ?? [];
  const w = new Writer(64);
  w.u8(r.cues.length);
  r.cues.forEach((q, i) => {
    const ref = refs[i];
    if (ref) {
      w.u8(q.carried ? CUE_CARRIED : CUE_REFERENCE);
      putRef(w, ref);
      return;
    }
    w.u8(CUE_FEATURES);
    putTerms(w, terms[i] as bigint[]);
    putDense(w, q.embedding ?? []);
  });
  let flags = 0;
  if (isoKey !== 0n) flags |= RF_ISO;
  if (types.length > 0) flags |= RF_TYPES;
  if (r.newEpisode) flags |= RF_NEW_EPISODE;
  w.u32(limit);
  w.u8(flags);
  if (flags & RF_ISO) w.u64(isoKey);
  if (flags & RF_TYPES) putTypes(w, types);
  return w.finish();
}

/** Recall Result frame: {8 reserved}{u8 flags}{u8 cues}{ref}{10 reserved}; the length must be exact. */
export function decodeRecallHit(p: Uint8Array): RecallHit {
  const c = new Reader(p);
  c.skip(8);
  const flags = c.u8();
  const cues = c.u8();
  const ref = c.ref();
  c.skip(10);
  if (!c.ok) throw new ArborError("arbor: truncated recall result frame");
  if (c.remaining !== 0) throw new ArborError(`arbor: recall result frame has ${c.remaining} trailing bytes`);
  return {
    ...ref,
    learned: (flags & HIT_LEARNED) !== 0,
    generated: (flags & HIT_GENERATED) !== 0,
    fired: (flags & HIT_FIRED) !== 0,
    cues,
  };
}

export const RECALL_END_LEN = 26;

const OUTCOMES: Record<number, LearningOutcome> = { 1: "applied", 2: "nothing-yet", 3: "absent", 4: "failed" };

/** Recall ResultEnd: exactly 26 bytes; episode id, outcome, capped, carried, generated, generated cues. */
export function decodeRecallEnd(p: Uint8Array): { episodeId: bigint; learning: RecallLearning } {
  if (p.length !== RECALL_END_LEN) {
    throw new ArborError(`arbor: recall ResultEnd payload of ${p.length} bytes (want ${RECALL_END_LEN})`);
  }
  const outcome = OUTCOMES[p[8] as number];
  if (outcome === undefined) {
    throw new ArborError(`arbor: recall ResultEnd has unknown learning outcome ${p[8]}`);
  }
  return {
    episodeId: new Reader(p).u64(),
    learning: {
      outcome,
      capped: p[20] !== 0,
      carried: p[21] as number,
      generated: p[22] as number,
      generatedCues: p[23] as number,
    },
  };
}

// ---- learn ----

/**
 * Learn body: {u8 flags}[f32 reward][u8 n, n x ref]. The episode travels in the frame header.
 * Throws NoEpisodeError for episode 0n.
 */
export function encodeLearn(r: LearnRequest): Uint8Array {
  if (checkU64("episode", r.episode) === 0n) throw new NoEpisodeError();
  if (!r.acted && r.reward === undefined && !r.close && r.drewOn === undefined) {
    throw new ArborError("arbor: a learn request sets acted, reward, drewOn or close");
  }
  if (r.scopedReward && r.reward === undefined) throw new ArborError("arbor: scopedReward requires reward");
  if (r.scopedReward && (r.drewOn?.length ?? 0) === 0) {
    throw new ArborError("arbor: scopedReward requires a non-empty drewOn");
  }
  let flags = 0;
  if (r.scopedReward) flags |= LF_SCOPED;
  if (r.acted) flags |= LF_ACTED;
  if (r.close) flags |= LF_CLOSE;
  if (r.reward !== undefined) {
    if (!(r.reward >= -1 && r.reward <= 1)) {
      throw new ArborError(`arbor: a learn reward must be in [-1, 1], got ${r.reward}`);
    }
    flags |= LF_REWARD;
  }
  const drew: NormRef[] = [];
  if (r.drewOn !== undefined) {
    if (r.drewOn.length === 0 || r.drewOn.length > MAX_DREW_ON) {
      throw new ArborError(`arbor: drewOn names 1..${MAX_DREW_ON} references, got ${r.drewOn.length}`);
    }
    r.drewOn.forEach((d, i) => drew.push(normRef(d, `drewOn reference ${i}`)));
    flags |= LF_DREW;
  }
  const w = new Writer(32);
  w.u8(flags);
  if (r.reward !== undefined) w.f32(r.reward);
  if (r.drewOn !== undefined) {
    w.u8(drew.length);
    for (const d of drew) putRef(w, d);
  }
  return w.finish();
}

/** Learn Ack: {u8 drew}{u8 drew_generated}{u8 trace}{u8 trace_generated}, exactly 4 bytes. */
export function decodeLearnAck(p: Uint8Array): LearnReport {
  if (p.length !== 4) throw new ArborError(`arbor: learn Ack payload of ${p.length} bytes (want 4)`);
  return {
    drewOn: p[0] as number,
    drewOnGenerated: p[1] as number,
    trace: p[2] as number,
    traceGenerated: p[3] as number,
  };
}

// ---- predict ----

const PREDICT_END = 46;
const PREDICT_SHARE_TAIL = 32;
const PREDICT_READ_SHARE = 3;
const PREDICT_HIT_SHARE = 4;
const PREDICT_END_FLAGS = 0x07;
export const PREDICT_END_LEN = PREDICT_END + PREDICT_SHARE_TAIL;

const STATUSES: Record<number, PredictStatus> = {
  2: "answered",
  3: "ambiguous",
  4: "no-information",
  5: "stale",
  6: "incomplete",
};

/** Predict body: {u8 version}{u8 n_cues}{refs}{u8 flags}[u64 iso][type filter][u64 min_generation]{u32 work_budget}. */
export function encodePredictShare(r: PredictShareRequest): Uint8Array {
  const n = r.cues?.length ?? 0;
  if (n === 0 || n > MAX_PREDICT_CUES) {
    throw new ArborError(`arbor: a predict carries 1..${MAX_PREDICT_CUES} cues, got ${n}`);
  }
  checkTypes(r.types);
  const budget = r.workBudget ?? 0;
  if (!Number.isInteger(budget) || budget < 0 || budget > MAX_PREDICT_SHARE_WORK) {
    throw new ArborError(`arbor: a predict work budget is at most ${MAX_PREDICT_SHARE_WORK}, got ${budget}`);
  }
  const cues = r.cues.map((c, i) => normRef(c, `predict cue ${i}`));
  const isoKey = iso(r.isolationKey);
  const minGen = r.minGeneration === undefined ? 0n : checkU64("minGeneration", r.minGeneration);
  const types = r.types ?? [];
  const w = new Writer(64);
  w.u8(PREDICT_SHARE_VERSION);
  w.u8(cues.length);
  for (const c of cues) putRef(w, c);
  let flags = 0;
  if (isoKey !== 0n) flags |= PDF_ISO;
  if (types.length > 0) flags |= PDF_TYPES;
  if (minGen !== 0n) flags |= PDF_MIN_GEN;
  w.u8(flags);
  if (flags & PDF_ISO) w.u64(isoKey);
  if (flags & PDF_TYPES) putTypes(w, types);
  if (flags & PDF_MIN_GEN) w.u64(minGen);
  w.u32(budget);
  return w.finish();
}

/** Predict Result frame: {u16 rank}{u8 kind}{f64 share}{8 reserved}{ref}; the length must be exact. */
export function decodePredictShareHit(p: Uint8Array): PredictShareHit {
  const c = new Reader(p);
  const rank = c.u16();
  const kind = c.u8();
  const share = c.f64();
  c.skip(8);
  const ref = c.ref();
  if (!c.ok) throw new ArborError("arbor: truncated predict result frame");
  if (c.remaining !== 0) throw new ArborError(`arbor: predict result frame has ${c.remaining} trailing bytes`);
  if (kind !== PREDICT_HIT_SHARE) throw new ArborError(`arbor: predict hit has unknown kind ${kind}`);
  return { rank, ...ref, share };
}

/** Predict ResultEnd, fixed length; bytes not reported are reserved and skipped. `hits` are the ones already collected. */
export function decodePredictShareEnd(p: Uint8Array, hits: PredictShareHit[]): PredictShareResult {
  if (p.length > 0 && p[0] !== PREDICT_SHARE_VERSION) {
    throw new PredictShareUnsupportedError(`server answered version ${p[0]}`);
  }
  if (p.length !== PREDICT_END_LEN) {
    throw new ArborError(`arbor: predict ResultEnd payload of ${p.length} bytes (want ${PREDICT_END_LEN})`);
  }
  if (p[1] !== PREDICT_READ_SHARE) throw new ArborError(`arbor: predict ResultEnd has unknown read kind ${p[1]}`);
  const status = STATUSES[p[2] as number];
  if (status === undefined) throw new ArborError(`arbor: predict ResultEnd has unknown status ${p[2]}`);
  const flags = p[3] as number;
  if ((flags & ~PREDICT_END_FLAGS) !== 0) {
    throw new ArborError(`arbor: predict ResultEnd has unknown flags 0x${flags.toString(16).padStart(2, "0")}`);
  }
  const dv = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const counted = dv.getUint16(40, true);
  if (counted !== hits.length) {
    throw new ArborError(`arbor: predict ResultEnd counts ${counted} hits, ${hits.length} arrived`);
  }
  if ((status === "incomplete" || status === "stale") && hits.length !== 0) {
    throw new ArborError("arbor: an incomplete or stale predict returned hits; refusing the result");
  }
  return {
    status,
    hits,
    generation: dv.getBigUint64(4, true),
    unresolved: dv.getUint16(38, true),
    capped: (flags & 0x01) !== 0,
    truncated: (flags & 0x04) !== 0,
  };
}

// ---- observe ----

const OBSERVE_STATUS_KIND = 0x16;
const KEY_STATUS_GEN_AT = 10;
const KEY_STATUS_PRESENT_AT = 18;
export const KEY_STATUS_LEN = 2 + 8 + 8 + 1 + 7 * 8 + 2 * 4;

/** Observe body: {u8 kind}{u64 iso}. */
export function encodeObserveStatus(isolationKey: bigint): Uint8Array {
  const w = new Writer(9);
  w.u8(OBSERVE_STATUS_KIND);
  w.u64(checkU64("isolationKey", isolationKey));
  return w.finish();
}

/** Status reply, fixed length; only the present flag and the generation are read. */
export function decodeKeyStatus(p: Uint8Array): KeyStatus {
  if (p.length !== KEY_STATUS_LEN) {
    throw new ArborError(`arbor: status payload of ${p.length} bytes (want ${KEY_STATUS_LEN})`);
  }
  const dv = new DataView(p.buffer, p.byteOffset, p.byteLength);
  return {
    present: p[KEY_STATUS_PRESENT_AT] !== 0,
    generation: dv.getBigUint64(KEY_STATUS_GEN_AT, true),
  };
}
