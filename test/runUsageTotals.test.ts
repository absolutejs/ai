import { testInputCapacity } from "./contextFixture";
import { expect, test } from "bun:test";
import { resolveRenderers } from "../src/ai/htmxRenderers";
import { streamAI } from "../src/ai/streamAI";
import { streamAIToSSE } from "../src/ai/streamAIToSSE";
import type { AIChunk, AIProviderConfig, AIUsage } from "../types/ai";

/* A run's completion reports the whole run: every turn of the tool loop,
 * cache reads included, not only the last turn (which showed "2 in" for a
 * run that read thousands of cached tokens). */
const TURNS: AIUsage[] = [
  { cacheReadInputTokens: 4000, inputTokens: 3, outputTokens: 120 },
  { cacheReadInputTokens: 4100, inputTokens: 2, outputTokens: 40 },
];
const RUN_TOTAL: AIUsage = {
  cacheReadInputTokens: 8100,
  inputTokens: 5,
  outputTokens: 160,
};

const twoTurnProvider = (): AIProviderConfig => {
  let call = 0;

  return {
    inputCapacity: testInputCapacity,
    stream: () =>
      (async function* () {
        const turn = call++;
        if (turn === 0)
          yield {
            id: "toolu_1",
            input: {},
            name: "probe",
            type: "tool_use",
          } as AIChunk;
        else yield { content: "done", type: "text" } as AIChunk;
        yield { type: "done", usage: TURNS[turn] } as AIChunk;
      })(),
  };
};

const tools = {
  probe: {
    description: "probe",
    execution: "read-only" as const,
    handler: () => "ok",
    input: { type: "object" },
  },
};

test("the SSE completion and onComplete carry the whole run's usage", async () => {
  const completed: (AIUsage | undefined)[] = [];
  let frame: { usage?: AIUsage } | undefined;
  for await (const event of streamAIToSSE(
    "c",
    "m",
    {
      model: "claude-sonnet-4-6",
      onComplete: (_text, usage) => completed.push(usage),
      provider: twoTurnProvider(),
      structuredEvents: true,
      tools,
    },
    resolveRenderers(),
  ))
    if (event.event === "complete") frame = JSON.parse(event.data);

  expect(frame?.usage).toEqual(RUN_TOTAL);
  expect(completed).toEqual([RUN_TOTAL]);
});

test("the websocket completion and onComplete carry the whole run's usage", async () => {
  const sent: { type?: string; usage?: AIUsage }[] = [];
  const completed: (AIUsage | undefined)[] = [];
  await streamAI(
    { readyState: 1, send: (value) => void sent.push(JSON.parse(value)) },
    "c",
    "m",
    {
      model: "claude-sonnet-4-6",
      onComplete: (_text, usage) => completed.push(usage),
      provider: twoTurnProvider(),
      tools,
    },
  );

  expect(sent.find((message) => message.type === "complete")?.usage).toEqual(
    RUN_TOTAL,
  );
  expect(completed).toEqual([RUN_TOTAL]);
});

test("a single turn reports exactly what the provider sent", async () => {
  let frame: { usage?: AIUsage } | undefined;
  const provider: AIProviderConfig = {
    inputCapacity: testInputCapacity,
    stream: () =>
      (async function* () {
        yield { content: "ok", type: "text" } as AIChunk;
        yield {
          type: "done",
          usage: { inputTokens: 5, outputTokens: 7 },
        } as AIChunk;
      })(),
  };
  for await (const event of streamAIToSSE(
    "c",
    "m",
    { model: "claude-sonnet-4-6", provider, structuredEvents: true },
    resolveRenderers(),
  ))
    if (event.event === "complete") frame = JSON.parse(event.data);

  expect(frame?.usage).toEqual({ inputTokens: 5, outputTokens: 7 });
});
