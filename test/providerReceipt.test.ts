import { expect, test } from "bun:test";
import {
  modelCostMicros,
  type ModelRates,
} from "@absolutejs/billing/model-cost";
import {
  spendSchemaSql,
  withSpendRun,
  type SpendPermit,
} from "@absolutejs/billing/spend";
import { createProviderBudget } from "@absolutejs/billing/provider-budget";
import type { CreditSqlClient } from "@absolutejs/billing/prepaid-postgres";
import { PGlite } from "@electric-sql/pglite";
import { openaiImages } from "../src/ai/images";
import { providerReceipt } from "../src/ai/providerReceipt";
import { meterProviderStream } from "../src/ai/meteredStream";
import { relayProvider } from "../src/ai/spend";
import {
  createProviderProxyResponse,
  remoteProvider,
} from "../src/ai/providerProxy";
import { anthropic } from "../src/ai/providers/anthropic";
import type { AIProviderConfig } from "../types/ai";

const RATES: ModelRates = {
  cacheReadInputMicrosPerMillion: 300_000,
  cacheWriteInputMicrosPerMillion: 3_750_000,
  inputMicrosPerMillion: 3_000_000,
  outputMicrosPerMillion: 15_000_000,
};
const MAXIMUM = 50_000;
const event = (type: string, data: unknown) =>
  `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
const start = event("message_start", {
  message: { id: "msg-1", usage: { input_tokens: 100, output_tokens: 1 } },
});
const text = (content: string) =>
  event("content_block_delta", {
    delta: { text: content, type: "text_delta" },
  });
const finish =
  event("message_delta", { usage: { output_tokens: 15 } }) +
  event("message_stop", {});
const params = {
  messages: [{ content: "hello", role: "user" as const }],
  model: "fixture",
};
let names = 0;
const claude = (...answers: Array<() => Response>) =>
  anthropic({
    apiKey: "fixture",
    fetch: (async () => answers.shift()!()) as unknown as typeof fetch,
    providerName: `receipt-${names++}`,
  });
const sse = (body: string) => () =>
  new Response(body, { headers: { "Content-Type": "text/event-stream" } });

const setup = async () => {
  const pg = new PGlite();
  await pg.exec(spendSchemaSql());
  const client: CreditSqlClient = {
    query: async (query, values) => {
      const { rows } = await pg.query<Record<string, unknown>>(query, [
        ...values,
      ]);
      return { rows };
    },
    transaction: (run) =>
      pg.transaction((tx) =>
        run({
          query: async (query, values) => {
            const { rows } = await tx.query<Record<string, unknown>>(query, [
              ...values,
            ]);
            return { rows };
          },
        }),
      ),
  };
  await createProviderBudget(client, "billing_spend").configure({
    maxMicros: 1_000_000,
    maxRequests: 100,
    period: "p",
    scope: "s",
  });
  const run = <T>(work: () => Promise<T>) =>
    withSpendRun(
      {
        approve: async (_, { id }) => ({
          enforced: true,
          maximumMicros: MAXIMUM,
          requestDigest: id,
        }),
        authorizationId: crypto.randomUUID(),
        client,
        lookup: async (permit: SpendPermit) => {
          const receipt = providerReceipt(permit);
          if (!receipt) return null;
          if (receipt.outcome === "rejected")
            return {
              ...permit,
              actualMicros: 0,
              evidence: "refused",
              outcome: "rejected",
            };
          const usage =
            receipt.kind === "text"
              ? receipt.usage
              : {
                  imageInputTokens: receipt.usage.imageInputTokens,
                  inputTokens: receipt.usage.textInputTokens,
                  outputTokens: receipt.usage.outputTokens,
                };
          return {
            ...permit,
            actualMicros: modelCostMicros(usage, RATES),
            evidence: receipt.requestId ?? "receipt",
            outcome: "fulfilled",
          };
        },
        maxMicros: 1_000_000,
        maxRequests: 10,
        period: "p",
        runId: crypto.randomUUID(),
        scope: "s",
        withoutEvidence: "charge-maximum",
      },
      work,
    );
  const attempts = async () =>
    (
      await pg.query<{ actual: number; evidence: string; status: string }>(
        "SELECT status, actual, evidence FROM billing_spend.attempts ORDER BY created_at, id",
      )
    ).rows.map(({ actual, evidence, status }) => [
      status,
      Number(actual),
      evidence,
    ]);
  return { attempts, run };
};
const read = async (provider: AIProviderConfig, stop = false) => {
  for await (const chunk of provider.stream(params))
    if (stop && chunk.type === "text") break;
};

test("a finished answer settles at the provider's own usage", async () => {
  const { attempts, run } = await setup();
  await run(() => read(claude(sse(start + text("hi") + finish))));
  expect(await attempts()).toEqual([["fulfilled", 525, "msg-1"]]);
});

test("a stopped answer has no receipt and settles at its maximum", async () => {
  const { attempts, run } = await setup();
  await expect(
    run(() => read(claude(sse(start + text("hi") + finish)), true)),
  ).rejects.toThrow("charged");
  expect(await attempts()).toEqual([
    ["fulfilled", MAXIMUM, "maximum-charged:no-final-cost"],
  ]);
});

test("an overloaded provider costs nothing and the retry goes ahead", async () => {
  const { attempts, run } = await setup();
  const busy = () =>
    Response.json(
      { error: { message: "busy", type: "overloaded_error" } },
      { status: 529 },
    );
  await run(() => read(claude(busy, sse(start + text("hi") + finish))));
  expect(await attempts()).toEqual([
    ["rejected", 0, "refused"],
    ["fulfilled", 525, "msg-1"],
  ]);
});

test("a gateway timeout is not a refusal: it may have been billed", async () => {
  const { attempts, run } = await setup();
  await expect(
    run(() => read(claude(() => new Response("late", { status: 504 })))),
  ).rejects.toThrow("charged");
  expect((await attempts())[0]?.[1]).toBe(MAXIMUM);
});

test("a proxied answer keeps its approval until it has been sent", async () => {
  const { attempts, run } = await setup();
  const body = await run(async () => {
    const response = await createProviderProxyResponse(
      claude(sse(start + text("hi") + finish)),
      params,
    );
    return response.text();
  });
  expect(body).toContain('"type":"done"');
  expect(await attempts()).toEqual([["fulfilled", 525, "msg-1"]]);
});

test("a wrapped and measured provider is still approved once", async () => {
  const { attempts, run } = await setup();
  const source = claude(sse(start + text("hi") + finish));
  const wrapped = meterProviderStream(
    relayProvider(source, (request) => source.stream(request)),
    async () => undefined,
  );
  await run(async () =>
    (await createProviderProxyResponse(wrapped, params)).text(),
  );
  expect(await attempts()).toEqual([["fulfilled", 525, "msg-1"]]);
});

test("an image settles at its usage, and a refused one costs nothing", async () => {
  const { attempts, run } = await setup();
  const answers = [
    () =>
      Response.json({
        data: [{ b64_json: "aGk=" }],
        usage: { input_tokens: 10, output_tokens: 100 },
      }),
    () => Response.json({ error: { message: "no" } }, { status: 400 }),
  ];
  const images = openaiImages({
    apiKey: "fixture",
    fetch: (async () => answers.shift()!()) as unknown as typeof fetch,
  });
  const request = { model: "fixture", prompt: "a cat" };
  await run(() => images.generate(request));
  await expect(run(() => images.generate(request))).rejects.toThrow(
    "Provider request failed",
  );
  expect(await attempts()).toEqual([
    ["fulfilled", 1530, "receipt"],
    ["rejected", 0, "refused"],
  ]);
});

test("a proxied failure is told in the host's words, or not at all", async () => {
  const { run } = await setup();
  const failing: AIProviderConfig = {
    stream: async function* () {
      throw new Error("secret account detail");
    },
  };
  const heard = (publicMessage?: () => string) =>
    run(async () => {
      const response = await createProviderProxyResponse(failing, params, {
        ...(publicMessage ? { publicMessage } : {}),
      });
      const remote = remoteProvider({
        fetch: (async () => response) as unknown as typeof fetch,
        url: "https://host.invalid",
      });
      return read(remote).then(
        () => "",
        (error: Error) => error.message,
      );
    }).catch((error: Error) => error.message);
  expect(await heard()).not.toContain("secret");
  const body = await run(async () =>
    (
      await createProviderProxyResponse(failing, params, {
        publicMessage: () => "Busy right now.",
      })
    ).text(),
  );
  expect(body).toContain('"message":"Busy right now."');
  expect(body).not.toContain("secret");
});

test("the reader of a proxied failure hears only words marked as the host's", async () => {
  const hear = async (payload: Record<string, unknown>) => {
    const remote = remoteProvider({
      fetch: (async () =>
        new Response(event("error", { retryable: false, ...payload }), {
          headers: { "Content-Type": "text/event-stream" },
        })) as unknown as typeof fetch,
      url: "https://host.invalid",
    });
    try {
      await read(remote);
    } catch (error) {
      return error instanceof Error ? error.message : "";
    }
    return "no failure";
  };
  expect(await hear({ message: "Busy right now.", public: true })).toBe(
    "Busy right now.",
  );
  expect(await hear({ message: "secret account detail" })).not.toContain(
    "secret",
  );
});
