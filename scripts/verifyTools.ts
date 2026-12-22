import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import {
  AI_TOOL_SCHEMA_SQL,
  createPostgresToolLedger,
} from "../dist/ai/index.js";
import { SQL } from "bun";
const url = process.env.AI_TOOL_TEST_DB;
const pg = url ? new SQL({ url, max: 4 }) : null;
const db = pg ? null : new PGlite();
const runner = {
  transaction: (fn) =>
    pg
      ? pg.begin((tx) =>
          fn({ query: async (q, v) => ({ rows: await tx.unsafe(q, [...v]) }) }),
        )
      : db.transaction((tx) => fn({ query: (q, v) => tx.query(q, [...v]) })),
};
try {
  if (pg) await pg.unsafe(AI_TOOL_SCHEMA_SQL).simple();
  else await db.exec(AI_TOOL_SCHEMA_SQL);
  const files = new Map();
  let failSave = false;
  const results = {
    save: async (k, v) => {
      if (failSave) throw Error("offline");
      files.set(k, v);
    },
    load: async (k) => files.get(k),
  };
  const build = (tenant = "tenant") =>
    createPostgresToolLedger({ runner, tenant, account: "account", results });
  const ledger = build();
  const request = (key, grant = key) => ({
    approval: {
      businessKey: key,
      tenant: "tenant",
      account: "account",
      expiresAt: Date.now() + 60000,
      authorizationId: grant,
    },
    name: "submit",
    fingerprint: "exact",
  });
  let count = 0;
  const run = async (key) => {
    count++;
    return { text: key, modelText: "confirmed" };
  };
  const req = request("race");
  const settled = await Promise.allSettled(
    Array.from({ length: 8 }, () => build().execute(req, run)),
  );

  assert.equal(count, 1);
  const completed = settled.find((s) => s.status === "fulfilled");
  assert(completed);
  assert.deepEqual(await build().execute(req, run), completed.value);
  await assert.rejects(ledger.execute({ ...req, name: "other" }, run));
  await assert.rejects(
    ledger.execute({ ...req, fingerprint: "different" }, run),
  );
  await assert.rejects(build("other").execute(req, run));
  await assert.rejects(ledger.execute(request("new", "race"), run));
  assert.equal(count, 1);
  failSave = true;
  await assert.rejects(ledger.execute(request("uncertain"), run));
  failSave = false;
  await assert.rejects(build().execute(request("uncertain", "fresh"), run));
  const [pending] = await ledger.pending();
  const audit = {
    actor: "ops",
    reason: "verified",
    evidence: "receipt",
    reviewId: pending.reviewId,
    businessKey: "uncertain",
  };
  await ledger.resolve({ ...audit, decision: "confirm", result: "verified" });
  assert.equal(await build().execute(request("uncertain"), run), "verified");
  await assert.rejects(ledger.resolve({ ...audit, decision: "no-effect" }));
  assert.equal(count, 2);
  const missing = request("missing");
  await assert.rejects(
    ledger.execute(missing, async () => {
      throw Error("uncertain");
    }),
  );
  const [indeterminate] = await ledger.pending();
  await ledger.resolve({
    ...audit,
    reviewId: indeterminate.reviewId,
    businessKey: "missing",
    decision: "no-effect",
  });
  await assert.rejects(ledger.execute(missing, run));
  await ledger.execute(request("missing", "approved-again"), run);
  assert.equal(count, 3);
  for (const k of files.keys()) files.set(k, "tampered");
  await assert.rejects(ledger.execute(req, run));
  assert.equal(count, 3);
  console.log("Tool ledger passed", pg ? "PostgreSQL" : "PGlite");
} finally {
  await pg?.close();
  await db?.close();
}
