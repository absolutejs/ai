import { expect, test } from "bun:test";
import {
  meterProviderStream,
  type MeteredStreamOutcome,
} from "../src/ai/meteredStream";
import { anthropic } from "../src/ai/providers/anthropic";
import type { AIChunk, AIProviderConfig } from "../types/ai";

const params = {
  messages: [{ content: "x".repeat(400), role: "user" as const }],
  model: "fixture",
};
const event = (type: string, data: unknown) =>
  `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
const text = (content: string) =>
  event("content_block_delta", {
    delta: { text: content, type: "text_delta" },
  });
const start = event("message_start", {
  message: {
    id: "msg-fixture",
    usage: {
      cache_read_input_tokens: 20,
      input_tokens: 100,
      output_tokens: 1,
    },
  },
});
const claude = (body: string) =>
  anthropic({
    apiKey: "fixture",
    fetch: async () =>
      new Response(body, { headers: { "Content-Type": "text/event-stream" } }),
    providerName: "metered-test",
  });
const chunks = (...list: AIChunk[]): AIProviderConfig => ({
  stream: async function* () {
    yield* list;
  },
});
const measure = async (
  provider: AIProviderConfig,
  stopAfterText = false,
): Promise<{ error?: unknown; outcome: MeteredStreamOutcome }> => {
  const outcomes: MeteredStreamOutcome[] = [];
  const metered = meterProviderStream(provider, async (outcome) => {
    outcomes.push(outcome);
  });
  let error: unknown;
  try {
    for await (const chunk of metered.stream(params))
      if (stopAfterText && chunk.type === "text") break;
  } catch (failure) {
    error = failure;
  }
  expect(outcomes).toHaveLength(1);
  return { error, outcome: outcomes[0]! };
};

test("a finished answer is the provider's own bill", async () => {
  const { outcome } = await measure(
    claude(
      start +
        text("hello") +
        event("message_delta", { usage: { output_tokens: 15 } }) +
        event("message_stop", {}),
    ),
  );
  expect(outcome).toMatchObject({
    estimated: false,
    usage: { cacheReadInputTokens: 20, inputTokens: 100, outputTokens: 15 },
  });
});

test("a stopped answer costs what was received, not the opening count of one", async () => {
  const { outcome } = await measure(
    claude(start + text("y".repeat(4_000)) + text("never read")),
    true,
  );
  expect(outcome).toMatchObject({
    estimated: true,
    stopReason: "incomplete",
    usage: { cacheReadInputTokens: 20, inputTokens: 100, outputTokens: 1_000 },
  });
});

test("a stream that fails partway is still measured, and still fails", async () => {
  const { error, outcome } = await measure(
    claude(
      start +
        text("y".repeat(400)) +
        event("error", { error: { type: "overloaded_error", message: "no" } }),
    ),
  );
  expect(error).toBeInstanceOf(Error);
  expect(outcome).toMatchObject({
    estimated: true,
    stopReason: "error",
    usage: { inputTokens: 100, outputTokens: 100 },
  });
});

test("the provider's count wins when it is higher than what was received", async () => {
  const { outcome } = await measure(
    chunks(
      { content: "ok", type: "text" },
      {
        final: false,
        type: "usage_update",
        usage: { inputTokens: 10, outputTokens: 900 },
      },
    ),
  );
  expect(outcome.usage).toEqual({ inputTokens: 10, outputTokens: 900 });
});

test("without any report, the prompt and the answer are both estimated", async () => {
  const { outcome } = await measure(
    chunks(
      { content: "z".repeat(40), type: "text" },
      { id: "t", input: { a: 1 }, name: "tool", type: "tool_use" },
    ),
    true,
  );
  expect(outcome.estimated).toBe(true);
  expect(outcome.usage.inputTokens).toBeGreaterThanOrEqual(100);
  expect(outcome.usage.outputTokens).toBe(10);
});

test("a request refused before anything was produced costs nothing", async () => {
  const { error, outcome } = await measure({
    stream: async function* () {
      throw new Error("bad key");
    },
  });
  expect(error).toBeInstanceOf(Error);
  expect(outcome).toMatchObject({
    estimated: false,
    usage: { inputTokens: 0, outputTokens: 0 },
  });
});

test("a finished answer is settled before its last chunk is released, once", async () => {
  const order: string[] = [];
  const metered = meterProviderStream(
    chunks(
      { content: "ok", type: "text" },
      { type: "done", usage: { inputTokens: 1, outputTokens: 1 } },
    ),
    async () => {
      await Bun.sleep(1);
      order.push("settled");
    },
  );
  for await (const chunk of metered.stream(params)) order.push(chunk.type);
  expect(order).toEqual(["text", "settled", "done"]);
});
