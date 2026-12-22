import { testInputCapacity } from "./contextFixture";
import { afterEach, describe, expect, test } from "bun:test";
import { anthropic } from "../src/ai/providers/anthropic";
import { resolveRenderers } from "../src/ai/htmxRenderers";
import { streamAIToSSE } from "../src/ai/streamAIToSSE";
import type {
  AIChunk,
  AIProviderConfig,
  AIProviderMessage,
  AIProviderStreamParams,
  AIUsage,
} from "../types/ai";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

const sseBody = (events: string) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(events));
      controller.close();
    },
  });

// Minimal valid stream the parser accepts and closes cleanly.
const DONE_SSE = [
  `event: message_start\ndata: ${JSON.stringify({
    message: { usage: { input_tokens: 1, output_tokens: 0 } },
    type: "message_start",
  })}\n\n`,
  `event: message_delta\ndata: ${JSON.stringify({
    delta: { stop_reason: "end_turn" },
    type: "message_delta",
    usage: { output_tokens: 1 },
  })}\n\n`,
  `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
].join("");

const drain = async (iter: AsyncIterable<AIChunk>) => {
  for await (const _chunk of iter) void _chunk;
};

// Capture the request body the provider sends, returning a clean done stream.
const captureBody = () => {
  const captured: { body?: Record<string, unknown> } = {};
  globalThis.fetch = (async (_url: string, init: { body: string }) => {
    captured.body = JSON.parse(init.body);

    return { body: sseBody(DONE_SSE), ok: true, status: 200 } as Response;
  }) as unknown as typeof fetch;

  return captured;
};

const cacheParams = {
  messages: [
    { content: "first", role: "user" },
    { content: "reply", role: "assistant" },
    { content: "second", role: "user" },
  ],
  model: "claude-sonnet-4-6",
  systemPrompt: "You are a helpful assistant.",
  tools: [
    { description: "tool a", input_schema: { type: "object" }, name: "a" },
    { description: "tool b", input_schema: { type: "object" }, name: "b" },
  ],
} as AIProviderStreamParams;

describe("Fix 1: prompt caching breakpoints", () => {
  test("default-on caches tools, system, and the rolling message prefix", async () => {
    const captured = captureBody();
    await drain(
      anthropic({ apiKey: "test", baseUrl: "http://localhost" }).stream(
        cacheParams,
      ),
    );

    const body = captured.body!;
    const tools = body.tools as Array<Record<string, unknown>>;
    const system = body.system as Array<Record<string, unknown>>;
    const messages = body.messages as Array<{
      content: Array<Record<string, unknown>> | string;
    }>;

    // Tools: only the LAST tool carries the breakpoint.
    expect(tools[tools.length - 1]!.cache_control).toEqual({
      type: "ephemeral",
    });
    expect(tools[0]!.cache_control).toBeUndefined();

    // System: block-array form with a breakpoint.
    expect(Array.isArray(system)).toBe(true);
    expect(system[0]!.cache_control).toEqual({ type: "ephemeral" });

    // Rolling prefix: last message's final content block is tagged (string
    // content collapses to a single cached text block).
    const last = messages[messages.length - 1]!;
    expect(Array.isArray(last.content)).toBe(true);
    const blocks = last.content as Array<Record<string, unknown>>;
    expect(blocks[blocks.length - 1]!.cache_control).toEqual({
      type: "ephemeral",
    });

    // The previous turn's user message keeps its breakpoint too, so the next
    // request matches the cached prefix by position.
    const first = messages[0]!;
    expect(Array.isArray(first.content)).toBe(true);
    const firstBlocks = first.content as Array<Record<string, unknown>>;
    expect(firstBlocks[firstBlocks.length - 1]!.cache_control).toEqual({
      type: "ephemeral",
    });

    // Breakpoint budget stays within Anthropic's max of 4.
    const breakpoints =
      JSON.stringify(body).split('"cache_control"').length - 1;
    expect(breakpoints).toBe(4);
  });

  test("an agent loop keeps the previous request's breakpoint in place", async () => {
    const captured = captureBody();
    const toolUse = (id: string) => ({
      content: [{ id, input: {}, name: "a", type: "tool_use" }],
      role: "assistant",
    });
    const toolResult = (id: string) => ({
      content: [{ content: "ok", tool_use_id: id, type: "tool_result" }],
      role: "user",
    });
    await drain(
      anthropic({ apiKey: "test", baseUrl: "http://localhost" }).stream({
        ...cacheParams,
        messages: [
          { content: "build it", role: "user" },
          toolUse("t1"),
          toolResult("t1"),
          toolUse("t2"),
          toolResult("t2"),
        ],
      } as AIProviderStreamParams),
    );

    const messages = captured.body!.messages as Array<{
      content: Array<Record<string, unknown>> | string;
    }>;
    const marked = messages.map(
      (message) =>
        Array.isArray(message.content) &&
        message.content.some((block) => block.cache_control !== undefined),
    );
    // The new tool result, and the one the previous request ended on.
    expect(marked).toEqual([false, false, true, false, true]);
    const breakpoints =
      JSON.stringify(captured.body).split('"cache_control"').length - 1;
    expect(breakpoints).toBeLessThanOrEqual(4);
  });

  test("promptCaching: false emits no breakpoints", async () => {
    const captured = captureBody();
    await drain(
      anthropic({
        apiKey: "test",
        baseUrl: "http://localhost",
        promptCaching: false,
      }).stream(cacheParams),
    );

    const body = captured.body!;
    expect(typeof body.system).toBe("string");
    expect(JSON.stringify(body).includes("cache_control")).toBe(false);
  });

  test("single-message turn gets no rolling breakpoint", async () => {
    const captured = captureBody();
    await drain(
      anthropic({ apiKey: "test", baseUrl: "http://localhost" }).stream({
        messages: [{ content: "only", role: "user" }],
        model: "claude-sonnet-4-6",
      } as AIProviderStreamParams),
    );

    const messages = captured.body!.messages as Array<{ content: unknown }>;
    // No tools/system here, and the lone message stays an untagged string.
    expect(messages[0]!.content).toBe("only");
  });

  test("per-call promptCaching: false overrides a default-on provider", async () => {
    const captured = captureBody();
    // Provider default is on (omitted = true); the per-call flag opts THIS call
    // out — e.g. a known one-shot avoiding the 1.25x cache-write tax.
    await drain(
      anthropic({ apiKey: "test", baseUrl: "http://localhost" }).stream({
        ...cacheParams,
        promptCaching: false,
      }),
    );

    const body = captured.body!;
    expect(typeof body.system).toBe("string");
    expect(JSON.stringify(body).includes("cache_control")).toBe(false);
  });

  test("per-call cacheSystemPrompt: false drops only the system breakpoint", async () => {
    const captured = captureBody();
    await drain(
      anthropic({ apiKey: "test", baseUrl: "http://localhost" }).stream({
        ...cacheParams,
        cacheSystemPrompt: false,
      }),
    );

    const body = captured.body!;
    // System falls back to a bare string (uncached)...
    expect(typeof body.system).toBe("string");
    // ...but tools + the rolling message prefix are still cached.
    const tools = body.tools as Array<{ cache_control?: unknown }>;
    expect(tools[tools.length - 1]!.cache_control).toEqual({
      type: "ephemeral",
    });
    const messages = body.messages as Array<{
      content: Array<{ cache_control?: unknown }>;
    }>;
    const blocks = messages[messages.length - 1]!.content;
    expect(blocks[blocks.length - 1]!.cache_control).toEqual({
      type: "ephemeral",
    });
  });

  test("per-call promptCaching: true forces caching on a default-off provider", async () => {
    const captured = captureBody();
    await drain(
      anthropic({
        apiKey: "test",
        baseUrl: "http://localhost",
        promptCaching: false,
      }).stream({ ...cacheParams, promptCaching: true }),
    );

    const body = captured.body!;
    expect(Array.isArray(body.system)).toBe(true);
    expect(JSON.stringify(body).includes("cache_control")).toBe(true);
  });
});

// --- Chunk-level fake providers for the streamTurns fixes ---

const doneProvider = (usage: AIUsage, text = "ok"): AIProviderConfig => ({
  inputCapacity: testInputCapacity,
  stream: () =>
    (async function* () {
      yield { content: text, type: "text" } as AIChunk;
      yield { type: "done", usage } as AIChunk;
    })(),
});

describe("Fix 2: onTurn observability", () => {
  test("fires once per turn with that turn's usage", async () => {
    const calls: Array<{ turn: number; usage?: AIUsage }> = [];
    const renderers = resolveRenderers();
    for await (const _evt of streamAIToSSE(
      "c",
      "m",
      {
        model: "claude-sonnet-4-6",
        onTurn: (turn, usage) => calls.push({ turn, usage }),
        provider: doneProvider({ inputTokens: 5, outputTokens: 7 }),
      },
      renderers,
    )) {
      void _evt;
    }

    expect(calls).toHaveLength(1);
    expect(calls[0]!.turn).toBe(0);
    expect(calls[0]!.usage?.outputTokens).toBe(7);
  });

  test("carries each turn's own text, interleaved before that turn's tools", async () => {
    // Turn 0: text "alpha" + a tool call; turn 1: text "omega" and done.
    let call = 0;
    const provider: AIProviderConfig = {
      inputCapacity: testInputCapacity,
      stream: () => {
        const turn = call++;

        return (async function* () {
          if (turn === 0) {
            yield { content: "alpha", type: "text" } as AIChunk;
            yield {
              id: "toolu_1",
              input: { which: "first" },
              name: "probe",
              type: "tool_use",
            } as AIChunk;
            yield {
              type: "done",
              usage: { inputTokens: 1, outputTokens: 1 },
            } as AIChunk;

            return;
          }

          yield { content: "omega", type: "text" } as AIChunk;
          yield {
            type: "done",
            usage: { inputTokens: 1, outputTokens: 1 },
          } as AIChunk;
        })();
      },
    };

    const transcript: Array<{ kind: "text" | "tool"; value: string }> = [];
    for await (const _evt of streamAIToSSE(
      "c",
      "m",
      {
        model: "claude-sonnet-4-6",
        onToolUse: (name) => transcript.push({ kind: "tool", value: name }),
        onTurn: (_turn, _usage, turnText) =>
          transcript.push({ kind: "text", value: turnText ?? "" }),
        provider,
        tools: {
          probe: {
            description: "probe",
            execution: "read-only" as const,
            handler: () => "probed",
            input: { type: "object" },
          },
        },
      },
      resolveRenderers(),
    )) {
      void _evt;
    }

    // True stream order: turn 0's text, then its tool, then turn 1's text.
    expect(transcript).toEqual([
      { kind: "text", value: "alpha" },
      { kind: "tool", value: "probe" },
      { kind: "text", value: "omega" },
    ]);
  });
});

const collect = async (provider: AIProviderConfig, extra = {}) => {
  const renderers = resolveRenderers();
  const events: Array<{ data: string; event: string }> = [];
  for await (const evt of streamAIToSSE(
    "c",
    "m",
    { model: "claude-sonnet-4-6", provider, ...extra },
    renderers,
  )) {
    events.push(evt);
  }

  return events;
};

describe("Fix 3: spend & wall-clock ceilings", () => {
  test("onFinish reports aggregate usage on a token-budget stop", async () => {
    const finishes: Array<
      Parameters<
        NonNullable<import("../types/ai").StreamAIOptions["onFinish"]>
      >[0]
    > = [];
    await collect(doneProvider({ inputTokens: 600, outputTokens: 600 }), {
      maxTotalTokens: 1000,
      onFinish: (finish) => finishes.push(finish),
    });

    expect(finishes).toHaveLength(1);
    expect(finishes[0]).toMatchObject({
      reason: "max_total_tokens",
      turns: 1,
      usage: { inputTokens: 600, outputTokens: 600 },
    });
  });

  test("onFinish aggregates every agentic turn", async () => {
    const finishes: Array<
      Parameters<
        NonNullable<import("../types/ai").StreamAIOptions["onFinish"]>
      >[0]
    > = [];
    let call = 0;
    const provider: AIProviderConfig = {
      inputCapacity: testInputCapacity,
      stream: () =>
        (async function* () {
          if (call++ === 0) {
            yield {
              id: "toolu_1",
              input: {},
              name: "probe",
              type: "tool_use",
            } as AIChunk;
          } else {
            yield { content: "done", type: "text" } as AIChunk;
          }
          yield {
            type: "done",
            usage: { inputTokens: 1, outputTokens: 1 },
          } as AIChunk;
        })(),
    };
    await collect(provider, {
      onFinish: (finish) => finishes.push(finish),
      tools: {
        probe: {
          description: "probe",
          execution: "read-only" as const,
          handler: () => "ok",
          input: { type: "object" },
        },
      },
    });

    expect(finishes).toHaveLength(1);
    expect(finishes[0]).toMatchObject({
      reason: "complete",
      turns: 2,
      usage: { inputTokens: 2, outputTokens: 2 },
    });
  });

  test("maxTotalTokens aborts with a status event", async () => {
    const events = await collect(
      doneProvider({ inputTokens: 600, outputTokens: 600 }),
      { maxTotalTokens: 1000 },
    );

    const status = events.filter((e) => e.event === "status");
    expect(status).toHaveLength(1);
    expect(status[0]!.data).toContain("token budget reached");
    expect(status[0]!.data).toContain("1200/1000");
  });

  test("maxDurationMs aborts with a status event", async () => {
    const slowProvider: AIProviderConfig = {
      inputCapacity: testInputCapacity,
      stream: () =>
        (async function* () {
          await new Promise((r) => setTimeout(r, 5));
          yield { content: "ok", type: "text" } as AIChunk;
          yield {
            type: "done",
            usage: { inputTokens: 1, outputTokens: 1 },
          } as AIChunk;
        })(),
    };

    const events = await collect(slowProvider, { maxDurationMs: 1 });
    const status = events.filter((e) => e.event === "status");
    expect(status).toHaveLength(1);
    expect(status[0]!.data).toContain("time budget reached");
  });

  test("both unset preserves normal completion", async () => {
    const events = await collect(
      doneProvider({ inputTokens: 5, outputTokens: 5 }),
    );
    expect(
      events.some(
        (e) =>
          e.data.includes("token budget reached") ||
          e.data.includes("time budget reached"),
      ),
    ).toBe(false);
  });
});

describe("Fix 4: tool-result size guard", () => {
  const bigBlob = "X".repeat(5000);

  // Two-turn provider that snapshots the messages it receives each turn.
  const recordingProvider = (snapshots: AIProviderMessage[][]) => {
    let call = 0;

    return {
      inputCapacity: testInputCapacity,
      stream: (params: AIProviderStreamParams) => {
        snapshots.push(JSON.parse(JSON.stringify(params.messages)));
        const turn = call++;

        return (async function* () {
          if (turn === 0) {
            yield {
              id: "toolu_1",
              input: {},
              name: "big",
              type: "tool_use",
            } as AIChunk;
            yield {
              type: "done",
              usage: { inputTokens: 5, outputTokens: 5 },
            } as AIChunk;

            return;
          }

          yield { content: "finished", type: "text" } as AIChunk;
          yield {
            type: "done",
            usage: { inputTokens: 5, outputTokens: 5 },
          } as AIChunk;
        })();
      },
    } as AIProviderConfig;
  };

  const findToolResult = (messages: AIProviderMessage[]) => {
    for (const msg of messages) {
      if (typeof msg.content === "string") continue;
      for (const block of msg.content) {
        if ((block as { type?: string }).type === "tool_result") {
          return (block as { content: string }).content;
        }
      }
    }

    return undefined;
  };

  const tools = {
    big: {
      description: "returns a big blob",
      execution: "read-only" as const,
      handler: () => bigBlob,
      input: { type: "object" },
    },
  };

  test("clips the result fed back into the message array", async () => {
    const snapshots: AIProviderMessage[][] = [];
    for await (const _e of streamAIToSSE(
      "c",
      "m",
      {
        maxToolResultChars: 100,
        model: "claude-sonnet-4-6",
        provider: recordingProvider(snapshots),
        tools,
      },
      resolveRenderers(),
    )) {
      void _e;
    }

    // Turn 2's messages carry the truncated tool_result.
    const clipped = findToolResult(snapshots[1]!);
    expect(clipped).toBeDefined();
    expect(clipped!).toContain("<result truncated to 100 chars;");
    expect(clipped!).toContain("4900 omitted");
    expect(clipped!.length).toBeLessThan(bigBlob.length);
  });

  test("unset = no truncation", async () => {
    const snapshots: AIProviderMessage[][] = [];
    for await (const _e of streamAIToSSE(
      "c",
      "m",
      {
        model: "claude-sonnet-4-6",
        provider: recordingProvider(snapshots),
        tools,
      },
      resolveRenderers(),
    )) {
      void _e;
    }

    expect(findToolResult(snapshots[1]!)).toBe(bigBlob);
  });
});

test("SSE can reread a file after a mutation instead of silently completing", async () => {
  const executed: string[] = [];
  let turn = 0;
  const names = ["read_source", "write_source", "read_source"];
  const provider: AIProviderConfig = {
    inputCapacity: testInputCapacity,
    stream: async function* () {
      const name = names[turn++];
      if (name)
        yield {
          type: "tool_use",
          id: `call-${turn}`,
          name,
          input: { file: "Home.tsx" },
        };
      else yield { type: "text", content: "Verified and ready." };
      yield { type: "done", usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
  const events = await collect(provider, {
    structuredEvents: true,
    tools: Object.fromEntries(
      names.map((name) => [
        name,
        {
          description: name,
          input: { type: "object" },
          execution: "read-only" as const,
          handler: () => {
            executed.push(name);
            return "ok";
          },
        },
      ]),
    ),
  });
  expect(executed).toEqual(names);
  expect(
    events.some((event) => event.data.includes("Verified and ready.")),
  ).toBe(true);
});

test("repeated SSE calls remain bounded by maxTurns and emit stopped", async () => {
  let calls = 0;
  const provider: AIProviderConfig = {
    inputCapacity: testInputCapacity,
    stream: async function* () {
      yield { type: "tool_use", id: `call-${calls}`, name: "check", input: {} };
      yield { type: "done", usage: { inputTokens: 1, outputTokens: 1 } };
    },
  };
  const events = await collect(provider, {
    maxTurns: 2,
    structuredEvents: true,
    tools: {
      check: {
        description: "check",
        input: { type: "object" },
        execution: "read-only" as const,
        handler: () => {
          calls++;
          return "pending";
        },
      },
    },
  });
  expect(calls).toBe(3); // Initial response plus two follow-up turns.
  expect(events.some((event) => event.event === "stopped")).toBe(true);
  expect(events.some((event) => event.event === "complete")).toBe(false);
});
