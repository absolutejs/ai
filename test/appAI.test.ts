import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { SQL } from "bun";
import { AppAILimitError, createAppAI } from "../src/ai/app";
import { ProviderError } from "../src/ai/errors/providerError";
import type { AIProviderConfig } from "../types/ai";

const adminUrl = process.env.AI_TEST_POSTGRES;
const live = test.if(Boolean(adminUrl));
const admin = adminUrl ? new SQL(adminUrl, { max: 1 }) : null;
/* A published app's user in a shared database: one schema of its own, and no
 * right to create another. */
const tenant = `tenant_${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
const tenantUrl = () => {
  if (!adminUrl) return undefined;
  const parsed = new URL(adminUrl);
  parsed.username = tenant;
  parsed.password = "test";

  return parsed.href;
};
const url = tenantUrl();
const sql = url ? new SQL(url) : null;

beforeAll(async () => {
  await admin
    ?.unsafe(
      `CREATE ROLE ${tenant} LOGIN PASSWORD 'test'; ALTER ROLE ${tenant} SET search_path TO ${tenant};`,
    )
    .simple();
});
beforeEach(async () => {
  await admin
    ?.unsafe(
      `DROP SCHEMA IF EXISTS ${tenant} CASCADE; CREATE SCHEMA ${tenant} AUTHORIZATION ${tenant};`,
    )
    .simple();
});
afterAll(async () => {
  await sql?.close();
  await admin
    ?.unsafe(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = '${tenant}'; DROP SCHEMA IF EXISTS ${tenant} CASCADE; DROP ROLE ${tenant};`,
    )
    .simple();
  await admin?.close();
});

const model = {
  id: "synthetic",
  inputDollarsPerMillion: 1,
  outputDollarsPerMillion: 10,
};
const answering = (outputTokens = 1000, hold?: Promise<void>) => {
  const sent: { maxTokens?: number }[] = [];
  const provider: AIProviderConfig = {
    async *stream(params) {
      sent.push(params);
      await hold;
      yield { type: "text", content: "Hello " };
      yield { type: "text", content: "there" };
      yield { type: "done", usage: { inputTokens: 100, outputTokens } };
    },
  };

  return { provider, sent };
};
const question = (person = "ada") => ({
  messages: [{ content: "Hi", role: "user" as const }],
  person,
});
const app = (
  provider: AIProviderConfig,
  options: Partial<Parameters<typeof createAppAI>[0]> = {},
) =>
  createAppAI({ connectionString: url ?? "none", model, provider, ...options });
const spent = async () => {
  const [row] = await sql!`
    SELECT coalesce(sum(coalesce(actual, maximum)), 0)::int AS micros FROM absolute_ai_spend_requests WHERE status <> 'rejected'`;

  return Number(row.micros);
};
const limitOf = (error: unknown) =>
  error instanceof AppAILimitError ? error.limit : error;

live("an answer costs what the provider reported", async () => {
  const { provider, sent } = answering();
  const ai = app(provider);
  expect(await ai.answer(question())).toBe("Hello there");
  expect(await spent()).toBe(100 + 10_000);
  expect(sent[0]?.maxTokens).toBe(2000);
});

live(
  "a person stops at their messages for the day, and others go on",
  async () => {
    const { provider, sent } = answering();
    const ai = app(provider, { perPersonPerDay: 2 });
    await ai.answer(question());
    await ai.answer(question());
    expect(await ai.answer(question()).catch(limitOf)).toBe("person");
    // Another server, another person: the count is the app's, not a server's.
    const other = app(provider, { perPersonPerDay: 2 });
    expect(await other.answer(question()).catch(limitOf)).toBe("person");
    expect(await other.answer(question("grace"))).toBe("Hello there");
    expect(sent).toHaveLength(3);
  },
);

live("many at once cannot pass a person's limit", async () => {
  const { provider, sent } = answering();
  const ai = app(provider, { perPersonPerDay: 3 });
  const all = await Promise.all(
    Array.from({ length: 10 }, () => ai.answer(question()).catch(limitOf)),
  );
  expect(all.filter((one) => one === "person")).toHaveLength(7);
  expect(sent).toHaveLength(3);
});

live("the app stops at its daily limit, however many ask at once", async () => {
  const { provider, sent } = answering(2000);
  const ai = app(provider, { dailyDollars: 0.1 });
  const all = await Promise.all(
    Array.from({ length: 12 }, (_, index) =>
      ai.answer(question(`person-${index}`)).catch(limitOf),
    ),
  );
  const answered = all.filter((one) => one === "Hello there").length;
  expect(answered).toBeGreaterThan(0);
  expect(all.filter((one) => one === "app")).toHaveLength(12 - answered);
  expect(sent).toHaveLength(answered);
  expect(await spent()).toBeLessThanOrEqual(100_000);
});

live("a refused request costs nothing and says why it failed", async () => {
  const refusal = new ProviderError({
    message: "AI credits exhausted",
    provider: "remote",
    retryable: false,
    status: 402,
  });
  const ai = app({
    stream: () => ({
      [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(refusal) }),
    }),
  });
  expect(
    await ai.answer(question()).catch((error: Error) => error.message),
  ).toBe("AI credits exhausted");
  expect(await spent()).toBe(0);
});

live(
  "an answer nobody waits for is stopped and counted at its most",
  async () => {
    let ended = false;
    const ai = app({
      async *stream() {
        try {
          for (;;) {
            yield { type: "text", content: "more " };
            await Bun.sleep(5);
          }
        } finally {
          ended = true;
        }
      },
    });
    for await (const text of ai.stream(question())) {
      expect(text).toBe("more ");
      break;
    }
    expect(ended).toBe(true);
    expect(await spent()).toBeGreaterThan(20_000);
  },
);

live(
  "a conversation longer than the day's money is refused before it is sent",
  async () => {
    const { provider, sent } = answering();
    const ai = app(provider, { dailyDollars: 0.05 });
    const long = {
      ...question(),
      messages: [{ content: "x".repeat(100_000), role: "user" as const }],
    };
    expect(await ai.answer(long).catch(limitOf)).toBe("length");
    expect(sent).toHaveLength(0);
  },
);

live("a tool is used and its answer read", async () => {
  let turn = 0;
  const ai = app({
    async *stream(params) {
      if (turn++ === 0) {
        yield { type: "tool_use", id: "a", input: {}, name: "opening_hours" };
        yield { type: "done", usage: { inputTokens: 1, outputTokens: 1 } };

        return;
      }
      const heard = JSON.stringify(params.messages).includes("9 to 5");
      yield { type: "text", content: heard ? "Nine to five" : "No idea" };
      yield { type: "done", usage: { inputTokens: 1, outputTokens: 1 } };
    },
  });
  expect(
    await ai.answer({
      ...question(),
      tools: {
        opening_hours: {
          description: "When we are open",
          execution: "read-only",
          handler: () => "9 to 5",
          input: { type: "object" },
        },
      },
    }),
  ).toBe("Nine to five");
});

live("only the app's own model and provider answer", async () => {
  const { provider } = answering();
  const ai = app(provider);
  const other = ai.run("ada", async (given) => {
    for await (const chunk of given.provider.stream({
      messages: [],
      model: "dearer",
    }))
      void chunk;
  });
  await expect(other).rejects.toThrow("set up for synthetic");
  await expect(ai.answer(question(" "))).rejects.toThrow("signed-in");
});

test("it says what is missing", () => {
  const { provider } = answering();
  expect(() => app(provider, { connectionString: "" })).toThrow("DATABASE_URL");
  expect(() =>
    app(provider, { dailyDollars: 0, connectionString: "x" }),
  ).toThrow("dailyDollars");
});
