import type { AIUsage } from "../../types/ai";

type OptionalCount = Exclude<
  {
    [Key in keyof AIUsage]-?: AIUsage[Key] extends number | undefined
      ? Key
      : never;
  }[keyof AIUsage],
  "inputTokens" | "outputTokens"
>;

const OPTIONAL_COUNTS: OptionalCount[] = [
  "cacheReadInputTokens",
  "cacheWriteInputTokens",
  "costCredits",
  "reasoningTokens",
  "upstreamInferenceCostCredits",
];

/** A fresh run total: every turn of a tool loop is added into it. */
export const emptyUsage = (): AIUsage => ({ inputTokens: 0, outputTokens: 0 });

/** Adds one turn's usage into a run's total. A tool loop bills every turn,
 * so a run's usage is the sum of its turns, never only the last one. A count
 * no turn reported stays absent rather than becoming 0. */
export const addUsage = (total: AIUsage, turn: AIUsage | undefined) => {
  if (!turn) return total;
  total.inputTokens += turn.inputTokens;
  total.outputTokens += turn.outputTokens;
  for (const key of OPTIONAL_COUNTS) {
    const value = turn[key];
    if (value !== undefined) total[key] = (total[key] ?? 0) + value;
  }
  for (const [key, value] of Object.entries(turn.serverToolUse ?? {})) {
    total.serverToolUse ??= {};
    total.serverToolUse[key] = (total.serverToolUse[key] ?? 0) + value;
  }

  return total;
};
