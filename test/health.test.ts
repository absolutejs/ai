import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHealthChecker } from "@absolutejs/health";
import { ProviderError } from "../src/ai/errors/providerError";
import { clearAIHealthLog, createAIHealthChecks } from "../src/ai/health";
import {
  noteStatusMonitor,
  recordAIHealth,
  recordAITurn,
  stopStatusMonitorNote,
} from "../src/ai/healthLog";
import type { AIImageProvider } from "../src/ai/images/types";
import { recordImageProvider } from "../src/ai/mediaHealth";
import { streamWithProviderFallback } from "../src/ai/providerFallback";
import { compatibleReasoningBody } from "../src/ai/providers/reasoning";
import { openaiCompatible } from "../src/ai/providers/openaiCompatible";
import {
  configureProviderResilience,
  getProviderHealth,
  resetProviderHealth,
  setProviderAvailability,
  withResilience,
} from "../src/ai/resilience";
import { aiChat } from "../src/plugins/aiChat";
import type {
  AIChunk,
  AIConversationStore,
  AIProviderStreamParams,
} from "../types/ai";

const MINUTE = 60_000;
const params: AIProviderStreamParams = { messages: [], model: "test" };

const drain = async (iterable: AsyncIterable<AIChunk>) => {
  const chunks: AIChunk[] = [];
  for await (const chunk of iterable) chunks.push(chunk);

  return chunks;
};

/** A provider that answers, or throws `error()` when one is given. */
const provider = (name: string, error?: () => unknown) =>
  withResilience(
    {
      stream: () =>
        (async function* () {
          if (error) throw error();
          yield { content: "ok", type: "text" };
          yield { type: "done", usage: { inputTokens: 1, outputTokens: 1 } };
        })(),
    },
    name,
  );

const call = async (name: string, error?: () => unknown) => {
  try {
    await drain(provider(name, error).stream(params));

    return undefined;
  } catch (caught) {
    return caught;
  }
};

const failure = (name: string, status: number, type?: string) => () =>
  new ProviderError({
    message: `HTTP ${status}`,
    provider: name,
    retryable: [429, 500, 502, 503, 529].includes(status),
    status,
    ...(type ? { type } : {}),
  });

/** Checks on a clock already past the startup grace. */
const checksAt = (options: Parameters<typeof createAIHealthChecks>[0] = {}) => {
  let clock = Date.now();
  const checks = createAIHealthChecks({ ...options, now: () => clock });
  clock += 3 * MINUTE;
  const run = async (name: string) => {
    const check = checks.find((definition) => definition.name === name);
    if (!check) throw new Error(`no check named ${name}`);

    return check.check();
  };

  return {
    advance: (elapsed: number) => {
      clock += elapsed;
    },
    names: () => checks.map((definition) => definition.name),
    run,
  };
};

let counter = 0;
const unique = (label: string) => {
  counter += 1;

  return `${label}-${counter}`;
};

beforeEach(() => {
  clearAIHealthLog();
  resetProviderHealth();
  configureProviderResilience({
    baseDelayMs: 1,
    failureThreshold: 3,
    maxDelayMs: 2,
    maxRetries: 0,
    openMs: 60_000,
  });
});

describe("one breaker per process", () => {
  test("a second bundled copy of the module shares the same breaker and log", async () => {
    const name = unique("shared");
    await call(name, failure(name, 503));
    // A query string loads a second, separate instance of the module, as each
    // built entry point (`@absolutejs/ai/anthropic`, the root, …) carries one.
    const copy = await import("../src/ai/resilience.ts?second-copy");
    expect(copy.getProviderHealth(name).consecutiveFailures).toBe(1);
    copy.setProviderAvailability(name, { available: false, reason: "down" });
    const error = await call(name);
    expect(String(error)).toContain("reported down");
    const log = await import("../src/ai/healthLog.ts?second-copy");
    expect(log.aiHealthEvents(`provider:${name}`)).toHaveLength(1);
  });
});

describe("OpenAI-compatible providers keep their own name", () => {
  const original = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = original;
  });

  test("deepseek's failures are its own, not OpenAI's, and its reasoning format applies", async () => {
    const bodies: unknown[] = [];
    globalThis.fetch = Object.assign(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body)));

        return new Response('{"error":{"message":"overloaded"}}', {
          status: 503,
        });
      },
      { preconnect: original.preconnect },
    );
    const openaiBefore = getProviderHealth("openai").consecutiveFailures;
    const deepseek = openaiCompatible({
      apiKey: "key",
      baseUrl: "https://api.deepseek.example",
      providerName: "deepseek",
    });
    await drain(
      deepseek.stream({
        messages: [{ content: "hi", role: "user" }],
        model: "deepseek-flash",
        reasoning: { effort: "none" },
      }),
    ).catch(() => undefined);
    expect(getProviderHealth("deepseek").consecutiveFailures).toBe(1);
    expect(getProviderHealth("openai").consecutiveFailures).toBe(openaiBefore);
    expect(bodies[0]).toMatchObject(
      compatibleReasoningBody("deepseek", "deepseek-flash", { effort: "none" }),
    );
  });
});

describe("ai_providers", () => {
  test("quiet passes", async () => {
    const { run } = checksAt();
    expect((await run("ai_providers")).status).toBe("pass");
  });

  test("a refused key fails at once and holds until a request works", async () => {
    const name = unique("keyed");
    await call(name, failure(name, 401));
    const { run } = checksAt();
    const failed = await run("ai_providers");
    expect(failed.status).toBe("fail");
    expect(failed.message).toContain(`${name} refuses the API key`);
    await call(name);
    expect((await run("ai_providers")).status).toBe("warn");
  });

  test("an account out of credit fails", async () => {
    const name = unique("billing");
    await call(name, failure(name, 402));
    const { run } = checksAt();
    expect((await run("ai_providers")).message).toContain(
      "account is out of credit",
    );
  });

  test("the app's own bad request is not the provider's failure", async () => {
    const name = unique("request");
    await call(name, failure(name, 400));
    await call(name, failure(name, 413));
    const { run } = checksAt();
    expect((await run("ai_providers")).status).toBe("pass");
  });

  test("an outage warns, then fails once the breaker opens", async () => {
    const name = unique("outage");
    await call(name, failure(name, 503));
    const { run } = checksAt();
    expect((await run("ai_providers")).status).toBe("warn");
    await call(name, failure(name, 503));
    await call(name, failure(name, 503));
    const failed = await run("ai_providers");
    expect(failed.status).toBe("fail");
    expect(failed.message).toContain(`${name} is failing`);
  });

  test("a status page reporting the provider down fails", async () => {
    const name = unique("status");
    await call(name);
    setProviderAvailability(name, { available: false, reason: "major outage" });
    const { run } = checksAt();
    expect((await run("ai_providers")).message).toContain(
      "reported down by its status page: major outage",
    );
    setProviderAvailability(name, { available: true });
  });

  test("a provider the app never calls is not judged by its status page", async () => {
    setProviderAvailability(unique("unused"), {
      available: false,
      reason: "major outage",
    });
    const { run } = checksAt();
    expect((await run("ai_providers")).status).toBe("pass");
  });

  test("a broken backup, or one the app falls back from, only warns", async () => {
    const backup = unique("backup");
    await call(backup, failure(backup, 401));
    const { run } = checksAt({ backupProviders: [backup] });
    expect((await run("ai_providers")).status).toBe("warn");

    const primary = unique("primary");
    await call(primary, failure(primary, 401));
    expect((await run("ai_providers")).status).toBe("fail");
    await drain(
      streamWithProviderFallback({
        models: ["first", "second"],
        stream: (model) =>
          model === "first"
            ? provider(primary, failure(primary, 401)).stream(params)
            : provider(unique("second")).stream(params),
      }),
    );
    const warned = await run("ai_providers");
    expect(warned.status).toBe("warn");
    expect(warned.message).toContain("answering through fallback");
  });
});

describe("ai_status_pages", () => {
  afterEach(() => stopStatusMonitorNote());

  test("exists only while the watch runs; a stalled watch fails", async () => {
    expect(checksAt().names()).not.toContain("ai_status_pages");
    noteStatusMonitor(60_000);
    const { advance, run } = checksAt();
    expect((await run("ai_status_pages")).status).toBe("pass");
    advance(10 * MINUTE);
    expect((await run("ai_status_pages")).status).toBe("fail");
  });

  test("a status page that cannot be read warns", async () => {
    noteStatusMonitor(60_000);
    recordAIHealth("status-page:anthropic", {
      error: "status fetch 500",
      kind: "unreadable",
      ok: false,
    });
    const { run } = checksAt();
    const warned = await run("ai_status_pages");
    expect(warned.status).toBe("warn");
    expect(warned.message).toContain("anthropic: status page cannot be read");
  });
});

describe("ai_turns", () => {
  test("provider failures are not counted twice; others warn, then fail", async () => {
    const { run } = checksAt();
    recordAITurn(
      new ProviderError({ message: "busy", provider: "x", retryable: true }),
    );
    expect((await run("ai_turns")).status).toBe("pass");
    recordAITurn(new Error("tool search crashed"));
    expect((await run("ai_turns")).status).toBe("warn");
    recordAITurn(new Error("tool search crashed"));
    recordAITurn(new Error("tool search crashed"));
    const failed = await run("ai_turns");
    expect(failed.status).toBe("fail");
    expect(failed.message).toContain("tool search crashed");
    recordAITurn();
    expect((await run("ai_turns")).status).toBe("warn");
  });
});

describe("ai_conversation_store", () => {
  test("the chat plugin's store failing in a row fails", async () => {
    const broken: AIConversationStore = {
      get: async () => undefined,
      getOrCreate: async () => {
        throw new Error("unreachable");
      },
      list: async () => {
        throw new Error("connection refused");
      },
      remove: async () => undefined,
      set: async () => undefined,
    };
    const app = aiChat({
      provider: () => provider(unique("chat")),
      store: broken,
    });
    const { names, run } = checksAt();
    expect(names()).toContain("ai_conversation_store");
    await app.handle(new Request("http://localhost/chat/conversations"));
    expect((await run("ai_conversation_store")).status).toBe("warn");
    await app.handle(new Request("http://localhost/chat/conversations"));
    await app.handle(new Request("http://localhost/chat/conversations"));
    const failed = await run("ai_conversation_store");
    expect(failed.status).toBe("fail");
    expect(failed.message).toContain("connection refused");
  });
});

describe("ai_media", () => {
  const imageProvider = (error?: () => unknown): AIImageProvider =>
    recordImageProvider({
      generate: async () => {
        if (error) throw error();

        return {
          images: [],
          usage: { images: 0, inputTokens: 0, outputTokens: 0 },
        } as never;
      },
      name: "openai",
    });

  test("refusals are the prompt's; a refused key fails", async () => {
    const refused = imageProvider(
      () =>
        new ProviderError({
          message: "no image",
          provider: "openai",
          retryable: false,
          type: "image_not_generated",
        }),
    );
    await refused.generate({ model: "m", prompt: "p" }).catch(() => undefined);
    const { names, run } = checksAt();
    expect(names()).toContain("ai_media");
    expect((await run("ai_media")).status).toBe("pass");
    await imageProvider(failure("openai", 401))
      .generate({ model: "m", prompt: "p" })
      .catch(() => undefined);
    const failed = await run("ai_media");
    expect(failed.status).toBe("fail");
    expect(failed.message).toContain("image:openai refuses the API key");
    await imageProvider().generate({ model: "m", prompt: "p" });
    // Working again; the refused key is still in the window, so it warns.
    expect((await run("ai_media")).status).toBe("warn");
  });
});

describe("startup grace and serving", () => {
  test("a failure during startup passes and says what it would be", async () => {
    const name = unique("grace");
    await call(name, failure(name, 401));
    const [providers] = createAIHealthChecks();
    const result = await providers?.check();
    expect(result?.status).toBe("pass");
    expect(result?.observed?.wouldBe).toBe("fail");
  });

  test("served through @absolutejs/health with descriptions", () => {
    const checker = createHealthChecker({
      checks: createAIHealthChecks({ group: "Assistant" }),
    });
    const described = checker.describe().checks;
    expect(described.map((check) => check.name)).toEqual([
      "ai_providers",
      "ai_turns",
    ]);
    expect(described[0]).toMatchObject({
      audience: "public",
      group: "Assistant",
      source: "@absolutejs/ai",
    });
  });
});
