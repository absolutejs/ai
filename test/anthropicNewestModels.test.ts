import { expect, test } from "bun:test";
import { anthropic } from "../src/ai/providers/anthropic";
import { streamAIToSSE } from "../src/ai/streamAIToSSE";
import type { AIChunk, AIProviderStreamParams } from "../types/ai";

const event = (type: string, data: Record<string, unknown>) =>
  `event: ${type}\ndata: ${JSON.stringify(data)}`;

const sse = (events: string[]) =>
  new Response(events.join("\n\n") + "\n\n", {
    headers: { "content-type": "text/event-stream" },
  });

const saveTool = {
  description: "Save result",
  input_schema: { type: "object" },
  name: "save",
};

const requestBodyFor = async (model: string, toolChoice: AIProviderStreamParams["toolChoice"]) => {
  const bodies: Array<Record<string, unknown>> = [];
  const provider = anthropic({
    apiKey: "synthetic-key",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));

      return sse([
        event("message_start", { message: { id: "m", usage: { input_tokens: 1, output_tokens: 0 } } }),
        event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }),
        event("message_stop", {}),
      ]);
    },
  });
  for await (const _chunk of provider.stream({
    messages: [{ content: "Save it", role: "user" }],
    model,
    toolChoice,
    tools: [saveTool],
  }));

  return bodies[0];
};

test("models that refuse a forced tool get auto; older models keep the forced choice", async () => {
  for (const model of ["claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2", "claude-fable-5-1"]) {
    expect((await requestBodyFor(model, { name: "save" }))?.tool_choice).toEqual({ type: "auto" });
    expect((await requestBodyFor(model, "required"))?.tool_choice).toEqual({ type: "auto" });
  }
  for (const model of ["claude-haiku-5-5", "claude-opus-5", "claude-sonnet-4-6"])
    expect((await requestBodyFor(model, { name: "save" }))?.tool_choice).toEqual({ name: "save", type: "tool" });
  expect((await requestBodyFor("claude-sonnet-5-5", "none"))?.tool_choice).toEqual({ type: "none" });
});

test("a refusal ends the stream with a stopped event that says why", async () => {
  const provider = anthropic({
    apiKey: "synthetic-key",
    fetch: async () =>
      sse([
        event("message_start", { message: { id: "m", usage: { input_tokens: 5, output_tokens: 0 } } }),
        event("message_delta", {
          delta: {
            stop_details: { category: "cyber", explanation: "This looks like malware development.", type: "refusal" },
            stop_reason: "refusal",
          },
          usage: { output_tokens: 0 },
        }),
        event("message_stop", {}),
      ]),
  });
  const chunks: AIChunk[] = [];
  for await (const chunk of provider.stream({ messages: [{ content: "x", role: "user" }], model: "claude-sonnet-5-5" }))
    chunks.push(chunk);
  expect(chunks.at(-1)).toMatchObject({
    stopDetails: { category: "cyber", explanation: "This looks like malware development." },
    stopReason: "refusal",
    type: "done",
  });

  const events: Array<{ event: string; data: string }> = [];
  for await (const frame of streamAIToSSE("conversation", "message", {
    contextPolicy: false,
    messages: [{ content: "x", role: "user" }],
    model: "claude-sonnet-5-5",
    provider,
    structuredEvents: true,
  }))
    events.push(frame);
  const stopped = events.find((frame) => frame.event === "stopped");
  expect(JSON.parse(stopped?.data ?? "{}")).toEqual({
    detail: "The model declined this request: This looks like malware development.",
    reason: "refusal",
  });
});

test("an OpenAI refusal reaches the reply as text instead of an empty answer", async () => {
  const { openaiResponses } = await import("../src/ai/providers/openaiResponses");
  const provider = openaiResponses({
    apiKey: "synthetic-key",
    fetch: (async () =>
      new Response(
        [
          "event: response.refusal.delta",
          'data: {"delta":"I can’t help with that."}',
          "",
          "event: response.completed",
          'data: {"response":{"id":"resp-1","usage":{"input_tokens":3,"output_tokens":5}}}',
          "",
        ].join("\n"),
      )) as typeof fetch,
  });
  const chunks: AIChunk[] = [];
  for await (const chunk of provider.stream({ messages: [{ content: "x", role: "user" }], model: "gpt-6.2-sol" }))
    chunks.push(chunk);
  expect(chunks.find((chunk) => chunk.type === "text")).toEqual({ content: "I can’t help with that.", type: "text" });
});

const thinkingFor = async (model: string, effort: "none" | "low") => {
  const bodies: Array<Record<string, unknown>> = [];
  const provider = anthropic({
    apiKey: "synthetic-key",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));

      return sse([
        event("message_start", { message: { id: "m", usage: { input_tokens: 1, output_tokens: 0 } } }),
        event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }),
        event("message_stop", {}),
      ]);
    },
  });
  for await (const _chunk of provider.stream({ messages: [{ content: "Hi", role: "user" }], model, reasoning: { effort }, temperature: 0.2 }));
  const body = bodies[0];

  return { config: body?.output_config, temperature: body?.temperature, thinking: body?.thinking };
};

test("effort none never sends a thinking setting the model refuses", async () => {
  for (const model of ["claude-opus-5-5", "claude-fable-5-2", "claude-fable-5-1", "claude-fable-5"])
    expect(await thinkingFor(model, "none")).toEqual({ config: { effort: "low" }, temperature: undefined, thinking: { type: "adaptive" } });
  expect(await thinkingFor("claude-sonnet-5-5", "none")).toEqual({ config: undefined, temperature: undefined, thinking: { type: "between_tools" } });
  for (const model of ["claude-haiku-5-5", "claude-opus-5", "claude-sonnet-5", "claude-opus-4-8"])
    expect((await thinkingFor(model, "none")).thinking).toEqual({ type: "disabled" });
  expect(await thinkingFor("claude-haiku-4-5", "none")).toEqual({ config: undefined, temperature: 0.2, thinking: { type: "disabled" } });
  expect(await thinkingFor("claude-opus-5-5", "low")).toEqual({ config: { effort: "low" }, temperature: undefined, thinking: { type: "adaptive" } });
});

const maxTokensFor = async (model: string, maxTokens: number, effort?: "none" | "low" | "high") => {
  const bodies: Array<Record<string, unknown>> = [];
  const provider = anthropic({
    apiKey: "synthetic-key",
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));

      return sse([
        event("message_start", { message: { id: "m", usage: { input_tokens: 1, output_tokens: 0 } } }),
        event("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }),
        event("message_stop", {}),
      ]);
    },
  });
  for await (const _chunk of provider.stream({ maxTokens, messages: [{ content: "Hi", role: "user" }], model, ...(effort ? { reasoning: { effort } } : {}) }));

  return bodies[0]?.max_tokens;
};

test("a request that will think gets room for thinking on top of the caller's maxTokens", async () => {
  expect(await maxTokensFor("claude-haiku-5-5", 400)).toBe(400 + 8192);
  expect(await maxTokensFor("claude-opus-5-5", 400)).toBe(400 + 8192);
  expect(await maxTokensFor("claude-sonnet-5-5", 400)).toBe(400 + 16384);
  expect(await maxTokensFor("claude-fable-5-2", 400, "low")).toBe(400 + 2048);
  expect(await maxTokensFor("claude-opus-5-5", 400, "none")).toBe(400 + 2048);
  expect(await maxTokensFor("claude-opus-4-8", 400, "high")).toBe(400 + 16384);
  // Thinking off, or a model that does not think unasked: the caller's limit stands.
  expect(await maxTokensFor("claude-haiku-5-5", 400, "none")).toBe(400);
  expect(await maxTokensFor("claude-sonnet-5-5", 400, "none")).toBe(400);
  expect(await maxTokensFor("claude-opus-4-8", 400)).toBe(400);
  expect(await maxTokensFor("claude-sonnet-4-6", 400)).toBe(400);
  // Never past 128K, never below what was asked.
  expect(await maxTokensFor("claude-opus-5-5", 125_000)).toBe(128_000);
  expect(await maxTokensFor("claude-opus-5-5", 130_000)).toBe(130_000);
});
