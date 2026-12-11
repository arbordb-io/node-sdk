import assert from "node:assert/strict";
import { test } from "node:test";
import { connect, MockClient, ServerError, PredictShareUnsupportedError, NoEpisodeError, ArborError, queryTerms, type Client } from "../src/index.js";
import { Op } from "../src/frame.js";
import { sanitizeServerMessage } from "../src/client.js";
import { encodeRecall, encodeSearch } from "../src/codec.js";
import { cat, hex, le64, predictEndFrame, predictHitFrame, recallEnd, recallHit, searchEnd, searchHit, TestServer, le16, le32, type ServerOptions } from "./helpers.js";

async function withServer(
  handle: ServerOptions["handle"],
  fn: (srv: TestServer, c: Client) => Promise<void>,
  capab?: Uint8Array,
): Promise<void> {
  const srv = await TestServer.start({ handle, capab });
  const c = await connect({ addr: srv.addr, token: "tok", namespace: "default", plaintext: true });
  try {
    await fn(srv, c);
  } finally {
    await c.close();
    await srv.close();
  }
}

const frame = (op: number, payload: Uint8Array = new Uint8Array(0)) => ({ op, payload });

test("handshake sends Hello, Auth{token, namespace}, Capab", async () => {
  await withServer(() => [frame(Op.Pong)], async (srv, c) => {
    await c.ping();
    const a = srv.auths[0] as Uint8Array;
    assert.equal(hex(a), hex(cat(le16(3), "tok", le16(7), "default")));
  });
});

test("ping, flush and request frames", async () => {
  await withServer((req) => [frame(req.op === Op.Ping ? Op.Pong : Op.Ack)], async (srv, c) => {
    await c.ping();
    await c.flush();
    assert.deepEqual(srv.requests.map((r) => r.op), [Op.Ping, Op.Flush]);
  });
});

test("search round trip", async () => {
  await withServer(
    (req) => [
      frame(Op.Result, searchHit(0x100000002n, 0.75, 0x08, "product", "a")),
      frame(Op.Result, searchHit(3n, 0.5, 0, "uuid", "0123456789abcdef")),
      frame(Op.ResultEnd, searchEnd(req.episodeId ?? 0n, 2, 1)),
    ],
    async (srv, c) => {
      const req = { terms: queryTerms("blue shoes"), limit: 5, episode: 42n };
      const res = await c.search(req);
      const f = srv.requests[0]!;
      assert.equal(f.op, Op.Search);
      assert.equal(f.episodeId, 42n);
      assert.equal(hex(f.payload), hex(encodeSearch(req)));
      assert.equal(res.episodeId, 42n);
      assert.equal(res.generated, 1);
      assert.equal(res.hits.length, 2);
      assert.deepEqual(res.hits[0], { refType: "product", refId: Uint8Array.of(97), score: 0.75, fired: true });
      assert.equal(res.hits[1]!.fired, false);
      assert.equal(Buffer.from(res.hits[1]!.refId).toString(), "0123456789abcdef");
    },
  );
});

test("a server error keeps the connection", async () => {
  await withServer((req) => (req.op === Op.Flush ? [frame(Op.Error, Buffer.from("not now"))] : [frame(Op.Pong)]), async (srv, c) => {
    await assert.rejects(c.flush(), (e: unknown) => e instanceof ServerError && e.op === Op.Flush && e.serverMessage === "not now");
    await c.ping();
    assert.equal(srv.conns, 1);
  });
});

test("recall round trip with a minted episode", async () => {
  await withServer(
    () => [
      frame(Op.Result, recallHit(7n, 0x01, 1, "ticket", "t-1")),
      frame(Op.Result, recallHit(8n, 0x08 | 0x04, 3, "ticket", "t-2")),
      frame(Op.ResultEnd, recallEnd(99n, 1, { carried: 2, generated: 1, generatedCues: 1 })),
    ],
    async (srv, c) => {
      const req = { cues: [{ terms: queryTerms("late delivery") }, { ref: { refType: "customer", refId: "c-9" } }], newEpisode: true, limit: 10 };
      const res = await c.recall(req);
      const f = srv.requests[0]!;
      assert.equal(f.op, Op.Recall);
      assert.equal(f.episodeId, 0n);
      assert.equal(hex(f.payload), hex(encodeRecall(req)));
      assert.equal(res.episodeId, 99n);
      assert.deepEqual(res.learning, { outcome: "applied", carried: 2, generated: 1, generatedCues: 1, capped: false });
      assert.deepEqual(res.hits.map((h) => [h.learned, h.generated, h.fired, h.cues]), [[true, false, false, 1], [false, true, true, 3]]);
    },
  );
});

test("a malformed recall hit fails the call and drops the connection", async () => {
  await withServer(
    (req, ctx) => (ctx.conn === 1 ? [frame(Op.Result, recallHit(0n, 0, 1, "t", "a").subarray(0, 12))] : [frame(Op.Pong)]),
    async (srv, c) => {
      await assert.rejects(c.recall({ cues: [{ terms: [1n] }] }), /truncated recall result/);
      await c.ping();
      assert.equal(srv.conns, 2);
    },
  );
});

test("search then learn on the same episode", async () => {
  await withServer(
    (req) =>
      req.op === Op.Search
        ? [frame(Op.Result, searchHit(1n, 1, 0x08, "event", "e")), frame(Op.ResultEnd, searchEnd(req.episodeId ?? 0n, 1, 0))]
        : [frame(Op.Ack, Uint8Array.of(1, 0, 2, 0))],
    async (srv, c) => {
      await c.search({ terms: [1n], episode: 77n });
      const rep = await c.learn({ episode: 77n, reward: 1, drewOn: [{ refType: "event", refId: "e" }], close: true });
      assert.deepEqual(rep, { drewOn: 1, drewOnGenerated: 0, trace: 2, traceGenerated: 0 });
      assert.equal(srv.requests[1]!.op, Op.Learn);
      assert.equal(srv.requests[1]!.episodeId, 77n);
      await assert.rejects(c.learn({ episode: 0n, acted: true }), NoEpisodeError);
      assert.equal(srv.requests.length, 2, "an invalid learn never reaches the wire");
    },
  );
});

test("learn on an unknown episode is a server error", async () => {
  await withServer(() => [frame(Op.Error, Buffer.from("unknown episode"))], async (_s, c) => {
    await assert.rejects(c.learn({ episode: 5n, acted: true }), /unknown episode/);
  });
});

test("upsertAtom ack and episode header", async () => {
  await withServer(() => [frame(Op.Ack, cat(le64(77n), [0x08]))], async (srv, c) => {
    const r = await c.upsertAtom({ refType: "order", refId: "o-1", sparse: [{ id: 1n, weight: 2 }], episode: 9n });
    assert.deepEqual(r, { fired: true });
    assert.equal(srv.requests[0]!.op, Op.Upsert);
    assert.equal(srv.requests[0]!.episodeId, 9n);
  });
  await withServer(() => [frame(Op.Ack, cat(le64(77n), [0x08, 0]))], async (_s, c) => {
    await assert.rejects(c.upsertAtom({ refId: "x" }), /want 9/);
  });
});

test("delete sends the reference and optional isolation key", async () => {
  await withServer(() => [frame(Op.Ack)], async (srv, c) => {
    await c.delete({ refType: "ticket", refId: "t-1" });
    await c.delete({ refType: "ticket", refId: "t-1", isolationKey: 5n });
    assert.equal(srv.requests[0]!.op, Op.Delete);
    assert.equal(srv.requests[0]!.payload.length, 2 + 6 + 2 + 3);
    assert.equal(srv.requests[1]!.payload.length, 2 + 6 + 2 + 3 + 9);
  });
});

test("predictShare round trip", async () => {
  await withServer(
    () => [
      frame(Op.Result, predictHitFrame(1, 4, 0.75, "product", "p-42")),
      frame(Op.Result, predictHitFrame(2, 4, 0.25, "product", "p-7")),
      frame(Op.ResultEnd, predictEndFrame(2, 0x04, 9n, 1, 2)),
    ],
    async (srv, c) => {
      const res = await c.predictShare({ cues: [{ refType: "product", refId: "p-1" }], isolationKey: 7n, types: ["product"] });
      assert.equal(srv.requests[0]!.op, Op.Predict);
      assert.equal(srv.requests[0]!.episodeId, 0n);
      assert.equal(res.status, "answered");
      assert.equal(res.generation, 9n);
      assert.equal(res.unresolved, 1);
      assert.equal(res.truncated, true);
      assert.equal(res.capped, false);
      assert.deepEqual(res.hits.map((h) => [h.rank, h.share, Buffer.from(h.refId).toString()]), [[1, 0.75, "p-42"], [2, 0.25, "p-7"]]);
    },
  );
});

test("predictShare on an older server is unsupported", async () => {
  for (const msg of ["unknown op", "predict version unsupported"]) {
    await withServer(() => [frame(Op.Error, Buffer.from(msg))], async (_s, c) => {
      await assert.rejects(c.predictShare({ cues: [{ refType: "s", refId: "x" }] }), PredictShareUnsupportedError);
    });
  }
});

test("observeStatus", async () => {
  const payload = cat([0, 0x16], le64(5n), le64(12n), [1], new Uint8Array(56), le32(7), le32(9));
  let reply = payload;
  await withServer(
    (req) => {
      assert.equal(hex(req.payload), hex(cat([0x16], le64(5n))));
      return [frame(Op.Result, reply)];
    },
    async (_s, c) => {
      assert.deepEqual(await c.observeStatus(5n), { present: true, generation: 12n });
      reply = payload.subarray(0, payload.length - 1);
      await assert.rejects(c.observeStatus(5n), /want 83/);
    },
  );
});

test("the server CAPAB frame is ignored whatever it says", async () => {
  for (const capab of [new Uint8Array(0), Uint8Array.of(1, 0, 1), Uint8Array.of(9, 9, 9, 9)]) {
    await withServer(() => [frame(Op.ResultEnd, recallEnd(0n, 3))], async (_s, c) => {
      const r = await c.recall({ cues: [{ terms: [1n] }] });
      assert.equal(r.learning.outcome, "absent");
    }, capab);
  }
});

test("a recall is refused when the server answers with an unexpected op", async () => {
  await withServer(() => [frame(Op.Ack)], async (_s, c) => {
    await assert.rejects(c.recall({ cues: [{ terms: [1n] }] }), /unexpected response op 0x30/);
  });
});

test("requests carry no namespace", async () => {
  await withServer(() => [frame(Op.ResultEnd, searchEnd(0n, 0, 0))], async (srv, c) => {
    await c.search({ terms: [1n] });
    assert.equal(hex(srv.requests[0]!.payload), hex(encodeSearch({ terms: [1n] })));
    assert.ok(!Buffer.from(srv.requests[0]!.payload).includes("default"));
  });
});

test("the pool reuses one connection and respects maxConns", async () => {
  const srv = await TestServer.start({ handle: () => [frame(Op.Pong)] });
  const c = await connect({ addr: srv.addr, namespace: "n", plaintext: true, maxConns: 2 });
  try {
    await c.ping();
    await c.ping();
    assert.equal(srv.conns, 1);
    await Promise.all([c.ping(), c.ping(), c.ping(), c.ping()]);
    assert.equal(srv.conns, 4);
    await Promise.all([c.ping(), c.ping(), c.ping(), c.ping()]);
    assert.equal(srv.conns, 6, "only maxConns idle connections are kept, so two more are dialed");
  } finally {
    await c.close();
    await srv.close();
  }
});

test("a closed client rejects, and close is idempotent", async () => {
  await withServer(() => [frame(Op.Pong)], async (_s, c) => {
    await c.close();
    await c.close();
    await assert.rejects(c.ping(), /client is closed/);
  });
});

test("server messages are truncated and stripped of control characters", () => {
  assert.equal(sanitizeServerMessage(Buffer.from("bad\x1b[31m\r\nfake log line\x00\x7f")), "bad?[31m??fake log line??");
  assert.equal(sanitizeServerMessage(Buffer.from("x".repeat(2000))).length, 512);
  assert.equal(sanitizeServerMessage(Buffer.from([0x61, 0xff, 0x62, 0xe2, 0x82, 0x63])), "a?b??c");
  assert.equal(sanitizeServerMessage(Buffer.from("café ok")), "café ok");
  assert.equal(sanitizeServerMessage(Buffer.from([0xc2, 0x85])), "?");
});

test("MockClient defaults and handlers", async () => {
  const m: Client = new MockClient();
  await m.ping();
  await m.flush();
  assert.deepEqual(await m.upsertAtom({ refId: "a" }), { fired: false });
  assert.deepEqual(await m.upsertAtom({ refId: "a", episode: 3n }), { fired: true });
  await m.delete({ refId: "a" });
  assert.deepEqual(await m.search({ terms: [1n] }), { hits: [], episodeId: 0n, generated: 0 });
  const r = await m.recall({ cues: [{ terms: [1n] }], newEpisode: true });
  assert.ok(r.episodeId !== 0n);
  assert.equal(r.learning.outcome, "absent");
  await assert.rejects(m.recall({ cues: [] }), ArborError);
  assert.deepEqual(await m.learn({ episode: 1n, acted: true }), { drewOn: 0, drewOnGenerated: 0, trace: 0, traceGenerated: 0 });
  await assert.rejects(m.learn({ episode: 0n, acted: true }), NoEpisodeError);
  await assert.rejects(m.learn({ episode: 1n, reward: 2 }), /\[-1, 1\]/);
  assert.equal((await m.predictShare({ cues: [{ refId: "a" }] })).status, "no-information");
  await assert.rejects(m.predictShare({ cues: [] }), ArborError);
  assert.deepEqual(await m.observeStatus(1n), { present: false, generation: 0n });
  await m.close();

  let closed = false;
  const m2 = new MockClient({
    search: async (req) => ({ hits: [{ refType: "ticket", refId: new TextEncoder().encode("t"), score: 1, fired: false }], episodeId: req.episode ?? 0n, generated: 0 }),
    close: () => void (closed = true),
  });
  assert.equal((await m2.search({ terms: [1n], episode: 4n })).hits.length, 1);
  await m2.close();
  assert.ok(closed);
});
