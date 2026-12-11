import assert from "node:assert/strict";
import { inspect } from "node:util";
import { test } from "node:test";
import { ArborClient, ClientConfig, connect, FrameTooLargeError, REDACTED_TOKEN, type Client } from "../src/index.js";
import { buildTlsOptions } from "../src/config.js";
import { encodeFrame, limits, MAX_RESULT_HITS, Op } from "../src/frame.js";
import { cat, certPem, predictHitFrame, recallHit, searchHit, TestServer } from "./helpers.js";

const SECRET = "arb_supersecrettoken123";
const pong = [{ op: Op.Pong, payload: new Uint8Array(0) }];

async function plain(srv: TestServer): Promise<Client> {
  return connect({ addr: srv.addr, token: "tok", namespace: "n", plaintext: true });
}

// ---- TLS ----

test("contradictory TLS settings are refused", async () => {
  await assert.rejects(connect({ addr: "127.0.0.1:1", namespace: "n", plaintext: true, insecureSkipVerify: true }), /contradictory/);
  await assert.rejects(connect({ addr: "127.0.0.1:1", namespace: "n", plaintext: true, tls: {} }), /contradictory/);
  assert.throws(() => new ClientConfig({ addr: "nohost", namespace: "n" }), /host:port/);
  assert.throws(() => new ClientConfig({ addr: "h:99999", namespace: "n" }), /host:port/);
});

test("TLS options default safely and never modify the caller's object", () => {
  const base = { minVersion: "TLSv1" as const, ALPNProtocols: ["x"] };
  const got = buildTlsOptions(new ClientConfig({ addr: "db.example.com:7000", namespace: "n", tls: base }));
  assert.equal(got.minVersion, "TLSv1.2");
  assert.equal(got.servername, "db.example.com");
  assert.equal(got.rejectUnauthorized, true);
  assert.equal(got.host, "db.example.com");
  assert.equal(got.port, 7000);
  assert.deepEqual(got.ALPNProtocols, ["x"]);
  assert.equal(base.minVersion, "TLSv1");
  assert.ok(!("servername" in base) && !("rejectUnauthorized" in base));

  assert.equal(buildTlsOptions(new ClientConfig({ addr: "h:1", namespace: "n" })).minVersion, "TLSv1.2");
  const keep = buildTlsOptions(new ClientConfig({ addr: "h:1", namespace: "n", tls: { minVersion: "TLSv1.3", servername: "other" } }));
  assert.equal(keep.minVersion, "TLSv1.3");
  assert.equal(keep.servername, "other");
  assert.equal(buildTlsOptions(new ClientConfig({ addr: "h:1", namespace: "n", insecureSkipVerify: true })).rejectUnauthorized, false);
  const forced = buildTlsOptions(new ClientConfig({ addr: "h:1", namespace: "n", tls: { rejectUnauthorized: false } }));
  assert.equal(forced.rejectUnauthorized, true, "only insecureSkipVerify turns verification off");
  assert.equal(buildTlsOptions(new ClientConfig({ addr: "127.0.0.1:1", namespace: "n" })).servername, undefined);
  assert.equal(buildTlsOptions(new ClientConfig({ addr: "[::1]:7474", namespace: "n" })).host, "::1");
});

test("TLS is the default: a self-signed certificate is rejected, opt-ins connect", async () => {
  const srv = await TestServer.start({ tls: true, handle: () => pong });
  try {
    await assert.rejects(connect({ addr: srv.addr, token: "tok", namespace: "n" }), /failed to connect/);
    assert.equal(srv.auths.length, 0, "the API key never reached an unverified server");

    for (const [name, cfg] of [
      ["insecureSkipVerify", { insecureSkipVerify: true }],
      ["ca", { tls: { ca: certPem } }],
    ] as const) {
      const c = await connect({ addr: srv.addr, token: "tok", namespace: "n", ...cfg });
      await c.ping();
      await c.close();
      assert.ok(srv.auths.length > 0, name);
    }
  } finally {
    await srv.close();
  }
});

test("TLS is the default against a plaintext server, and the key is not sent", async () => {
  const srv = await TestServer.start({ handle: () => pong });
  try {
    await assert.rejects(
      connect({ addr: srv.addr, token: "tok", namespace: "n" }, { signal: AbortSignal.timeout(2000) }),
      /plaintext/,
    );
    assert.equal(srv.auths.length, 0);
  } finally {
    await srv.close();
  }
});

// ---- frame and stream size caps ----

test("an oversized frame is refused before its payload is read and the connection is dropped", async () => {
  const srv = await TestServer.start({
    handle: (req, ctx) => {
      const hdr = encodeFrame({ op: Op.Pong, streamId: req.streamId, payload: new Uint8Array(0) });
      if (ctx.conn === 1) {
        hdr[27] = 0x7f;
        ctx.socket.write(hdr);
        return undefined;
      }
      return pong;
    },
  });
  const c = await plain(srv);
  try {
    await assert.rejects(c.ping(), FrameTooLargeError);
    await c.ping();
    assert.equal(srv.conns, 2, "the desynced connection was not reused");
  } finally {
    await c.close();
    await srv.close();
  }
});

const hitFrames = (n: number) => [
  ...Array.from({ length: n }, (_, i) => ({ op: Op.Result, payload: searchHit(BigInt(i), 1, 0, "uuid", "0123456789abcdef") })),
  { op: Op.ResultEnd, payload: new Uint8Array(10) },
];

test("search stops at the requested limit", async () => {
  const srv = await TestServer.start({ handle: () => hitFrames(3) });
  const c = await plain(srv);
  try {
    await c.search({ terms: [1n], limit: 3 });
    await assert.rejects(c.search({ terms: [1n], limit: 2 }), /more than the 2 results/);
  } finally {
    await c.close();
    await srv.close();
  }
});

test("search without a limit has a hard maximum", async () => {
  const srv = await TestServer.start({ handle: () => hitFrames(MAX_RESULT_HITS + 1) });
  const c = await plain(srv);
  try {
    await assert.rejects(c.search({ terms: [1n] }), /more than the 4096 results/);
  } finally {
    await c.close();
    await srv.close();
  }
});

test("recall stops at its limit", async () => {
  const srv = await TestServer.start({
    handle: () => [
      ...[0, 1, 2].map((i) => ({ op: Op.Result, payload: recallHit(BigInt(i), 0, 1, "uuid", "0123456789abcdef") })),
      { op: Op.ResultEnd, payload: new Uint8Array(26) },
    ],
  });
  const c = await plain(srv);
  try {
    await assert.rejects(c.recall({ cues: [{ ref: { refType: "ticket", refId: "a" } }], limit: 2 }), /more than the 2 results/);
  } finally {
    await c.close();
    await srv.close();
  }
});

test("predictShare is cut off at the hard maximum whatever the hit payloads are", async () => {
  const srv = await TestServer.start({
    handle: () => Array.from({ length: MAX_RESULT_HITS + 1 }, () => ({ op: Op.Result, payload: predictHitFrame(1, 4, 0.5, "s", "x") })),
  });
  const c = await plain(srv);
  try {
    await assert.rejects(c.predictShare({ cues: [{ refType: "s", refId: "x" }] }), /more than the 4096 results/);
  } finally {
    await c.close();
    await srv.close();
  }
});

test("one response's total payload is bounded", async () => {
  const old = limits.maxResponseBytes;
  limits.maxResponseBytes = 100;
  const srv = await TestServer.start({ handle: () => hitFrames(5) });
  const c = await plain(srv);
  try {
    await assert.rejects(c.search({ terms: [1n], limit: 10 }), /exceeds 100 bytes/);
  } finally {
    limits.maxResponseBytes = old;
    await c.close();
    await srv.close();
  }
});

// ---- cancellation ----

test("an abort interrupts a stalled request and the connection is not reused", async () => {
  const srv = await TestServer.start({ handle: (_req, ctx) => (ctx.conn === 1 ? undefined : pong) });
  const c = await plain(srv);
  try {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    await assert.rejects(c.ping({ signal: ac.signal }), (e: unknown) => (e as Error).name === "AbortError");
    await c.ping();
    assert.equal(srv.conns, 2);
  } finally {
    await c.close();
    await srv.close();
  }
});

test("a deadline interrupts a stalled stream with its TimeoutError", async () => {
  const srv = await TestServer.start({ handle: () => undefined });
  const c = await plain(srv);
  try {
    await assert.rejects(c.search({ terms: [1n] }, { signal: AbortSignal.timeout(100) }), (e: unknown) => (e as Error).name === "TimeoutError");
  } finally {
    await c.close();
    await srv.close();
  }
});

test("an already-aborted signal never touches the network", async () => {
  const srv = await TestServer.start({ handle: () => pong });
  const c = await plain(srv);
  try {
    const before = srv.requests.length;
    await assert.rejects(c.ping({ signal: AbortSignal.abort() }), (e: unknown) => (e as Error).name === "AbortError");
    assert.equal(srv.requests.length, before);
  } finally {
    await c.close();
    await srv.close();
  }
});

test("an abort during the handshake rejects with the abort reason", async () => {
  const srv = await TestServer.start({ handle: () => pong });
  // A listener that accepts and never answers.
  const net = await import("node:net");
  const silent = net.createServer(() => {});
  await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
  const port = (silent.address() as import("node:net").AddressInfo).port;
  try {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    await assert.rejects(connect({ addr: `127.0.0.1:${port}`, namespace: "n", plaintext: true }, { signal: ac.signal }), (e: unknown) => (e as Error).name === "AbortError");
    await assert.rejects(connect({ addr: `127.0.0.1:${port}`, namespace: "n", plaintext: true, connectTimeoutMs: 100 }), /timed out/);
  } finally {
    silent.close();
    await srv.close();
  }
});

// ---- token redaction ----

test("the token never appears in any string, JSON or inspect form", async () => {
  const cfg = new ClientConfig({ addr: "h:1", token: SECRET, namespace: "n", tls: { passphrase: "hunter2" } });
  const outs = [
    String(cfg),
    `${cfg}`,
    cfg.toString(),
    JSON.stringify(cfg),
    JSON.stringify({ cfg }),
    inspect(cfg),
    inspect(cfg, { depth: 10, showHidden: true }),
    inspect({ cfg }, { depth: 10 }),
    JSON.stringify(Object.getOwnPropertyNames(cfg)),
    JSON.stringify(Object.keys(cfg)),
    Object.entries(cfg).join(),
  ];
  const srv = await TestServer.start({ handle: () => pong });
  const c = await connect({ addr: srv.addr, token: SECRET, namespace: "n", plaintext: true });
  try {
    assert.ok(c instanceof ArborClient);
    outs.push(String(c), `${c}`, JSON.stringify(c), inspect(c), inspect(c, { depth: 10, showHidden: true }), inspect({ c }, { depth: 10 }));
    outs.push(Object.entries(c).join(), JSON.stringify(Object.getOwnPropertyNames(c)));
  } finally {
    await c.close();
    await srv.close();
  }
  outs.forEach((o, i) => {
    assert.ok(!o.includes(SECRET) && !o.includes("supersecret") && !o.includes("hunter2"), `output ${i} leaks a secret: ${o}`);
  });
  assert.ok(cfg.toString().includes(REDACTED_TOKEN));
  assert.ok(JSON.stringify(cfg).includes(REDACTED_TOKEN));
  assert.ok(inspect(cfg).includes(REDACTED_TOKEN));
  assert.ok(!new ClientConfig({ addr: "h:1", namespace: "n" }).toString().includes("redacted"), "an empty token is not shown as redacted");
});

test("a failed connect error does not carry the token", async () => {
  const srv = await TestServer.start({ tls: true, handle: () => pong });
  try {
    const err = await connect({ addr: srv.addr, token: SECRET, namespace: "n" }).catch((e: unknown) => e);
    assert.ok(err instanceof Error);
    assert.ok(!inspect(err, { depth: 10 }).includes(SECRET));
  } finally {
    await srv.close();
  }
});

void cat;
