import {
  currentSpendPermit,
  type SpendPermit,
} from "@absolutejs/billing/spend";
import type { AIChunk, AIUsage } from "../../types/ai";
import { isProviderError } from "./errors/providerError";
import type { AIImageUsage } from "./images/types";

/** What a provider said about one approved request once it was over. */
export type ProviderReceipt =
  | {
      kind: "image";
      outcome: "fulfilled";
      requestId?: string;
      usage: AIImageUsage;
    }
  | { kind: "text"; outcome: "fulfilled"; requestId?: string; usage: AIUsage }
  | { outcome: "rejected"; status: number | null };

// Provider subpaths are separate bundles, so they share one store. Keyed by
// the permit object itself: a receipt lives exactly as long as its request.
const RECEIPTS = Symbol.for("@absolutejs/ai/provider-receipts/1");
const receipts = (): WeakMap<SpendPermit, ProviderReceipt> => {
  const existing = Reflect.get(globalThis, RECEIPTS);
  if (existing instanceof WeakMap)
    return existing as WeakMap<SpendPermit, ProviderReceipt>;
  const created = new WeakMap<SpendPermit, ProviderReceipt>();
  Object.defineProperty(globalThis, RECEIPTS, { value: created });

  return created;
};

const BAD_REQUEST = 400;
/* A request given up on halfway can still have been answered and billed. */
const UNSETTLED_STATUSES = new Set([408, 499, 504]);

/** A refusal that came instead of an answer: nothing was produced. */
const refusal = (error: unknown): ProviderReceipt | null => {
  if (!isProviderError(error)) return null;
  const { notSent, status, type } = error;
  const refused =
    notSent ||
    type === "overloaded_error" ||
    (status !== null &&
      status >= BAD_REQUEST &&
      !UNSETTLED_STATUSES.has(status));

  return refused ? { outcome: "rejected", status } : null;
};

export const recordReceipt = (receipt: ProviderReceipt | null) => {
  const permit = currentSpendPermit();
  if (permit && receipt) receipts().set(permit, receipt);
};
export const recordRefusal = (error: unknown) => recordReceipt(refusal(error));

/** One attempt's stream, leaving its receipt before the last chunk is
 *  released or the failure is raised. */
export async function* receipted(
  source: AsyncIterable<AIChunk>,
): AsyncGenerator<AIChunk> {
  let produced = false;
  let usage: AIUsage | undefined;
  let requestId: string | undefined;
  try {
    for await (const chunk of source) {
      if (chunk.type === "usage_update") {
        if (chunk.final !== false) usage = chunk.usage;
        requestId = chunk.metadata?.generationId ?? requestId;
      }
      if (chunk.type === "done") {
        usage = chunk.usage ?? usage;
        if (usage)
          recordReceipt({
            kind: "text",
            outcome: "fulfilled",
            ...(requestId === undefined ? {} : { requestId }),
            usage,
          });
      }
      produced = true;
      yield chunk;
    }
  } catch (error) {
    if (!produced) recordRefusal(error);
    throw error;
  }
}

/**
 * What the provider itself reported for an approved request: its final usage,
 * or that it refused before producing anything. Null when it reported neither,
 * as when the answer was stopped halfway or the connection was lost.
 *
 * Read it inside `lookup` of `withSpendRun`, with the permit you are given,
 * and price the usage with `@absolutejs/billing/model-cost`. It is what the
 * provider sent over HTTPS with the answer, not a separate enquiry.
 */
export const providerReceipt = (permit: SpendPermit) =>
  receipts().get(permit) ?? null;
