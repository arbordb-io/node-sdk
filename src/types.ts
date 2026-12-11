/** A reference id: raw bytes, or a string sent as UTF-8. 1..65535 bytes. */
export type RefId = Uint8Array | string;

/** Per-call options. */
export interface CallOptions {
  /** Cancels the call and any pending network wait; the call rejects with `signal.reason`. */
  signal?: AbortSignal;
}

/** One sparse feature: a u64 term id (see `termId` / `tokenize`) and its term frequency. */
export interface TokenWeight {
  id: bigint;
  weight: number;
}

/** A customer reference: the identity a thing was upserted under. */
export interface Ref {
  /** Free-form reference type; defaults to "uuid". */
  refType?: string;
  refId: RefId;
}

/** A reference as returned by the server. */
export interface ResolvedRef {
  refType: string;
  refId: Uint8Array;
}

/** Search match kind. "auto" picks from what the request carries. */
export type SearchMatch = "auto" | "sparse" | "dense" | "hybrid";

/** Indexes one reference. Re-upserting the same reference updates it. */
export interface UpsertRequest extends Ref {
  /** Dense vector in the namespace's embedding space (at most 65535 dims). */
  dense?: Float32Array | number[];
  /** Sparse features; sorted and merged by the SDK (at most 65535 distinct ids). */
  sparse?: readonly TokenWeight[];
  /** Partition key; 0n or omitted means none. See `hashIsolationKey`. */
  isolationKey?: bigint;
  /**
   * Marks the reference as written from the caller's own output rather than from the world.
   * Reported back on search, recall and learn; it does not change what is stored.
   */
  generated?: boolean;
  /** Non-zero adds the reference to that episode once the write is durable. */
  episode?: bigint;
}

export interface UpsertResult {
  /** True when the reference was added to the request's episode; false without an episode. */
  fired: boolean;
}

/** Removes one reference. Idempotent. */
export interface DeleteRequest extends Ref {
  /** The partition the reference lives in. A namespace that requires isolation refuses none. */
  isolationKey?: bigint;
}

/** A lookup by likeness: keyword, vector, or both combined. */
export interface SearchRequest {
  /** "auto" (default): hybrid with terms and a vector, dense with a vector only, sparse with terms only. */
  match?: SearchMatch;
  /** Caps the results; 0 or omitted takes the server default (20). */
  limit?: number;
  /** Query term ids (`queryTerms`); sorted and deduplicated by the SDK, at most 256. */
  terms?: readonly bigint[];
  embedding?: Float32Array | number[];
  /** Restricts the search to one partition. */
  isolationKey?: bigint;
  /** Filters hits by reference type before the limit cut (at most 8). */
  types?: readonly string[];
  /** Non-zero opens (or extends) that episode on the first 4 returned hits. */
  episode?: bigint;
}

export interface SearchHit extends ResolvedRef {
  /** Orders hits within one search only; do not compare across searches or match kinds. */
  score: number;
  /** True when the hit was added to the request's episode. */
  fired: boolean;
}

export interface SearchResult {
  hits: SearchHit[];
  /** Echoes the request's episode id (0n when none). */
  episodeId: bigint;
  /** Number of hits upserted as generated. */
  generated: number;
}

/** One thing a recall is about: lookup features, or a stored reference. Never both. */
export interface Cue {
  /** Term ids; sorted and deduplicated by the SDK, at most 256. */
  terms?: readonly bigint[];
  embedding?: Float32Array | number[];
  /** A stored reference in the request's partition. Shapes the recall; never returned. */
  ref?: Ref;
  /** Marks `ref` as carried over from an earlier recall in the same conversation (at most 3). */
  carried?: boolean;
}

export interface RecallRequest {
  /** 1..8 cues; `RecallHit.cues` bit c refers to `cues[c]`. */
  cues: readonly Cue[];
  /** Caps the results; 0 or omitted takes the server default (20); the server returns at most 64. */
  limit?: number;
  isolationKey?: bigint;
  /** Filters hits by reference type before the limit cut (at most 8). */
  types?: readonly string[];
  /** Non-zero joins (or opens) that episode on the returned hits. */
  episode?: bigint;
  /** Asks the server to mint an episode (`RecallResult.episodeId`). Requires `episode` unset. */
  newEpisode?: boolean;
}

/** Hits arrive in recall order, which is the answer; there is deliberately no score. */
export interface RecallHit extends ResolvedRef {
  /** True when the hit came from what was learned from use rather than directly from a cue. */
  learned: boolean;
  /** True when the reference was upserted as generated. */
  generated: boolean;
  /** True when the hit was added to the request's episode. */
  fired: boolean;
  /** Bit c is set when cue c found this hit directly. A learned hit may have no bits set. */
  cues: number;
}

export type LearningOutcome = "applied" | "nothing-yet" | "absent" | "failed";

export interface RecallLearning {
  /** Only "applied" means learned results were returned; otherwise the hits are what the cues found. */
  outcome: LearningOutcome;
  /** Carried cues the recall counted. */
  carried: number;
  /** Returned hits upserted as generated. */
  generated: number;
  /** Reference cues naming a generated reference. */
  generatedCues: number;
  /** True when the recall stopped at a work bound, so learned results may be incomplete. */
  capped: boolean;
}

export interface RecallResult {
  hits: RecallHit[];
  /** The episode the hits were added to: the request's, the minted one, else 0n. */
  episodeId: bigint;
  learning: RecallLearning;
}

/** Teaches through an episode opened by a search, recall or upsert that carried it. */
export interface LearnRequest {
  /** The episode to teach on. Must be non-zero. */
  episode: bigint;
  /** The caller engaged with the episode's results: a weaker signal than `reward`. */
  acted?: boolean;
  /** Outcome signal in [-1, 1]. Anything else, including NaN, is refused, never clamped. */
  reward?: number;
  /**
   * 1..16 references the caller actually used, not everything returned. Naming one again is
   * accepted and adds nothing.
   */
  drewOn?: readonly Ref[];
  /** Attributes `reward` to the `drewOn` references. Requires both. */
  scopedReward?: boolean;
  /** Ends the episode now. A byte-identical retry of the closing learn gets its report again. */
  close?: boolean;
}

export interface LearnReport {
  /** `drewOn` references this call named, and how many of them were generated. */
  drewOn: number;
  drewOnGenerated: number;
  /** References in the episode after this call, and how many of them were generated. */
  trace: number;
  traceGenerated: number;
}

export type PredictStatus = "answered" | "ambiguous" | "no-information" | "stale" | "incomplete";

/** Asks which references are likely to come next. A pure read; costs more than recall. */
export interface PredictShareRequest {
  /** 1..8 stored references. One stored nowhere under the key is counted in `unresolved`. */
  cues: readonly Ref[];
  isolationKey?: bigint;
  /** Limits which reference types may answer (at most 8). */
  types?: readonly string[];
  /** When non-zero, answers "stale" instead of reading state older than this generation. */
  minGeneration?: bigint;
  /** Bounds the read's work, at most 16384; 0 or omitted takes the server default. */
  workBudget?: number;
}

export interface PredictShareHit extends ResolvedRef {
  rank: number;
  /**
   * Relative part of this answer; shares of the full answer sum to 1 (returned hits sum to less
   * when truncated). Not calibrated: do not compare across predictions.
   */
  share: number;
}

export interface PredictShareResult {
  /**
   * "answered": one most likely answer, the first hit. "ambiguous": the top answers tie.
   * "no-information": nothing learned applies. "stale": state older than `minGeneration`.
   * "incomplete": the work budget ran out. Stale and incomplete carry no hits.
   */
  status: PredictStatus;
  /** Likely next references, most likely first. */
  hits: PredictShareHit[];
  /** Opaque; increases when learned state for the key changes. Compare only via `minGeneration`. */
  generation: bigint;
  /** Cues that name no stored reference under the key. */
  unresolved: number;
  /** True when the read was cut at a work bound. */
  capped: boolean;
  /** True when there were more answers than `hits` holds. */
  truncated: boolean;
}

export interface KeyStatus {
  /** True when the key has learned state. */
  present: boolean;
  /** Opaque; increases when learned state for the key changes. Compare only via `minGeneration`. */
  generation: bigint;
}

/** The operations of a connected client. Implemented by the real client and by `MockClient`. */
export interface Client {
  ping(opts?: CallOptions): Promise<void>;
  flush(opts?: CallOptions): Promise<void>;
  /** Indexes one reference, adding it to `req.episode` when set. */
  upsertAtom(req: UpsertRequest, opts?: CallOptions): Promise<UpsertResult>;
  /** Removes one reference. Idempotent. */
  delete(req: DeleteRequest, opts?: CallOptions): Promise<void>;
  /** Finds references by keyword, vector, or both combined. */
  search(req: SearchRequest, opts?: CallOptions): Promise<SearchResult>;
  /** Returns references related to all the cues together, in context, based on what was learned from use. */
  recall(req: RecallRequest, opts?: CallOptions): Promise<RecallResult>;
  /** Teaches through an episode: what was used, how it went, and when it is over. */
  learn(req: LearnRequest, opts?: CallOptions): Promise<LearnReport>;
  /** Estimates which references are likely to come next. Rejects with `PredictShareUnsupportedError` on servers without it. */
  predictShare(req: PredictShareRequest, opts?: CallOptions): Promise<PredictShareResult>;
  /** Whether an isolation key has learned state, and its generation. */
  observeStatus(isolationKey: bigint, opts?: CallOptions): Promise<KeyStatus>;
  /** Closes pooled connections. Later calls reject. Idempotent. */
  close(): Promise<void>;
}
