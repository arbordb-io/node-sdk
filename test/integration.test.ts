import assert from "node:assert/strict";
import { test } from "node:test";
import { connect, hashIsolationKey, queryTerms, tokenize, type Client } from "../src/index.js";

// Live-engine round trip. Skipped unless ARBOR_IT_ADDR is set:
//
//   ARBOR_IT_ADDR=127.0.0.1:17481 ARBOR_IT_TOKEN=arb_... [ARBOR_IT_NAMESPACE=default] [ARBOR_IT_TLS=1] npm test
//
// The connection is plaintext unless ARBOR_IT_TLS is set. ARBOR_IT_DENSE_DIM is the namespace's
// embedding size (default 1536).
const addr = process.env["ARBOR_IT_ADDR"];

test("live round trip", { skip: addr ? false : "ARBOR_IT_ADDR not set" }, async () => {
  const c: Client = await connect({
    addr: addr as string,
    token: process.env["ARBOR_IT_TOKEN"] ?? "",
    namespace: process.env["ARBOR_IT_NAMESPACE"] ?? "default",
    plaintext: !process.env["ARBOR_IT_TLS"],
    maxConns: 2,
  });
  const signal = AbortSignal.timeout(30_000);
  try {
    await c.ping({ signal });
    const dim = Number(process.env["ARBOR_IT_DENSE_DIM"] ?? 1536);
    const vec = (...head: number[]): Float32Array => {
      const v = new Float32Array(dim);
      v.set(head);
      return v;
    };
    const iso = hashIsolationKey(`it-${Date.now()}-${process.pid}`);
    const items = [
      { refType: "ticket", refId: "t-1", text: "refund for a failed charge", dense: vec(1, 0, 0, 0) },
      { refType: "product", refId: "p-1", text: "waterproof hiking boots", dense: vec(0, 1, 0, 0) },
      { refType: "event", refId: "e-1", text: "warehouse delivery delayed", dense: vec(0, 0, 1, 0) },
    ];
    for (const it of items) {
      await c.upsertAtom({ refType: it.refType, refId: it.refId, sparse: tokenize(it.text), dense: it.dense, isolationKey: iso }, { signal });
    }
    await c.flush({ signal });

    const s = await c.search({ terms: queryTerms("refund charge"), isolationKey: iso, limit: 5 }, { signal });
    assert.ok(s.hits.some((h) => h.refType === "ticket" && Buffer.from(h.refId).toString() === "t-1"));

    const r = await c.recall({ cues: [{ terms: queryTerms("delivery delayed") }], isolationKey: iso, newEpisode: true }, { signal });
    assert.ok(r.episodeId !== 0n);
    await c.learn({ episode: r.episodeId, acted: true, reward: 1, close: true }, { signal });

    const st = await c.observeStatus(iso, { signal });
    assert.equal(typeof st.present, "boolean");

    await c.delete({ refType: "ticket", refId: "t-1", isolationKey: iso }, { signal });
  } finally {
    await c.close();
  }
});
