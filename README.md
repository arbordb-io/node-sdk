# ArborDB Node.js SDK

The TypeScript / Node.js client for [ArborDB](https://docs.arbordb.io). Store references to your
own things (a type and an id) with their features, then:

- **Search** them by likeness: keyword, vector, or both combined.
- **Recall** references related to all of your cues together, in context, based on what the
  engine has learned from use.
- **Learn** from use: tell the engine which results you actually used, and how it went.
- **Predict** which references are likely to come next given the ones in play.

Node.js 20 or later. No runtime dependencies. ESM and CommonJS.

## Install

```sh
npm install @arbordb-io/arbordb
```

## Example

```ts
import { connect, queryTerms, tokenize } from "@arbordb-io/arbordb";

// One client per process and namespace: it pools connections.
const client = await connect({
  addr: process.env.ARBOR_ADDR!, // <slug>.instances.arbordb.io:7474
  token: process.env.ARBOR_API_KEY,
  namespace: "support",
});

try {
  const signal = AbortSignal.timeout(10_000); // optional on every call

  // Upsert: store a reference with its features. Re-upserting it updates it.
  const tickets: Record<string, string> = {
    "t-1001": "Refund requested after a failed card charge",
    "t-1002": "Invoice shows the wrong billing address",
  };
  for (const [id, text] of Object.entries(tickets)) {
    await client.upsertAtom({ refType: "ticket", refId: id, sparse: tokenize(text) }, { signal });
  }
  await client.upsertAtom({ refType: "product", refId: "plan-pro", sparse: tokenize("pro plan billing") }, { signal });

  // Search: a keyword lookup. Add an embedding for vector or combined search.
  const found = await client.search({ terms: queryTerms("refund"), limit: 5 }, { signal });
  for (const hit of found.hits) {
    console.log("search:", hit.refType, Buffer.from(hit.refId).toString(), hit.score);
  }

  // Recall: everything in play at once, in a fresh episode so it can learn.
  const recalled = await client.recall(
    {
      cues: [
        { terms: queryTerms("refund for a failed charge") },
        { ref: { refType: "ticket", refId: "t-1001" } },
      ],
      limit: 10,
      newEpisode: true,
    },
    { signal },
  );
  for (const hit of recalled.hits) {
    console.log("recall:", hit.refType, Buffer.from(hit.refId).toString(), "learned:", hit.learned);
  }

  // Learn: name what you actually used, say how it went, and close the episode.
  await client.learn(
    {
      episode: recalled.episodeId,
      drewOn: [{ refType: "ticket", refId: "t-1002" }],
      reward: 1,
      close: true,
    },
    { signal },
  );

  // Predict: which references are likely to come next, given the ones in play.
  const next = await client.predictShare({ cues: [{ refType: "ticket", refId: "t-1001" }] }, { signal });
  if (next.status === "answered") {
    const top = next.hits[0]!;
    console.log("likely next:", top.refType, Buffer.from(top.refId).toString(), top.share.toFixed(2));
  } else {
    console.log("no prediction:", next.status); // ambiguous, no-information, ...
  }
} finally {
  await client.close();
}
```

Recall is always contextual: learned results come first, then what the cues found directly. A
new namespace has nothing learned yet, so recall starts by returning what the cues find, and
improves as you teach it.

Prediction shares are the relative part of one answer: shares of the full answer sum to 1
(returned hits sum to less when truncated). They are not calibrated; do not compare them across
predictions. A prediction may decline (ambiguous, or no information), and it costs more than
recall.

## Conventions

- Identity is the reference `{ refType, refId }` plus an optional isolation key. `refType` is a
  free-form string and defaults to `"uuid"`. One reference is one atom: re-upserting updates it,
  deleting removes it.
- `refId` is a `Uint8Array`; a string is accepted on input and sent as UTF-8.
- Isolation keys, episode ids, term ids and generations are `bigint`. Use `hashIsolationKey` and
  `newEpisodeId`; `0n` means none.
- Learning is opt-in per request through an episode id (`episode`, or `newEpisode` on recall).
  Without one nothing is learned.
- `termId`, `tokenize` and `queryTerms` produce the same ids as the Go SDK. All writers to a
  namespace must tokenize the same way.
- Every call takes an optional `{ signal }`. Aborting rejects with `signal.reason` and drops the
  connection in use.
- Connections use TLS unless `plaintext: true` is set. `insecureSkipVerify` disables certificate
  checks and is for development only. The API key never appears in the config's `toString`,
  `JSON.stringify` or `util.inspect` output.
- A server refusal rejects with `ServerError`. Invalid requests reject with `ArborError` before
  anything is sent.

## Testing your code

`MockClient` implements the same `Client` interface:

```ts
import { MockClient } from "@arbordb-io/arbordb";

const client = new MockClient({
  search: async () => ({
    hits: [{ refType: "ticket", refId: new TextEncoder().encode("t-1"), score: 1, fired: false }],
    episodeId: 0n,
    generated: 0,
  }),
});
```

## Development

```sh
npm install
npm run verify   # typecheck, build, test
```

`test/integration.test.ts` runs against a live instance and is skipped unless `ARBOR_IT_ADDR` is
set (`ARBOR_IT_TOKEN`, `ARBOR_IT_NAMESPACE`, `ARBOR_IT_TLS`, `ARBOR_IT_DENSE_DIM` are optional).

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
