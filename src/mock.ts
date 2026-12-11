import { encodeLearn, encodePredictShare, validateRecall } from "./codec.js";
import { newEpisodeId } from "./terms.js";
import type {
  CallOptions,
  Client,
  DeleteRequest,
  KeyStatus,
  LearnReport,
  LearnRequest,
  PredictShareRequest,
  PredictShareResult,
  RecallRequest,
  RecallResult,
  SearchRequest,
  SearchResult,
  UpsertRequest,
  UpsertResult,
} from "./types.js";

/** Handlers for {@link MockClient}. An omitted handler returns a zero value and no error. */
export interface MockHandlers {
  ping?: (opts?: CallOptions) => Promise<void> | void;
  flush?: (opts?: CallOptions) => Promise<void> | void;
  upsertAtom?: (req: UpsertRequest, opts?: CallOptions) => Promise<UpsertResult> | UpsertResult;
  delete?: (req: DeleteRequest, opts?: CallOptions) => Promise<void> | void;
  search?: (req: SearchRequest, opts?: CallOptions) => Promise<SearchResult> | SearchResult;
  recall?: (req: RecallRequest, opts?: CallOptions) => Promise<RecallResult> | RecallResult;
  learn?: (req: LearnRequest, opts?: CallOptions) => Promise<LearnReport> | LearnReport;
  predictShare?: (req: PredictShareRequest, opts?: CallOptions) => Promise<PredictShareResult> | PredictShareResult;
  observeStatus?: (isolationKey: bigint, opts?: CallOptions) => Promise<KeyStatus> | KeyStatus;
  close?: () => Promise<void> | void;
}

/** A {@link Client} for unit tests. */
export class MockClient implements Client {
  readonly #h: MockHandlers;

  constructor(handlers: MockHandlers = {}) {
    this.#h = handlers;
  }

  async ping(opts?: CallOptions): Promise<void> {
    await this.#h.ping?.(opts);
  }

  async flush(opts?: CallOptions): Promise<void> {
    await this.#h.flush?.(opts);
  }

  /** Without a handler it reports `fired` when `req.episode` is set: a mock has no episode limit. */
  async upsertAtom(req: UpsertRequest, opts?: CallOptions): Promise<UpsertResult> {
    if (this.#h.upsertAtom) return this.#h.upsertAtom(req, opts);
    return { fired: req.episode !== undefined && req.episode !== 0n };
  }

  async delete(req: DeleteRequest, opts?: CallOptions): Promise<void> {
    await this.#h.delete?.(req, opts);
  }

  async search(req: SearchRequest, opts?: CallOptions): Promise<SearchResult> {
    if (this.#h.search) return this.#h.search(req, opts);
    return { hits: [], episodeId: 0n, generated: 0 };
  }

  /**
   * Without a handler it validates the request as the client does, mints an episode for
   * `newEpisode`, and reports "absent": a mock has nothing learned.
   */
  async recall(req: RecallRequest, opts?: CallOptions): Promise<RecallResult> {
    if (this.#h.recall) return this.#h.recall(req, opts);
    validateRecall(req);
    const episodeId = req.newEpisode ? newEpisodeId() : (req.episode ?? 0n);
    return {
      hits: [],
      episodeId,
      learning: { outcome: "absent", carried: 0, generated: 0, generatedCues: 0, capped: false },
    };
  }

  /**
   * Without a handler it validates the request as the client does (no episode, an empty
   * request, a reward outside [-1, 1], a malformed drewOn); it cannot know what an episode holds.
   */
  async learn(req: LearnRequest, opts?: CallOptions): Promise<LearnReport> {
    if (this.#h.learn) return this.#h.learn(req, opts);
    encodeLearn(req);
    return { drewOn: 0, drewOnGenerated: 0, trace: 0, traceGenerated: 0 };
  }

  /** Without a handler it validates the request and answers "no-information". */
  async predictShare(req: PredictShareRequest, opts?: CallOptions): Promise<PredictShareResult> {
    if (this.#h.predictShare) return this.#h.predictShare(req, opts);
    encodePredictShare(req);
    return { status: "no-information", hits: [], generation: 0n, unresolved: 0, capped: false, truncated: false };
  }

  async observeStatus(isolationKey: bigint, opts?: CallOptions): Promise<KeyStatus> {
    if (this.#h.observeStatus) return this.#h.observeStatus(isolationKey, opts);
    return { present: false, generation: 0n };
  }

  async close(): Promise<void> {
    await this.#h.close?.();
  }
}
