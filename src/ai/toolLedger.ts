import { createHash, randomUUID } from "node:crypto";
import {
  WEBHOOK_INBOX_POSTGRES_SCHEMA,
  createPostgresWebhookInboxStore,
  type TransactionRunner,
  type SqlClient,
  type WebhookIdentity,
} from "@absolutejs/reliability";
import type {
  AIToolLedger,
  AIToolOutput,
  AIToolExecutionRequest,
} from "../../types/ai";

// Keep tool rows isolated from sweepers that process all incoming webhooks.
const isolated = (sql: string) =>
  sql.replaceAll("absolute_webhook_inbox", "absolute_ai_tool_calls");
export const AI_TOOL_SCHEMA_SQL =
  isolated(WEBHOOK_INBOX_POSTGRES_SCHEMA) +
  `
CREATE TABLE IF NOT EXISTS absolute_ai_tool_grants(grant_key text PRIMARY KEY, operation text NOT NULL, claimed_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS absolute_ai_tool_results(operation text PRIMARY KEY, object_key text NOT NULL, digest text NOT NULL);
`;
export type AIToolResults = {
  save(key: string, value: AIToolOutput): Promise<void>;
  load(key: string): Promise<AIToolOutput>;
};
type Review = {
  businessKey: string;
  reviewId: string;
  actor: string;
  reason: string;
  evidence: string;
} & ({ decision: "confirm"; result: AIToolOutput } | { decision: "no-effect" });
const hash = (...v: unknown[]) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");
const valid = (v: unknown) =>
  typeof v === "string" && v.trim() && v.length <= 512 && !v.includes("\0");
function requireValid(v: unknown): asserts v {
  if (!v) throw Error("Invalid tool operation");
}
function outputDigest(value: AIToolOutput) {
  requireValid(
    typeof value === "string" || (value && typeof value.text === "string"),
  );
  const encoded = JSON.stringify(value);
  requireValid(Buffer.byteLength(encoded) <= 8388608);
  return hash(encoded);
}
export function createPostgresToolLedger({
  runner,
  tenant,
  account,
  results,
  leaseMs = 60000,
}: {
  runner: TransactionRunner;
  tenant: string;
  account: string;
  results: AIToolResults;
  leaseMs?: number;
}) {
  requireValid(
    valid(tenant) &&
      valid(account) &&
      typeof runner?.transaction === "function" &&
      typeof results?.load === "function" &&
      typeof results.save === "function" &&
      Number.isSafeInteger(leaseMs) &&
      leaseMs >= 1000 &&
      leaseMs <= 3600000,
  );
  const provider = "ai-tool",
    streamId = hash(tenant, account);
  const identity = (businessKey: string): WebhookIdentity => ({
    provider,
    streamId,
    eventId: businessKey,
  });
  const operation = (businessKey: string) => hash(streamId, businessKey);
  const store = (tx: TransactionRunner) =>
    createPostgresWebhookInboxStore<{ fingerprint: string }>({
      transaction: (fn) =>
        tx.transaction((sql) =>
          fn({
            query: (q, v) =>
              sql.query(isolated(q).replaceAll("::jsonb", "::text::jsonb"), v),
          }),
        ),
    });
  const inside = (sql: SqlClient) => store({ transaction: (fn) => fn(sql) });
  const calls = store(runner);
  async function read(object_key: unknown, digest: unknown) {
    requireValid(valid(object_key));
    const value = await results.load(String(object_key));
    requireValid(outputDigest(value) === digest);
    return value;
  }
  async function save(value: AIToolOutput) {
    const digest = outputDigest(value),
      key = randomUUID();
    await results.save(key, structuredClone(value));
    await read(key, digest);
    return [key, digest];
  }
  async function link(sql: SqlClient, op: string, ref: string[]) {
    await sql.query(
      "INSERT INTO absolute_ai_tool_results(operation,object_key,digest) VALUES($1,$2,$3)",
      [op, ...ref],
    );
  }
  const execute: AIToolLedger["execute"] = async (
    { approval: a, name, fingerprint, signal }: AIToolExecutionRequest,
    run,
  ) => {
    const { businessKey, authorizationId, expiresAt } = a;
    const fresh = () => {
      signal?.throwIfAborted();
      requireValid(Number.isSafeInteger(expiresAt) && expiresAt > Date.now());
    };
    requireValid(
      valid(name) &&
        a.tenant === tenant &&
        a.account === account &&
        valid(businessKey) &&
        valid(authorizationId) &&
        typeof fingerprint === "string" &&
        fingerprint.length,
    );
    fresh();
    const key = identity(businessKey),
      op = operation(businessKey);
    const claim = await calls.accept(
      {
        ...key,
        occurredAt: Date.now(),
        payload: { fingerprint: hash(name, fingerprint) },
      },
      { leaseMs },
    );
    const { token } = claim;
    if (!token) {
      const row = await runner.transaction(
        async (sql) =>
          (
            await sql.query(
              "SELECT object_key,digest FROM absolute_ai_tool_results WHERE operation=$1",
              [op],
            )
          ).rows[0],
      );
      if (!row) throw Error("Tool busy or awaiting review");
      return read(row.object_key, row.digest);
    }
    try {
      await runner.transaction(async (sql) => {
        fresh();
        await inside(sql).markExecuting(key, token);
        await sql.query(
          "INSERT INTO absolute_ai_tool_grants(grant_key,operation) VALUES($1,$2)",
          [hash(streamId, authorizationId), op],
        );
      });
    } catch {
      await calls.release(key, token).catch(() => {});
      throw Error("Tool admission failed");
    }
    try {
      fresh();
      const output = await run(op);
      const ref = await save(output);
      await runner.transaction(async (sql) => {
        await inside(sql).complete(key, token);
        await link(sql, op, ref);
      });
      return output;
    } catch (error) {
      await calls.quarantine(key, token).catch(() => {});
      throw error;
    }
  };
  return {
    durable: true as const,
    execute,
    pending: () => calls.listIndeterminate({ provider, streamId }),
    async resolve(r: Review) {
      requireValid(
        valid(r.businessKey) &&
          valid(r.actor) &&
          valid(r.reason) &&
          valid(r.evidence) &&
          valid(r.reviewId) &&
          (r.decision === "confirm" || r.decision === "no-effect"),
      );
      const review = {
        actor: r.actor,
        reason: JSON.stringify({
          reason: r.reason,
          evidence: r.evidence,
          decision: r.decision,
        }),
        reviewId: r.reviewId,
        decision:
          r.decision === "confirm" ? ("confirm" as const) : ("replay" as const),
      };
      const key = identity(r.businessKey),
        op = operation(r.businessKey);
      const ref = r.decision === "confirm" ? await save(r.result) : undefined;
      await runner.transaction(async (sql) => {
        await inside(sql).resolve(key, review);
        if (ref) await link(sql, op, ref);
      });
    },
  };
}
