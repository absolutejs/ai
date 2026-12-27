import type {
  AIChunk,
  AIProviderConfig,
  AIProviderStreamParams,
  AIUsage,
} from "../../types/ai";
import { relayProvider } from "./spend";

/** A rough, provider-neutral token count: about four characters each. */
const CHARACTERS_PER_TOKEN = 4;

export type MeteredStreamOutcome = {
  durationMs: number;
  /** The provider never sent this request's final usage, so some of `usage`
   *  is worked out from what was sent and received. */
  estimated: boolean;
  /** The provider's own reason; "incomplete" when the reader stopped first,
   *  "error" when the stream failed. */
  stopReason: string;
  toolCalls: number;
  usage: AIUsage;
};

export type MeterStreamOptions = {
  now?: () => number;
};

type Tally = {
  final?: AIUsage;
  outputCharacters: number;
  snapshot?: AIUsage;
  stopReason: string;
  toolCalls: number;
};

const tokensIn = (characters: number) =>
  Math.ceil(characters / CHARACTERS_PER_TOKEN);
const estimateTokens = (value: unknown) =>
  value === undefined ? 0 : tokensIn(JSON.stringify(value).length);

const outputCharacters = (chunk: AIChunk) => {
  if (chunk.type === "text" || chunk.type === "thinking")
    return chunk.content.length;
  if (chunk.type === "tool_use") return JSON.stringify(chunk.input).length;

  return 0;
};

const count = (tally: Tally, chunk: AIChunk) => {
  tally.outputCharacters += outputCharacters(chunk);
  if (chunk.type === "tool_use") tally.toolCalls += 1;
  if (chunk.type === "usage_update") {
    // A snapshot from partway through counts the output so far, which at the
    // start of an answer is one token. Only a final one is the bill.
    if (chunk.final === false) tally.snapshot = chunk.usage;
    else tally.final = chunk.usage;
  }
  if (chunk.type !== "done") return;
  tally.final = chunk.usage ?? tally.final;
  tally.stopReason = chunk.stopReason ?? "complete";
};

const estimatedUsage = (
  tally: Tally,
  params: AIProviderStreamParams,
): AIUsage => {
  const received = tokensIn(tally.outputCharacters);
  if (tally.snapshot)
    return {
      ...tally.snapshot,
      outputTokens: Math.max(tally.snapshot.outputTokens, received),
    };

  return {
    inputTokens:
      estimateTokens(params.messages) +
      estimateTokens(params.systemPrompt) +
      estimateTokens(params.tools),
    outputTokens: received,
  };
};

/**
 * The provider with every stream measured once, however it ends: finished,
 * failed, or stopped by the reader. `settle` runs before the last chunk is
 * released, so the next request's credit check sees what this one cost.
 *
 * A stopped answer never gets the provider's final usage. It is measured from
 * the provider's last report and what was received, never as nothing. A
 * request the provider refused before producing anything is zero.
 */
export const meterProviderStream = (
  provider: AIProviderConfig,
  settle: (
    outcome: MeteredStreamOutcome,
    params: AIProviderStreamParams,
  ) => Promise<void>,
  { now = Date.now }: MeterStreamOptions = {},
): AIProviderConfig =>
  relayProvider(provider, async function* (params) {
    const startedAt = now();
    const tally: Tally = {
      outputCharacters: 0,
      stopReason: "incomplete",
      toolCalls: 0,
    };
    let measured = false;
    const measure = async () => {
      if (measured) return;
      measured = true;
      const refused =
        tally.stopReason === "error" &&
        tally.outputCharacters === 0 &&
        !tally.final &&
        !tally.snapshot;
      await settle(
        {
          durationMs: now() - startedAt,
          estimated: !tally.final && !refused,
          stopReason: tally.stopReason,
          toolCalls: tally.toolCalls,
          usage: refused
            ? { inputTokens: 0, outputTokens: 0 }
            : (tally.final ?? estimatedUsage(tally, params)),
        },
        params,
      );
    };
    try {
      for await (const chunk of provider.stream(params)) {
        count(tally, chunk);
        // A reader may stop at this chunk and send its next request at once.
        if (chunk.type === "done") await measure();
        yield chunk;
      }
    } catch (error) {
      tally.stopReason = "error";
      throw error;
    } finally {
      await measure();
    }
  });
