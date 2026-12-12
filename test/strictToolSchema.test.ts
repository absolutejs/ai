import { describe, expect, test } from "bun:test";
import { generateObjectAI } from "../src/ai/generateAI";
import { anthropic } from "../src/ai/providers/anthropic";
import { strictToolSchema } from "../src/ai/strictToolSchema";
import type { AIChunk, AIProviderConfig, AIProviderStreamParams } from "../types/ai";
import { testInputCapacity } from "./contextFixture";

const listSchema: Record<string, unknown> = {
  properties: {
    suggestions: {
      items: {
        properties: {
          name: { minLength: 1, type: "string" },
          reasoning: {
            properties: { why: { maxLength: 400, type: "string" } },
            required: ["why"],
            type: "object",
          },
          score: { maximum: 1, minimum: 0, type: "number" },
          site: { format: "uri", type: "string" },
          tag: { format: "made-up", pattern: "^[a-z]+$", type: "string" },
        },
        required: ["name"],
        type: "object",
      },
      maxItems: 20,
      type: "array",
    },
  },
  required: ["suggestions"],
  type: "object",
};

describe("strictToolSchema", () => {
  test("removes limits strict mode rejects and closes every object", () => {
    expect(strictToolSchema(listSchema)).toEqual({
      additionalProperties: false,
      properties: {
        suggestions: {
          items: {
            additionalProperties: false,
            properties: {
              name: { type: "string" },
              reasoning: {
                additionalProperties: false,
                properties: { why: { type: "string" } },
                required: ["why"],
                type: "object",
              },
              score: { type: "number" },
              site: { format: "uri", type: "string" },
              tag: { type: "string" },
            },
            required: ["name"],
            type: "object",
          },
          type: "array",
        },
      },
      required: ["suggestions"],
      type: "object",
    });
  });

  test("leaves the caller's schema untouched", () => {
    const before = JSON.stringify(listSchema);
    strictToolSchema(listSchema);
    expect(JSON.stringify(listSchema)).toBe(before);
  });

  test("refuses objects strict mode can only express by changing what they accept", () => {
    expect(() => strictToolSchema({
      properties: { links: { items: { type: "object" }, type: "array" } },
      type: "object",
    })).toThrow("schema.properties.links.items lists no properties");
    expect(() => strictToolSchema({
      additionalProperties: { type: "string" },
      properties: {},
      type: "object",
    })).toThrow("allows additional properties");
  });
});

const capturingProvider = (input: unknown) => {
  const seen: AIProviderStreamParams[] = [];
  const provider: AIProviderConfig = {
    inputCapacity: testInputCapacity,
    stream: (params) => {
      seen.push(params);

      return (async function* () {
        const call: AIChunk = { id: "t1", input, name: "respond", type: "tool_use" };
        yield call;
        const done: AIChunk = { type: "done", usage: { inputTokens: 1, outputTokens: 1 } };
        yield done;
      })();
    },
  };

  return { provider, seen };
};

describe("generateObjectAI strict", () => {
  test("sends a strict tool with the strict-compatible schema", async () => {
    const { provider, seen } = capturingProvider({ suggestions: [] });
    await generateObjectAI({ messages: [], model: "test", provider, schema: listSchema, strict: true, toolName: "respond" });
    expect(seen[0]?.tools?.[0]?.strict).toBe(true);
    expect(seen[0]?.tools?.[0]?.input_schema).toEqual(strictToolSchema(listSchema));
  });

  test("without strict, the tool and schema are sent as before", async () => {
    const { provider, seen } = capturingProvider({ suggestions: [] });
    await generateObjectAI({ messages: [], model: "test", provider, schema: listSchema, toolName: "respond" });
    expect(seen[0]?.tools?.[0]?.strict).toBeUndefined();
    expect(seen[0]?.tools?.[0]?.input_schema).toEqual(listSchema);
  });

  test("the Anthropic request carries strict on the tool", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const provider = anthropic({
      apiKey: "test",
      fetch: Object.assign(async (_input: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));

        return new Response("", { status: 500 });
      }, { preconnect: fetch.preconnect }),
    });
    const stream = provider.stream({
      messages: [{ content: "Go", role: "user" }],
      model: "claude-haiku-4-5",
      tools: [{ description: "Answer", input_schema: strictToolSchema(listSchema), name: "respond", strict: true }],
    });
    await (async () => {
      for await (const chunk of stream) void chunk;
    })().catch(() => undefined);
    const tools = bodies[0]?.tools;
    expect(Array.isArray(tools) ? tools[0] : undefined).toMatchObject({ name: "respond", strict: true });
  });
});
