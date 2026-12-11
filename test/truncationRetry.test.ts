import { testInputCapacity } from "./contextFixture";
import { expect, test } from "bun:test";
import { generateAI, generateObjectAI } from "../src/ai/generateAI";
import type { AIChunk, AIProviderConfig } from "../types/ai";

// Each call answers at its max_tokens until the limit reaches `fitsAt`, then
// finishes; it records every limit it was given.
const cutOffUntil = (fitsAt: number) => {
  const limits: Array<number | undefined> = [];
  const provider: AIProviderConfig = {
    inputCapacity: testInputCapacity,
    stream: (params) =>
      (async function* () {
        limits.push(params.maxTokens);
        const fits = (params.maxTokens ?? Infinity) >= fitsAt;
        yield fits
          ? ({ id: `t${limits.length}`, input: { name: "Ada" }, name: "respond", type: "tool_use" } as AIChunk)
          : ({ content: "partial", type: "text" } as AIChunk);
        yield { stopReason: fits ? "tool_use" : "max_tokens", type: "done", usage: { inputTokens: 10, outputTokens: params.maxTokens ?? 1 } } as AIChunk;
      })(),
  };

  return { limits, provider };
};

const messages = [{ content: "Hi", role: "user" as const }];

test("an answer cut off at its limit runs again with more room instead of failing", async () => {
  const { limits, provider } = cutOffUntil(300);
  const result = await generateObjectAI({ maxTokens: 100, messages, model: "m", provider, schema: { type: "object" } });
  expect(result.object).toEqual({ name: "Ada" });
  expect(limits).toEqual([100, 200, 400]);
  // Usage covers every attempt, so metering bills what really ran.
  expect(result.usage?.outputTokens).toBe(100 + 200 + 400);
});

test("retries stop at the ceiling, four times the limit by default", async () => {
  const { limits, provider } = cutOffUntil(10_000);
  const result = await generateAI({ maxTokens: 100, messages, model: "m", provider });
  expect(limits).toEqual([100, 200, 400]);
  expect(result.stopReason).toBe("max_tokens");
  const capped = cutOffUntil(10_000);
  await generateAI({ maxTokens: 100, maxTokensCeiling: 250, messages, model: "m", provider: capped.provider });
  expect(capped.limits).toEqual([100, 200, 250]);
});

test("a ceiling equal to the limit, or no limit at all, never retries", async () => {
  const off = cutOffUntil(10_000);
  await generateAI({ maxTokens: 100, maxTokensCeiling: 100, messages, model: "m", provider: off.provider });
  expect(off.limits).toEqual([100]);
  const unset = cutOffUntil(10_000);
  await generateAI({ messages, model: "m", provider: unset.provider });
  expect(unset.limits).toEqual([undefined]);
  const done = cutOffUntil(0);
  expect((await generateAI({ maxTokens: 100, messages, model: "m", provider: done.provider })).stopReason).toBe("tool_use");
  expect(done.limits).toEqual([100]);
});
