import {
  createPostgresToolLedger as shared,
  TOOL_LEDGER_SCHEMA_SQL,
  type TransactionRunner,
  type ToolResults,
} from "@absolutejs/reliability";
import type { AIToolOutput } from "../../types/ai";
export const AI_TOOL_SCHEMA_SQL = TOOL_LEDGER_SCHEMA_SQL;
export type AIToolResults = ToolResults<AIToolOutput>;
function validate(value: AIToolOutput) {
  if (typeof value !== "string" && (!value || typeof value.text !== "string"))
    throw Error("Invalid tool output");
  return value;
}
export function createPostgresToolLedger(options: {
  runner: TransactionRunner;
  tenant: string;
  account: string;
  results: AIToolResults;
  leaseMs?: number;
}) {
  const { results } = options;
  if (typeof results?.load !== "function" || typeof results.save !== "function")
    throw Error("Invalid tool operation");
  return shared<AIToolOutput>({
    ...options,
    results: {
      save: (key, value) => results.save(key, validate(value)),
      load: async (key) => validate(await results.load(key)),
    },
  });
}
