import assert from "node:assert/strict";
import { test } from "node:test";
import {
  KEY_STATUS_LEN,
  PREDICT_END_LEN,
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
  MAX_CARRIED,
  MAX_CUES,
  MAX_DREW_ON,
  MAX_PREDICT_CUES,
  MAX_PREDICT_SHARE_WORK,
} from "../src/codec.js";
import { FrameTooLargeError, NoEpisodeError, PredictShareUnsupportedError } from "../src/errors.js";
import { decodeFrame, encodeFrame, Op } from "../src/frame.js";
import { MAX_QUERY_TERMS } from "../src/terms.js";
import type { Cue, Ref } from "../src/types.js";
import { cat, hex, le16, le32, le64, lef32, predictEndFrame, predictHitFrame, recallEnd, recallHit, refBytes, searchEnd, searchHit } from "./helpers.js";

const eq = (got: Uint8Array, want: Uint8Array, msg?: string): void => assert.equal(hex(got), hex(want), msg);
const throwsMsg = (fn: () => unknown, re: RegExp): void => assert.throws(fn, re);

test("frame header layout", () => {
  const b = encodeFrame({ op: Op.Search, flags: 2, streamId: 0x0102030405060708n, episodeId: 0x1112131415161718n, payload: Uint8Array.of(0xaa) });
  eq(b, cat("RBRA", le16(1), [0x20, 0x02], le64(0x0102030405060708n), le64(0x1112131415161718n), le32(1), [0xaa]));
  const back = decodeFrame(b);
  assert.equal(back.episodeId, 0x1112131415161718n);
  assert.equal(back.streamId, 0x0102030405060708n);
  assert.equal(back.op, Op.Search);
});

test("frame decode refuses an oversized payload before reading it", () => {
  const hdr = encodeFrame({ op: Op.Result, payload: new Uint8Array(0) });
  hdr.set([0xff, 0xff, 0xff, 0xff], 24);
  assert.throws(() => decodeFrame(hdr), FrameTooLargeError);
  const bad = encodeFrame({ op: Op.Result, payload: new Uint8Array(0) });
  bad[0] = 0;
  assert.throws(() => decodeFrame(bad), /bad magic/);
  const ver = encodeFrame({ op: Op.Result, payload: new Uint8Array(0) });
  ver[4] = 2;
  assert.throws(() => decodeFrame(ver), /protocol version/);
});

test("search encode: hybrid with every option", () => {
  const b = encodeSearch({ terms: [9n, 3n, 9n], limit: 7, embedding: [0.5, -1], isolationKey: 0xabcdn, types: ["ticket"] });
  const flags = 0x01 | (2 << 1) | 0x10 | 0x20;
  eq(b, cat(le16(2), le64(3n), le64(9n), le32(7), [flags], le64(0xabcdn), le32(2), lef32(0.5), lef32(-1), [1], le16(6), "ticket"));
});

test("search encode: sparse-only and dense-only auto resolve", () => {
  eq(encodeSearch({ terms: [1n] }), cat(le16(1), le64(1n), le32(0), [0x00]));
  eq(encodeSearch({ embedding: new Float32Array([1]) }), cat(le16(0), le32(0), [(1 << 1) | 0x10], le32(1), lef32(1)));
  for (const [match, wire] of [["sparse", 0], ["dense", 1], ["hybrid", 2]] as const) {
    const b = encodeSearch({ match, terms: [1n], embedding: [1] });
    const flags = b[2 + 8 + 4] as number;
    assert.equal((flags >> 1) & 7, wire, match);
    assert.equal(flags & 0xc0, 0);
  }
});

test("search encode: validation", () => {
  throwsMsg(() => encodeSearch({}), /terms or a dense embedding/);
  throwsMsg(() => encodeSearch({ terms: Array.from({ length: MAX_QUERY_TERMS + 1 }, (_, i) => BigInt(i)) }), /at most 256/);
  throwsMsg(() => encodeSearch({ terms: [1n], match: "learned" as never }), /recall/);
  throwsMsg(() => encodeSearch({ terms: [1n], types: "abcdefghi".split("") }), /at most 8 types/);
  throwsMsg(() => encodeSearch({ embedding: new Float32Array(65536) }), /exceeds 65535/);
  throwsMsg(() => encodeSearch({ terms: [1n], isolationKey: 1n << 64n }), /isolationKey/);
  throwsMsg(() => encodeSearch({ terms: [1n], limit: -1 }), /limit/);
  throwsMsg(() => encodeSearch({ terms: [1] as never }), /bigint/);
});

const featureCue = (terms: bigint[], emb: number[] = []): Uint8Array =>
  cat([1], le16(terms.length), ...terms.map(le64), le32(emb.length), ...emb.map(lef32));
const refCue = (t: string, id: string): Uint8Array => cat([2], refBytes(t, id));

test("recall encode: full request", () => {
  const b = encodeRecall({
    cues: [{ terms: [9n, 3n, 9n], embedding: [0.5] }, { ref: { refType: "ticket", refId: "a" } }],
    limit: 7,
    isolationKey: 0xabcdn,
    types: ["ticket"],
  });
  eq(b, cat([2], featureCue([3n, 9n], [0.5]), refCue("ticket", "a"), le32(7), [0x01 | 0x02], le64(0xabcdn), [1], le16(6), "ticket"));
});

test("recall encode: each cue layout, carried, new episode", () => {
  const cases: Array<[string, Cue, Uint8Array]> = [
    ["terms", { terms: [1n] }, featureCue([1n])],
    ["embedding", { embedding: [1] }, featureCue([], [1])],
    ["reference default type", { ref: { refId: "0123456789abcdef" } }, refCue("uuid", "0123456789abcdef")],
    ["carried", { ref: { refType: "event", refId: "a" }, carried: true }, cat([3], refBytes("event", "a"))],
  ];
  for (const [name, cue, want] of cases) eq(encodeRecall({ cues: [cue] }), cat([1], want, le32(0), [0]), name);
  eq(encodeRecall({ cues: [{ terms: [1n] }], newEpisode: true }), cat([1], featureCue([1n]), le32(0), [0x04]));
  const eight = Array.from({ length: MAX_CUES }, (_, i) => ({ terms: [BigInt(i + 1)] }));
  assert.equal(encodeRecall({ cues: eight })[0], MAX_CUES);
});

test("recall encode: validation", () => {
  const carry = (n: number): Cue[] => [
    { terms: [1n] },
    ...Array.from({ length: n }, (_, i) => ({ ref: { refType: "event", refId: String.fromCharCode(97 + i) }, carried: true })),
  ];
  const eight: Cue[] = Array.from({ length: MAX_CUES }, (_, i) => ({ terms: [BigInt(i + 1)] }));
  const many = Array.from({ length: MAX_QUERY_TERMS + 1 }, (_, i) => BigInt(i));
  const cases: Array<[string, Parameters<typeof encodeRecall>[0], RegExp]> = [
    ["no cues", { cues: [] }, /1\.\.8 cues/],
    ["nine cues", { cues: [...eight, { terms: [1n] }] }, /1\.\.8 cues/],
    ["empty cue", { cues: [{ terms: [1n] }, {}] }, /cue 1/],
    ["ref and features", { cues: [{ terms: [1n], ref: { refType: "t", refId: "a" } }] }, /one or the other/],
    ["ref without id", { cues: [{ ref: { refType: "t", refId: "" } }] }, /non-empty type and id/],
    ["ref without type", { cues: [{ ref: { refType: "", refId: "a" } }] }, /non-empty type and id/],
    ["too many terms", { cues: [{ terms: many }] }, /at most 256/],
    ["too many types", { cues: [{ terms: [1n] }], types: "abcdefghi".split("") }, /at most 8 types/],
    ["new episode with episode", { cues: [{ terms: [1n] }], episode: 3n, newEpisode: true }, /newEpisode/],
    ["four carried", { cues: carry(MAX_CARRIED + 1) }, /at most 3 carried cues/],
    ["carried features", { cues: [{ terms: [1n], carried: true }] }, /only a reference is carried/],
  ];
  for (const [name, req, re] of cases) assert.throws(() => encodeRecall(req), re, name);
  const b = encodeRecall({ cues: carry(MAX_CARRIED) });
  eq(b, cat([4], featureCue([1n]), [3], refBytes("event", "a"), [3], refBytes("event", "b"), [3], refBytes("event", "c"), le32(0), [0]));
});

const drew: Ref[] = [{ refType: "product", refId: "a" }, { refType: "uuid", refId: "0123456789abcdef" }];

test("learn encode", () => {
  eq(
    encodeLearn({ episode: 9n, acted: true, reward: 1, drewOn: drew, close: true }),
    cat([0x01 | 0x02 | 0x04 | 0x08], lef32(1), [2], refBytes("product", "a"), refBytes("uuid", "0123456789abcdef")),
  );
  const cases: Array<[string, Parameters<typeof encodeLearn>[0], Uint8Array]> = [
    ["reward -1", { episode: 9n, reward: -1 }, cat([0x02], lef32(-1))],
    ["zero reward is a reward", { episode: 9n, reward: 0 }, cat([0x02], lef32(0))],
    ["acted", { episode: 9n, acted: true }, Uint8Array.of(0x01)],
    ["close", { episode: 9n, close: true }, Uint8Array.of(0x04)],
    ["acted and close", { episode: 9n, acted: true, close: true }, Uint8Array.of(0x05)],
    ["drewOn only", { episode: 9n, drewOn: drew.slice(0, 1) }, cat([0x08, 1], refBytes("product", "a"))],
  ];
  for (const [name, req, want] of cases) eq(encodeLearn(req), want, name);
});

test("learn encode: scoped reward", () => {
  const one = drew.slice(0, 1);
  eq(encodeLearn({ episode: 9n, reward: -1, drewOn: one, scopedReward: true }), cat([0x02 | 0x08 | 0x20], lef32(-1), [1], refBytes("product", "a")));
  assert.equal(encodeLearn({ episode: 9n, acted: true, close: true, reward: 0.5, drewOn: one, scopedReward: true })[0], 0x2f);
  assert.equal(encodeLearn({ episode: 9n, reward: -1, drewOn: one })[0], 0x0a);
  throwsMsg(() => encodeLearn({ episode: 9n, drewOn: one, scopedReward: true }), /requires reward/);
  throwsMsg(() => encodeLearn({ episode: 9n, reward: 1, scopedReward: true }), /non-empty drewOn/);
  throwsMsg(() => encodeLearn({ episode: 9n, reward: 1, drewOn: [], scopedReward: true }), /non-empty drewOn/);
  throwsMsg(() => encodeLearn({ episode: 9n, acted: true, scopedReward: true }), /requires reward/);
});

test("learn encode: validation", () => {
  assert.throws(() => encodeLearn({ episode: 0n, acted: true }), NoEpisodeError);
  throwsMsg(() => encodeLearn({ episode: 9n }), /sets acted, reward, drewOn or close/);
  const sixteen: Ref[] = Array.from({ length: MAX_DREW_ON }, (_, i) => ({ refType: "product", refId: String.fromCharCode(97 + i) }));
  assert.equal(encodeLearn({ episode: 9n, drewOn: sixteen })[1], MAX_DREW_ON);
  const cases: Array<[string, Parameters<typeof encodeLearn>[0], RegExp]> = [
    ["NaN reward", { episode: 9n, reward: NaN }, /\[-1, 1\]/],
    ["reward above 1", { episode: 9n, reward: 1.5 }, /\[-1, 1\]/],
    ["reward below -1", { episode: 9n, reward: -3 }, /\[-1, 1\]/],
    ["empty drewOn", { episode: 9n, drewOn: [] }, /1\.\.16 references/],
    ["seventeen drewOn", { episode: 9n, drewOn: [...sixteen, ...drew.slice(0, 1)] }, /1\.\.16 references/],
    ["drewOn without type", { episode: 9n, drewOn: [{ refType: "", refId: "a" }] }, /non-empty type and id/],
    ["drewOn without id", { episode: 9n, drewOn: [{ refType: "product", refId: "" }] }, /non-empty type and id/],
    ["drewOn long id", { episode: 9n, drewOn: [{ refType: "product", refId: new Uint8Array(65536) }] }, /u16 length/],
  ];
  for (const [name, req, re] of cases) assert.throws(() => encodeLearn(req), re, name);
});

test("upsert encode: dense, sparse, isolation key, generated", () => {
  const b = encodeUpsert({
    refType: "event",
    refId: "e-1",
    dense: [1],
    sparse: [{ id: 5n, weight: 1 }, { id: 2n, weight: 2 }, { id: 5n, weight: 1 }],
    isolationKey: 77n,
    generated: true,
  });
  eq(
    b,
    cat(le16(5), "event", le16(3), "e-1", [0x01 | 0x02 | 0x04 | 0x20], le32(0), le32(1), lef32(1), le16(2), le64(2n), le64(5n), lef32(2), lef32(2), le64(77n), [0x20]),
  );
});

test("upsert encode: default type, no text, no metadata, no provenance unless generated", () => {
  const id = new Uint8Array(16);
  id[0] = 0xee;
  eq(encodeUpsert({ refId: id }), cat(le16(4), "uuid", le16(16), id, [0], le32(0)));
  eq(encodeUpsert({ refType: "customer", refId: "c1", generated: false }), cat(le16(8), "customer", le16(2), "c1", [0], le32(0)));
  // The two shapes share an episode-free body: the episode travels in the frame header.
  eq(encodeUpsert({ refType: "customer", refId: "c1", episode: 5n }), cat(le16(8), "customer", le16(2), "c1", [0], le32(0)));
});

test("upsert encode: validation", () => {
  throwsMsg(() => encodeUpsert({ refId: "" }), /non-empty type and id/);
  throwsMsg(() => encodeUpsert({ refType: "", refId: "a" }), /non-empty type and id/);
  throwsMsg(() => encodeUpsert({ refId: "a", dense: new Float32Array(65536) }), /exceeds 65535/);
  throwsMsg(() => encodeUpsert({ refId: new Uint8Array(65536) }), /u16 length/);
  throwsMsg(() => encodeUpsert({ refId: "a", isolationKey: -1n }), /isolationKey/);
});

test("delete encode", () => {
  eq(encodeDelete({ refType: "ticket", refId: "t-9" }), cat(refBytes("ticket", "t-9")));
  eq(encodeDelete({ refType: "ticket", refId: "t-9", isolationKey: 0n }), cat(refBytes("ticket", "t-9")));
  eq(encodeDelete({ refType: "ticket", refId: "t-9", isolationKey: 0xabn }), cat(refBytes("ticket", "t-9"), [0x01], le64(0xabn)));
  eq(encodeDelete({ refId: "x" }), cat(refBytes("uuid", "x")));
  throwsMsg(() => encodeDelete({ refType: "ticket", refId: "" }), /non-empty type and id/);
});

test("predict encode", () => {
  const b = encodePredictShare({
    cues: [{ refType: "state", refId: "a" }, { refType: "state", refId: "bc" }],
    isolationKey: 0x61n,
    types: ["next"],
    minGeneration: 5n,
    workBudget: 64,
  });
  eq(b, cat([3, 2], refBytes("state", "a"), refBytes("state", "bc"), [0x07], le64(0x61n), [1], le16(4), "next", le64(5n), le32(64)));
  eq(encodePredictShare({ cues: [{ refType: "s", refId: "x" }] }), cat([3, 1], refBytes("s", "x"), [0], le32(0)));
  throwsMsg(() => encodePredictShare({ cues: [] }), /1\.\.8 cues/);
  throwsMsg(() => encodePredictShare({ cues: Array.from({ length: MAX_PREDICT_CUES + 1 }, () => ({ refType: "s", refId: "x" })) }), /1\.\.8 cues/);
  throwsMsg(() => encodePredictShare({ cues: [{ refId: "x" }], workBudget: MAX_PREDICT_SHARE_WORK + 1 }), /work budget/);
  throwsMsg(() => encodePredictShare({ cues: [{ refId: "x" }], types: "abcdefghi".split("") }), /at most 8 types/);
});

test("decode search hit and end", () => {
  const h = decodeSearchHit(searchHit(0x100000002n, 0.75, 0x08, "product", "a"));
  assert.deepEqual(h, { refType: "product", refId: Uint8Array.of(97), score: 0.75, fired: true });
  assert.ok(!("atomId" in h) && !("nodeId" in h));
  assert.equal(decodeSearchHit(searchHit(3n, 0.5, 0, "uuid", "0123456789abcdef")).fired, false);
  const good = searchHit(1n, 1, 0, "t", "i");
  assert.throws(() => decodeSearchHit(good.subarray(0, good.length - 1)), /truncated search result/);
  assert.deepEqual(decodeSearchEnd(searchEnd(9n, 1, 1)), { episodeId: 9n, generated: 1 });
  for (const e of [new Uint8Array(0), le64(9n), recallEnd(9n, 1)]) assert.throws(() => decodeSearchEnd(e), /want 10/);
});

test("decode upsert ack and learn ack lengths", () => {
  assert.deepEqual(decodeUpsertAck(cat(le64(77n), [0x08])), { fired: true });
  assert.deepEqual(decodeUpsertAck(cat(le64(77n), [0x00])), { fired: false });
  assert.throws(() => decodeUpsertAck(le64(1n)), /want 9/);
  assert.throws(() => decodeUpsertAck(new Uint8Array(10)), /want 9/);
  assert.deepEqual(decodeLearnAck(Uint8Array.of(1, 2, 3, 4)), { drewOn: 1, drewOnGenerated: 2, trace: 3, traceGenerated: 4 });
  assert.throws(() => decodeLearnAck(Uint8Array.of(1, 2, 3)), /want 4/);
  assert.throws(() => decodeLearnAck(Uint8Array.of(1, 2, 3, 4, 5)), /want 4/);
});

test("decode recall hit skips reserved bytes and needs an exact length", () => {
  const raw = Uint8Array.from([
    0x11, 0x22, 0x33, 0x44, 0x01, 0x00, 0x00, 0x00, 0x0b, 0x03, 0x06, 0x00, ...Buffer.from("ticket"), 0x02, 0x00, 0x70, 0x6b, 0x02, 0x00, 0, 0, 0, 0, 0, 0, 0xf8, 0x3f,
  ]);
  const h = decodeRecallHit(raw);
  assert.deepEqual(h, { refType: "ticket", refId: Uint8Array.of(0x70, 0x6b), learned: true, generated: false, fired: true, cues: 3 });
  const cases: Record<string, Uint8Array> = {
    "no tail": raw.subarray(0, raw.length - 10),
    "short tail": raw.subarray(0, raw.length - 1),
    "no head": raw.subarray(8),
    "trailing byte": cat(raw, [0]),
  };
  for (const [name, p] of Object.entries(cases)) assert.throws(() => decodeRecallHit(p), /recall result frame/, name);
});

test("recall hit learned flag covers bits 0, 1 and 4", () => {
  const cases: Array<[number, boolean]> = [[0, false], [1, true], [2, true], [3, true], [0x10, true], [4, false], [8, false], [0x0c, false], [0x18, true]];
  for (const [flags, learned] of cases) assert.equal(decodeRecallHit(recallHit(0n, flags, 0, "t", "a")).learned, learned, `0x${flags.toString(16)}`);
  const g = decodeRecallHit(recallHit(0n, 0x04, 0, "t", "a"));
  assert.equal(g.generated, true);
  assert.equal(g.fired, false);
});

test("decode recall end", () => {
  const raw = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 4, 9, 10, 11, 0x0c, 0x01, 0x0d, 0x02, 0xfd, 0xff, 0xff, 0xff, 1, 14, 15, 16, 17, 18]);
  assert.deepEqual(decodeRecallEnd(raw), {
    episodeId: 0x0807060504030201n,
    learning: { outcome: "failed", capped: true, carried: 14, generated: 15, generatedCues: 16 },
  });
  for (const [n, name] of [[1, "applied"], [2, "nothing-yet"], [3, "absent"], [4, "failed"]] as const) {
    assert.equal(decodeRecallEnd(recallEnd(9n, n)).learning.outcome, name);
  }
  assert.throws(() => decodeRecallEnd(le64(9n)), /8 bytes/);
  assert.throws(() => decodeRecallEnd(new Uint8Array(0)), /0 bytes/);
  assert.throws(() => decodeRecallEnd(recallEnd(9n, 1).subarray(0, 24)), /24 bytes/);
  assert.throws(() => decodeRecallEnd(cat(recallEnd(9n, 1), [0])), /27 bytes/);
  assert.throws(() => decodeRecallEnd(recallEnd(9n, 0)), /unknown learning outcome 0/);
  assert.throws(() => decodeRecallEnd(recallEnd(9n, 5)), /unknown learning outcome 5/);
});

test("decode key status skips reserved bytes", () => {
  const p = cat([0, 0x16], le64(5n), le64(12n), [1], new Uint8Array(64).fill(0xaa));
  assert.equal(p.length, KEY_STATUS_LEN);
  assert.deepEqual(decodeKeyStatus(p), { present: true, generation: 12n });
  assert.throws(() => decodeKeyStatus(p.subarray(0, p.length - 1)), /want 83/);
  eq(encodeObserveStatus(5n), cat([0x16], le64(5n)));
});

test("decode predict hit", () => {
  const h = decodePredictShareHit(predictHitFrame(1, 4, 0.75, "event", "e-1"));
  assert.deepEqual(h, { rank: 1, refType: "event", refId: new TextEncoder().encode("e-1"), share: 0.75 });
  const good = predictHitFrame(1, 4, 0.5, "next", "x");
  assert.throws(() => decodePredictShareHit(good.subarray(0, good.length - 1)), /truncated/);
  assert.throws(() => decodePredictShareHit(cat(good, [0])), /trailing/);
  assert.throws(() => decodePredictShareHit(predictHitFrame(1, 1, 0.5, "next", "x")), /unknown kind/);
});

test("decode predict end", () => {
  const end = (status: number, returned: number, flags = 0x01): Uint8Array => predictEndFrame(status, flags, 2n, 0, returned);
  assert.equal(end(2, 0).length, PREDICT_END_LEN);
  const full = decodePredictShareEnd(predictEndFrame(2, 0x04, 9n, 1, 2), [
    { rank: 1, refType: "t", refId: Uint8Array.of(1), share: 0.75 },
    { rank: 2, refType: "t", refId: Uint8Array.of(2), share: 0.25 },
  ]);
  assert.equal(full.status, "answered");
  assert.equal(full.generation, 9n);
  assert.equal(full.unresolved, 1);
  assert.equal(full.capped, false);
  assert.equal(full.truncated, true);
  assert.ok(!("charged" in full) && !("workBudget" in full));
  const incomplete = decodePredictShareEnd(end(6, 0), []);
  assert.equal(incomplete.status, "incomplete");
  assert.equal(incomplete.capped, true);
  assert.throws(() => decodePredictShareEnd(end(6, 1), [{ rank: 1, refType: "t", refId: Uint8Array.of(1), share: 1 }]), /refusing/);
  assert.throws(() => decodePredictShareEnd(end(5, 1), [{ rank: 1, refType: "t", refId: Uint8Array.of(1), share: 1 }]), /refusing/);
  assert.throws(() => decodePredictShareEnd(end(1, 0), []), /unknown status 1/);
  assert.throws(() => decodePredictShareEnd(end(7, 0), []), /unknown status 7/);
  assert.throws(() => decodePredictShareEnd(end(2, 0).subarray(0, 46), []), /want 78/);
  const v2 = end(2, 0).slice();
  v2[0] = 2;
  assert.throws(() => decodePredictShareEnd(v2, []), PredictShareUnsupportedError);
  const wrongKind = end(2, 0).slice();
  wrongKind[1] = 4;
  assert.throws(() => decodePredictShareEnd(wrongKind, []), /unknown read kind/);
  assert.throws(() => decodePredictShareEnd(end(2, 0, 0x08), []), /unknown flags/);
  assert.throws(() => decodePredictShareEnd(end(2, 3), []), /counts 3 hits, 0 arrived/);
  for (const [n, name] of [[2, "answered"], [3, "ambiguous"], [4, "no-information"]] as const) {
    assert.equal(decodePredictShareEnd(end(n, 0), []).status, name);
  }
});
