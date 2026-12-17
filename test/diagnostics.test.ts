import { test, expect } from "bun:test";
import {
  AIInputError,
  inspectAIReadiness,
  observeAIStream,
  createAIProviderRouter,
} from "../src/ai/index";
const calls: string[] = [];
const provider = {
  stream() {
    throw Error("never generate");
  },
  inputCapacity: {
    async getLimits() {
      return {
        maxInputTokens: 20,
        maxOutputTokens: 8,
        contextWindowTokens: 20,
      };
    },
    async countTokens({ model }: { model: string }) {
      calls.push(model);
      return 12;
    },
  },
};
const params = { model: "PRIVATE_MARKER", maxTokens: 8, messages: [] };
const options = { recovery: { models: ["backup", "backup"] } };
test("checks every approved route once, with independent limits and no generation", async () => {
  calls.length = 0;
  const router = createAIProviderRouter({
    PRIVATE_MARKER: provider,
    backup: provider,
  });
  const report = await inspectAIReadiness(router, params, options);
  expect(report).toMatchObject({ routes: 2, checked: 2, outcome: "ready" });
  expect(calls).toEqual(["PRIVATE_MARKER", "backup"]);
  expect(JSON.stringify(report)).not.toContain("PRIVATE_MARKER");
  const short = {
    ...provider,
    inputCapacity: { ...provider.inputCapacity, countTokens: async () => 13 },
  };
  expect(
    await inspectAIReadiness(
      createAIProviderRouter({ PRIVATE_MARKER: provider, backup: short }),
      params,
      options,
    ),
  ).toMatchObject({ outcome: "capacity", checked: 1 });
  expect(
    await inspectAIReadiness(
      createAIProviderRouter({ PRIVATE_MARKER: provider }),
      params,
      options,
    ),
  ).toMatchObject({ outcome: "unavailable", checked: 1 });
  expect(
    (await inspectAIReadiness(provider, { ...params, maxTokens: 9 })).outcome,
  ).toBe("capacity");
  expect(
    (
      await inspectAIReadiness(provider, params, {
        recovery: { models: Array.from({ length: 16 }, (_, i) => String(i)) },
      })
    ).outcome,
  ).toBe("invalid");
});
test("rejects ambiguous tools and unprepared strict schemas before counting", async () => {
  calls.length = 0;
  const tool = {
    name: "lookup",
    description: "PRIVATE_MARKER",
    input_schema: { type: "object", properties: { id: { type: "string" } } },
  };
  for (const tools of [
    [tool, tool],
    [{ ...tool, strict: true }],
    [{ ...tool, input_schema: { type: "object", required: ["missing"] } }],
  ])
    expect(
      (await inspectAIReadiness(provider, { ...params, tools })).outcome,
    ).toBe("tools");
  expect(
    (
      await inspectAIReadiness(provider, {
        ...params,
        tools: [tool],
        toolChoice: { name: "unknown" },
      })
    ).outcome,
  ).toBe("tools");
  expect(calls).toEqual([]);
  expect(
    (
      await inspectAIReadiness(provider, {
        ...params,
        tools: [
          {
            ...tool,
            strict: true,
            input_schema: { ...tool.input_schema, additionalProperties: false },
          },
        ],
      })
    ).outcome,
  ).toBe("ready");
});
test("bounded cancellation and partial counts", async () => {
  const pending = {
    ...provider,
    inputCapacity: {
      ...provider.inputCapacity,
      countTokens: () => new Promise<number>(() => {}),
    },
  };
  expect(
    (await inspectAIReadiness(pending, params, { timeoutMs: 10 })).outcome,
  ).toBe("timeout");
  const controller = new AbortController();
  const task = inspectAIReadiness(pending, {
    ...params,
    signal: controller.signal,
  });
  controller.abort("PRIVATE_MARKER");
  expect((await task).outcome).toBe("cancelled");
  expect(
    (
      await inspectAIReadiness(
        {
          ...provider,
          inputCapacity: {
            ...provider.inputCapacity,
            countScope: () => "caller-input",
          },
        },
        params,
      )
    ).outcome,
  ).toBe("partial");
});
test("observes a real fallback without replaying or exposing chunks", async () => {
  const reports: unknown[] = [];
  const stream = observeAIStream(
    {
      models: ["PRIVATE_MARKER", "backup"],
      async *stream(model) {
        if (model !== "backup")
          throw new AIInputError("capacity_unavailable", "PRIVATE_MARKER", 429);
        yield { type: "text", content: "PRIVATE_MARKER" } as const;
        yield { type: "done" } as const;
      },
    },
    (r) => {
      reports.push(r);
      throw Error("sink");
    },
  );
  expect((await Array.fromAsync(stream)).length).toBe(2);
  expect(reports[0]).toMatchObject({ outcome: "completed", attempts: 2 });
  expect(JSON.stringify(reports)).not.toContain("PRIVATE_MARKER");
});
test("preserves stream errors after output and detects incomplete consumption", async () => {
  const reports: unknown[] = [];
  const failure = new AIInputError(
    "capacity_unavailable",
    "PRIVATE_MARKER",
    403,
  );
  const stream = () =>
    observeAIStream(
      {
        models: ["a", "b"],
        async *stream() {
          yield { type: "text", content: "PRIVATE_MARKER" } as const;
          throw failure;
        },
      },
      (r) => {
        reports.push(r);
      },
    );
  await expect(Array.fromAsync(stream())).rejects.toBe(failure);
  for await (const _chunk of stream()) break;
  expect(reports[0]).toMatchObject({ outcome: "rejected", attempts: 1 });
  expect(reports[1]).toMatchObject({ outcome: "incomplete", attempts: 1 });
  expect(JSON.stringify(reports)).not.toContain("PRIVATE_MARKER");
});
