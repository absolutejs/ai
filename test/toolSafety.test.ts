import { test, expect } from "bun:test";
import { testInputCapacity } from "./contextFixture";
import { streamAIWithTools } from "../src/ai/streamAIWithTools";
import { generateAIWithTools } from "../src/ai/generateAI";
import { streamAIToSSE } from "../src/ai/streamAIToSSE";
import { streamAI } from "../src/ai/streamAI";
import { resolveRenderers } from "../src/ai/htmxRenderers";
import { providerReader } from "../src/ai/providerBody";
import { ProviderError } from "../src/ai/errors/providerError";
import type { AIChunk, AIProviderConfig } from "../types/ai";
for (const api of ["generate", "stream", "sse", "socket"])
  for (const mode of [
    "duplicate",
    "conflict",
    "leak",
    "incomplete",
    "unclassified",
  ]) {
    test(api + " tool " + mode, async () => {
      let turns = 0,
        executed = 0,
        leaked = false;
      const provider: AIProviderConfig = {
        inputCapacity: testInputCapacity,
        async *stream(p): AsyncGenerator<AIChunk> {
          leaked ||= JSON.stringify(p).includes("PRIVATE_SENTINEL");
          if (!turns++) {
            yield {
              id: "call",
              name: "read",
              input: { n: 1 },
              type: "tool_use",
            };
            yield {
              id: "call",
              name: "read",
              input: { n: mode === "conflict" ? 2 : 1 },
              type: "tool_use",
            };
          }
          if (mode !== "incomplete")
            yield { type: "done", usage: { inputTokens: 1, outputTokens: 2 } };
        },
      };
      const opts = {
        provider,
        model: "fixture",
        messages: [{ role: "user" as const, content: "test" }],
        tools: {
          read: {
            description: "read",
            input: { type: "object" },
            execution: "read-only" as const,
            handler: async () => {
              executed++;
              if (mode === "leak") throw Error("PRIVATE_SENTINEL");
              return "ok";
            },
          },
        },
      };
      if (mode === "unclassified")
        Reflect.deleteProperty(opts.tools.read, "execution");
      const run = async () => {
        if (api === "generate") await generateAIWithTools(opts);
        if (api === "stream")
          for await (const event of streamAIWithTools(opts))
            expect(JSON.stringify(event)).not.toContain("PRIVATE_SENTINEL");
        if (api === "sse")
          for await (const event of streamAIToSSE(
            "c",
            "m",
            opts,
            resolveRenderers(),
          ))
            expect(JSON.stringify(event)).not.toContain("PRIVATE_SENTINEL");
        if (api === "socket")
          await streamAI(
            {
              send(value) {
                expect(JSON.stringify(value)).not.toContain("PRIVATE_SENTINEL");
              },
            } as any,
            "c",
            "m",
            opts,
          );
      };
      if (
        (api === "stream" || api === "generate") &&
        ["unclassified", "conflict", "incomplete"].includes(mode)
      )
        await expect(run()).rejects.toThrow();
      else await run();
      expect(executed).toBe(mode === "duplicate" || mode === "leak" ? 1 : 0);
      expect(leaked).toBe(false);
    });
  }
test("abort after tool_start blocks the handler", async () => {
  const c = new AbortController();
  let calls = 0;
  const provider: AIProviderConfig = {
    inputCapacity: testInputCapacity,
    async *stream() {
      yield { id: "c", name: "run", input: {}, type: "tool_use" };
      yield { type: "done" };
    },
  };
  const run = async () => {
    for await (const e of streamAIWithTools({
      messages: [],
      model: "x",
      provider,
      signal: c.signal,
      tools: {
        run: {
          description: "x",
          input: {},
          execution: "read-only",
          handler() {
            calls++;
            return "ok";
          },
        },
      },
    }))
      if (e.type === "tool_start") c.abort();
  };
  await expect(run()).rejects.toThrow();
  expect(calls).toBe(0);
});
test("cancel blocked reads and reject oversized records", async () => {
  for (const oversized of [true, false]) {
    let cancels = 0;
    const c = new AbortController();
    const reader = providerReader(
      new ReadableStream({
        start(r) {
          if (oversized) r.enqueue(new Uint8Array(4194305).fill(65));
        },
        cancel() {
          cancels++;
        },
      }),
      c.signal,
    );
    const read = reader.read();
    if (!oversized) c.abort();
    await expect(read).rejects.toThrow();
    reader.releaseLock();
    expect(cancels).toBe(1);
  }
  const err = ProviderError.fromResponse(
    "openai",
    429,
    JSON.stringify({ error: { message: "PRIVATE", type: "PRIVATE" } }),
  );
  expect(err.message + JSON.stringify(err)).not.toContain("PRIVATE");
});

test("returning during an SSE heartbeat aborts a pending upstream read", async () => {
  let aborted = false;
  const provider: AIProviderConfig = {
    inputCapacity: testInputCapacity,
    async *stream({ signal }) {
      await new Promise<void>((resolve) =>
        signal!.addEventListener(
          "abort",
          () => {
            aborted = true;
            resolve();
          },
          { once: true },
        ),
      );
      yield { type: "done" };
    },
  };
  for await (const frame of streamAIToSSE(
    "c",
    "m",
    {
      model: "fixture",
      messages: [{ role: "user", content: "hello" }],
      provider,
      heartbeatMs: 5,
    },
    resolveRenderers(),
  )) {
    if (frame.event === "ping") break;
  }
  expect(aborted).toBe(true);
});

for (const conflict of ["business", "grant", "denied"])
  test(
    "reject a " + conflict + " conflict before executing any tool",
    async () => {
      let handlers = 0;
      const provider: AIProviderConfig = {
        inputCapacity: testInputCapacity,
        async *stream() {
          for (const id of ["a", "b"])
            yield { type: "tool_use", id, name: "write", input: { id } };
          yield { type: "done" };
        },
      };
      const job = generateAIWithTools({
        messages: [],
        model: "fixture",
        provider,
        tools: {
          write: {
            execution: "side-effect",
            description: "submit",
            input: {},
            async authorize({ callId }) {
              if (callId === "b" && conflict === "denied")
                throw Error("PRIVATE");
              return {
                tenant: "t",
                account: "a",
                businessKey: conflict === "business" ? "same" : callId,
                authorizationId: conflict === "grant" ? "same" : callId,
                expiresAt: Date.now() + 10000,
              };
            },
            ledger: {
              durable: true,
              async execute(_, run) {
                return run("key");
              },
            },
            handler() {
              handlers++;
              return "ok";
            },
          },
        },
      });
      await expect(job).rejects.toThrow(
        conflict === "denied"
          ? "Tool authorization denied"
          : "Conflicting tool",
      );
      expect(handlers).toBe(0);
    },
  );
