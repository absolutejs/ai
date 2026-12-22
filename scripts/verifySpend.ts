import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { createProviderBudget } from "@absolutejs/billing/provider-budget";
import {
  withSpendRun,
  spendSchemaSql,
  currentSpendPermit,
  paidTool,
} from "@absolutejs/billing/spend";
import {
  withResilience,
  configureProviderResilience,
  ProviderError,
  streamWithAIContext,
  streamWithProviderFallback,
  replicate,
  remoteImageProvider,
  replicateImages,
  withImageResilience,
} from "../dist/ai/index.js";
const db = new PGlite();
const client = {
  query: (q, v) => db.query(q, v),
  transaction: (fn) =>
    db.transaction((tx) => fn({ query: (q, v) => tx.query(q, v) })),
};
await db.exec(spendSchemaSql());
const base = { scope: "merchant", period: "day" };
await createProviderBudget(client, "billing_spend").configure({
  ...base,
  maxMicros: 1000,
  maxRequests: 30,
});
let id = 0;
const permits = [];
const run = (lookup, fn) =>
  withSpendRun(
    {
      ...base,
      client,
      runId: String(++id),
      authorizationId: "grant" + id,
      maxMicros: 10,
      maxRequests: 5,
      approve: async (a, p) => {
        permits.push([a.kind, p.id]);
        return { maximumMicros: 6, requestDigest: "bound", enforced: true };
      },
      lookup,
    },
    fn,
  );
const receipt = (p, rejected = false) => ({
  ...p,
  actualMicros: rejected ? 0 : 4,
  outcome: rejected ? "rejected" : "fulfilled",
  evidence: "trusted",
});
const drain = async (source) => {
  for await (const item of source) assert(item);
};
const params = { messages: [], model: "fixture" };
configureProviderResilience({ maxRetries: 2, baseDelayMs: 1 });
let sent = 0;
const provider = withResilience(
  {
    async *stream() {
      assert(currentSpendPermit());
      if (++sent === 1)
        throw new ProviderError({
          provider: "fixture",
          message: "unavailable",
          retryable: true,
        });
      yield { type: "done" };
    },
  },
  "fixture",
);
await assert.rejects(drain(provider.stream(params)), /policy/);
assert.equal(sent, 0);
await run(
  async (p) => receipt(p, sent === 1),
  async () => {
    await drain(provider.stream(params));
    assert.equal(sent, 2);
    assert.equal(permits.length, 2);
    await paidTool("lookup", async () => true)(null);
    await assert.rejects(drain(provider.stream(params)), /denied/);
  },
);
assert.equal(sent, 2);
sent = 0;
await assert.rejects(
  run(
    async () => {
      throw Error("unknown");
    },
    async () => drain(streamWithAIContext(provider, params, false)),
  ),
  /review/,
);
assert.equal(sent, 1);
let media = 0;
const transport = async () => {
  media++;
  throw Error("timeout");
};
await assert.rejects(
  run(
    async () => {
      throw Error();
    },
    () => replicate({ apiToken: "test", fetch: transport }).run("model", {}),
  ),
  /review/,
);
assert.equal(media, 1);
await assert.rejects(
  remoteImageProvider({
    url: "https://example.invalid",
    fetch: transport,
  }).generate({ model: "m", prompt: "test" }),
  /policy/,
);
assert.equal(media, 1);
let posts = 0;
const images = withImageResilience(
  replicateImages({
    apiToken: "fixture",
    fetch: async (_, init) => {
      if (init.method !== "POST") return new Response("", { status: 503 });
      posts++;
      assert.equal(new Headers(init.headers).get("Cancel-After"), "600s");
      return Response.json({
        id: "one",
        status: "succeeded",
        output: "https://replicate.delivery/test.png",
      });
    },
  }),
  { baseDelayMs: 1 },
);
await assert.rejects(
  run(
    async (p) => ({
      ...p,
      outcome: "fulfilled",
      actualMicros: 1,
      evidence: p.id,
    }),
    () => images.generate({ model: "a/b", prompt: "test" }),
  ),
  /retrieve existing prediction/,
);
assert.equal(posts, 1);
assert.equal(
  (
    await db.query(
      "SELECT actual FROM billing_spend.attempts WHERE run_id=$1",
      [String(id)],
    )
  ).rows.length,
  1,
);
const attempts = [];
await assert.rejects(
  run(
    async () => {
      throw Error("unknown");
    },
    () =>
      drain(
        streamWithProviderFallback({
          models: ["first", "second"],
          async *stream(model) {
            assert(currentSpendPermit());
            attempts.push(model);
            throw new ProviderError({
              provider: "fixture",
              message: "timeout",
              retryable: true,
            });
          },
        }),
      ),
  ),
  /review/,
);
assert.deepEqual(attempts, ["first"]);
await db.close();
console.log(
  "Installed spend policy, confirmed retry, lost reply, tool cap and media admission passed",
);
