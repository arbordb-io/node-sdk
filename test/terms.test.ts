import assert from "node:assert/strict";
import { test } from "node:test";
import { hashIsolationKey, newEpisodeId, queryTerms, termId, termIds, tokenize } from "../src/index.js";

test("termId is FNV-1a 64", () => {
  assert.equal(termId(""), 0xcbf29ce484222325n);
  assert.equal(termId("a"), 0xaf63dc4c8601ec8cn);
  assert.equal(termId("foobar"), 0x85944171f73967e8n);
  assert.equal(termId(new TextEncoder().encode("foobar")), 0x85944171f73967e8n);
});

test("hashIsolationKey is FNV-1a 64 over bytes", () => {
  assert.equal(hashIsolationKey(""), 0xcbf29ce484222325n);
  assert.equal(hashIsolationKey("a"), 0xaf63dc4c8601ec8cn);
  assert.equal(hashIsolationKey(Uint8Array.of(0x61)), 0xaf63dc4c8601ec8cn);
});

test("tokenize splits, lowercases, counts and sorts", () => {
  const pairs = tokenize("Refund refund, REFUND ticket");
  assert.equal(pairs.length, 2);
  for (const p of pairs) assert.equal(p.weight, p.id === termId("refund") ? 3 : 1);
  assert.ok((pairs[0] as { id: bigint }).id < (pairs[1] as { id: bigint }).id, "sorted ascending");
});

test("tokenize truncates each token to 64 bytes", () => {
  const l1 = "x".repeat(64) + "aaaaaa";
  const l2 = "x".repeat(64) + "bbbbbb";
  const long = tokenize(`${l1} ${l2}`);
  assert.deepEqual(long, [{ id: termId("x".repeat(64)), weight: 2 }]);
});

test("tokenize: separators only, single characters, non-ASCII separates", () => {
  assert.equal(tokenize("  ,.;  ").length, 0);
  assert.equal(tokenize("").length, 0);
  assert.deepEqual(termIds(tokenize("a café")), [termId("a"), termId("caf")].sort((x, y) => (x < y ? -1 : 1)));
});

test("queryTerms are sorted, deduplicated ids", () => {
  const q = queryTerms("order order shipped 42");
  assert.equal(q.length, 3);
  assert.deepEqual(q, [...q].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)));
  assert.ok(q.includes(termId("42")));
});

test("newEpisodeId is a non-zero u64", () => {
  for (let i = 0; i < 50; i++) {
    const id = newEpisodeId();
    assert.equal(typeof id, "bigint");
    assert.ok(id > 0n && id < 1n << 64n);
  }
});

test("ids match the Go SDK's tokenizer and hashes", () => {
  assert.deepEqual(
    tokenize("Refund refunded ORDER-42 café naïve x").map((p) => p.id),
    [571532774284038691n, 626927269613962032n, 634795374823926148n, 7774916592154454519n, 12638214688346347271n, 14687579914102260543n, 15570895459189845374n, 17717997770014755677n],
  );
  assert.deepEqual(
    queryTerms("The quick brown fox, jumps over 13 lazy dogs!"),
    [303950839343325999n, 574372812819140029n, 5435489694742048156n, 6266135566914540924n, 12358925404253056730n, 14025209469941882991n, 15869002178575789486n, 15902916278065163150n, 16895280519694290383n],
  );
  assert.equal(hashIsolationKey("tenant-7f3a"), 14643142267082649525n);
  assert.equal(termId("ticket"), 8923617922121351749n);
});
