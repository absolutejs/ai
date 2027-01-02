import { SQL } from "bun";
import {
  maximumModelCostMicros,
  modelCostMicros,
  type ModelRates,
} from "@absolutejs/billing/model-cost";
import { createProviderBudget } from "@absolutejs/billing/provider-budget";
import type { CreditSqlClient } from "@absolutejs/billing/prepaid-postgres";
import {
  settleAbandonedSpendRuns,
  SpendBlocked,
  spendSchemaSql,
  withSpendRun,
  type SpendAction,
  type SpendEvidence,
  type SpendPermit,
} from "@absolutejs/billing/spend";
import type {
  AIProviderConfig,
  AIProviderMessage,
  AIToolMap,
} from "../../types/ai";
import type { AIImageProvider, AIImageRequest, AIImageResult } from "./images";
import { providerReceipt } from "./providerReceipt";
import { relayProvider } from "./spend";
import { streamAIWithTools } from "./streamAIWithTools";

/* Beside the app's own tables: in a shared database an app may not create a
 * schema. */
const SPEND_TABLES = { prefix: "absolute_ai_spend" };
const SCHEMA_LOCK = "absolutejs.ai.app-schema";

/** The tables an app's AI use is counted in. Safe to apply again. */
export const APP_AI_SCHEMA_SQL =
  spendSchemaSql(SPEND_TABLES) +
  `
CREATE TABLE IF NOT EXISTS absolute_ai_app_use(day text NOT NULL, person text NOT NULL, used integer NOT NULL, PRIMARY KEY(day, person));
`;

const MICROS = 1_000_000;
const DAY_LENGTH = "YYYY-MM-DD".length;
const DAY_MS = 86_400_000;
const KEPT_DAYS = 30;
const ANSWER_MS = 10 * 60_000;
const ABANDONED_MS = 60 * 60_000;
const EVIDENCE_LENGTH = 200;
/* What a provider adds to a prompt of its own, such as tool instructions. */
const ADDED_INPUT_TOKENS = 4_000;
const CACHE_WRITE = 1.25;
const DEFAULTS = {
  dailyDollars: 5,
  maxOutputTokens: 2_000,
  maxTurns: 6,
  perPersonPerDay: 30,
};

export type AppAILimit =
  /** The app reached the most it may spend in a day. */
  | "app"
  /** The conversation is longer than one answer may read. */
  | "length"
  /** This person reached their messages for today. */
  | "person";

type LimitWords = Readonly<Record<AppAILimit, string>>;
const LIMIT_WORDS: LimitWords = {
  app: "The assistant is resting for today. Please try again tomorrow.",
  length: "This conversation is too long. Please start a new one.",
  person: "You've reached today's messages. Please try again tomorrow.",
};
const PICTURE_WORDS: LimitWords = {
  app: "No more pictures can be made today. Please try again tomorrow.",
  length: "That description is too long. Please shorten it.",
  person: "You've made today's pictures. Please try again tomorrow.",
};

/** A limit of the app's own was reached. Its message can be shown as it is. */
export class AppAILimitError extends Error {
  constructor(
    readonly limit: AppAILimit,
    options?: ErrorOptions,
  ) {
    super(LIMIT_WORDS[limit], options);
    this.name = "AppAILimitError";
  }
}

const limitReached = (
  limit: AppAILimit,
  words: LimitWords,
  options?: ErrorOptions,
) => {
  const error = new AppAILimitError(limit, options);
  error.message = words[limit];

  return error;
};

export type AppAIModel = {
  id: string;
  /** The provider's price for a million tokens, in dollars. The daily limit
   *  is counted at it, so look it up rather than guess. */
  inputDollarsPerMillion: number;
  outputDollarsPerMillion: number;
};

export type AppAIQuestion = {
  messages: AIProviderMessage[];
  /** Who is asking: the signed-in user's id. Never something the browser sent. */
  person: string;
  signal?: AbortSignal;
  systemPrompt?: string;
  tools?: AIToolMap;
};

export type AppAI = {
  /** The whole answer at once. */
  answer(question: AppAIQuestion): Promise<string>;
  /** The answer as it is written. */
  stream(question: AppAIQuestion): AsyncGenerator<string>;
  /** Any other AI call, counted and limited the same way. Use only the
   *  provider given: a call to another one is refused. */
  run<Result>(
    person: string,
    work: (given: {
      maxTokens: number;
      model: string;
      provider: AIProviderConfig;
      signal: AbortSignal;
    }) => Promise<Result>,
    signal?: AbortSignal,
  ): Promise<Result>;
};

export type AppPicture = Pick<
  AIImageRequest,
  | "aspectRatio"
  | "background"
  | "images"
  | "outputFormat"
  | "prompt"
  | "quality"
  | "size"
> & {
  /** Who is asking: the signed-in user's id. Never something the browser sent. */
  person: string;
  signal?: AbortSignal;
};

export type AppImages = {
  /** One picture, drawn from a prompt or from the pictures sent with it. */
  generate(picture: AppPicture): Promise<AIImageResult>;
};

const digest = (value: string) =>
  new Bun.CryptoHasher("sha256").update(value).digest("hex");
const dayOf = (time: number) =>
  new Date(time).toISOString().slice(0, DAY_LENGTH);

const bunClient = (sql: SQL): CreditSqlClient => {
  const speaking = (connection: { unsafe: SQL["unsafe"] }) => ({
    query: async (text: string, values: readonly unknown[] = []) => {
      const rows: Record<string, unknown>[] = await connection.unsafe(text, [
        ...values,
      ]);

      return { rowCount: rows.length, rows: [...rows] };
    },
  });

  return {
    ...speaking(sql),
    transaction: (run) => sql.begin((tx) => run(speaking(tx))),
  } as CreditSqlClient;
};

const positive = (value: number, name: string) => {
  if (!Number.isFinite(value) || value <= 0)
    throw new Error(`${name} must be more than zero`);

  return value;
};

const ratesOf = (model: AppAIModel): ModelRates => {
  const input = Math.ceil(
    positive(model.inputDollarsPerMillion, "inputDollarsPerMillion") * MICROS,
  );

  return {
    // Read at the full price, so a provider with dearer caching is not
    // counted too low.
    cacheReadInputMicrosPerMillion: input,
    cacheWriteInputMicrosPerMillion: Math.ceil(input * CACHE_WRITE),
    inputMicrosPerMillion: input,
    outputMicrosPerMillion: Math.ceil(
      positive(model.outputDollarsPerMillion, "outputDollarsPerMillion") *
        MICROS,
    ),
  };
};

/* What the provider reported, or that it refused. Nothing, for an answer that
 * was stopped halfway, counts as the most it could have cost. */
const settled = (
  permit: SpendPermit,
  rates: ModelRates,
): SpendEvidence | null => {
  const receipt = providerReceipt(permit);
  if (!receipt || (receipt.outcome === "fulfilled" && receipt.kind !== "text"))
    return null;
  if (receipt.outcome === "rejected")
    return {
      ...permit,
      actualMicros: 0,
      evidence: "provider-refused",
      outcome: "rejected",
    };

  return {
    ...permit,
    actualMicros: Math.min(
      modelCostMicros(receipt.usage, rates),
      permit.maximumMicros,
    ),
    evidence: (receipt.requestId ?? "provider-usage").slice(0, EVIDENCE_LENGTH),
    outcome: "fulfilled",
  };
};

const blockedBy = (error: unknown) => {
  for (
    let current: unknown = error;
    current instanceof Error;
    current = current.cause
  )
    if (current instanceof SpendBlocked) return true;

  return false;
};

/* Both daily limits and the record of every request, for one kind of AI use.
 * Each kind has a budget of its own and counts people on its own. */
const appLimits = ({
  connectionString,
  dailyMicros,
  maxRequests,
  mostItCosts,
  perPerson,
  scope,
  settle,
  words,
}: {
  connectionString: string;
  dailyMicros: number;
  maxRequests: number;
  mostItCosts: (action: SpendAction, request: string) => number;
  perPerson: number;
  scope: "app" | "app-pictures";
  settle: (permit: SpendPermit) => SpendEvidence | null;
  words: LimitWords;
}) => {
  const counted = scope === "app" ? "" : `${scope}:`;
  const sql = new SQL(connectionString, {
    idleTimeout: 20,
    max: 3,
    // Transaction poolers hand each transaction another connection.
    prepare: false,
  });
  const client = bunClient(sql);

  let ready: Promise<void> | undefined;
  const prepare = () => {
    ready ??= (async () => {
      await sql.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext(${SCHEMA_LOCK}))`;
        await tx.unsafe(APP_AI_SCHEMA_SQL).simple();
        await tx`DELETE FROM absolute_ai_app_use WHERE day < ${dayOf(Date.now() - KEPT_DAYS * DAY_MS)}`;
      });
      // Answers a stopped server left open. None lasts as long as this waits.
      await settleAbandonedSpendRuns(
        client,
        { actor: "app-ai", olderThanMs: ABANDONED_MS },
        SPEND_TABLES,
      );
    })().catch((error: unknown) => {
      ready = undefined;
      throw error;
    });

    return ready;
  };

  let openedPeriod = "";
  /* The limit is part of the name, so changing it starts a new budget. */
  const openToday = async () => {
    const period = `${dayOf(Date.now())}:${dailyMicros}`;
    if (openedPeriod === period) return period;
    await createProviderBudget(client, SPEND_TABLES).configure({
      maxMicros: dailyMicros,
      maxRequests: 1_000_000,
      period,
      scope,
    });
    openedPeriod = period;

    return period;
  };

  const countPerson = async (person: string) => {
    const [row] = await sql`
      INSERT INTO absolute_ai_app_use AS seen (day, person, used)
      VALUES (${dayOf(Date.now())}, ${digest(counted + person)}, 1)
      ON CONFLICT (day, person) DO UPDATE SET used = seen.used + 1
      WHERE seen.used < ${perPerson}
      RETURNING used`;
    if (!row) throw limitReached("person", words);
  };

  return async <Result>(
    person: string,
    work: (signal: AbortSignal) => Promise<Result>,
    signal?: AbortSignal,
  ): Promise<Result> => {
    if (!person?.trim())
      throw new Error("Say who is asking: the signed-in user's id");
    await prepare();
    const period = await openToday();
    await countPerson(person);
    const runId = crypto.randomUUID();
    const limits = [
      AbortSignal.timeout(ANSWER_MS),
      ...(signal ? [signal] : []),
    ];
    let tooLong: AppAILimitError | null = null;
    let refused = false;
    try {
      return await withSpendRun(
        {
          approve: async (action) => {
            const request = JSON.stringify(action.input) ?? "";
            try {
              return {
                enforced: true,
                maximumMicros: mostItCosts(action, request),
                requestDigest: digest(request),
              };
            } catch (error) {
              if (error instanceof AppAILimitError) tooLong = error;
              throw error;
            }
          },
          authorizationId: runId,
          client,
          lookup: async (permit) => settle(permit),
          maxMicros: dailyMicros,
          maxRequests,
          period,
          runId,
          schema: SPEND_TABLES,
          scope,
          withoutEvidence: "charge-maximum",
        },
        async () => {
          try {
            return await work(AbortSignal.any(limits));
          } catch (error) {
            refused = blockedBy(error);
            throw error;
          }
        },
      );
    } catch (error) {
      if (tooLong) throw tooLong;
      if (refused) throw limitReached("app", words, { cause: error });
      throw error;
    }
  };
};

/**
 * AI for an app's own visitors, with the limits that keep a stranger or a bug
 * from spending the owner's money: a daily limit in dollars for the whole app,
 * and a number of messages a day for each person. Both are kept in the app's
 * PostgreSQL, so they hold across restarts and servers.
 *
 * It is for one app. Hosts that sell AI to several customers need a
 * `withSpendRun` of their own.
 */
export const createAppAI = (options: {
  /** The app's PostgreSQL. */
  connectionString: string;
  /** The most the app spends in a day (UTC), at the model's price. 5 by default. */
  dailyDollars?: number;
  /** The longest answer. 2,000 tokens, about 1,500 words, by default. */
  maxOutputTokens?: number;
  /** Requests one question may take when the model uses tools. 6 by default. */
  maxTurns?: number;
  model: AppAIModel;
  /** Messages each person may send in a day (UTC). 30 by default. */
  perPersonPerDay?: number;
  provider: AIProviderConfig;
}): AppAI => {
  if (!options.connectionString?.trim())
    throw new Error(
      "The app's AI needs its PostgreSQL to count what it spends. Set DATABASE_URL.",
    );
  const { model } = options;
  const rates = ratesOf(model);
  const dailyMicros = Math.ceil(
    positive(options.dailyDollars ?? DEFAULTS.dailyDollars, "dailyDollars") *
      MICROS,
  );
  const maxTokens = Math.floor(
    positive(
      options.maxOutputTokens ?? DEFAULTS.maxOutputTokens,
      "maxOutputTokens",
    ),
  );
  const maxTurns = Math.floor(
    positive(options.maxTurns ?? DEFAULTS.maxTurns, "maxTurns"),
  );
  const perPerson = Math.floor(
    positive(
      options.perPersonPerDay ?? DEFAULTS.perPersonPerDay,
      "perPersonPerDay",
    ),
  );
  /* The one model, held to the longest answer: what a request can cost is
   * known before it is sent. */
  const bounded = relayProvider(options.provider, (params) => {
    if (params.model !== model.id)
      throw new Error(`This app's AI is set up for ${model.id}`);

    return options.provider.stream({
      ...params,
      maxTokens: Math.min(params.maxTokens ?? maxTokens, maxTokens),
    });
  });

  // A token is at least one byte, so a prompt has no more tokens than bytes.
  const mostItCosts = (action: SpendAction, request: string) => {
    if (action.kind !== "text")
      throw new Error("This app's AI only answers with text");
    const maximum = maximumModelCostMicros(
      {
        inputTokens: Buffer.byteLength(request) + ADDED_INPUT_TOKENS,
        maxOutputTokens: maxTokens,
      },
      rates,
    );
    if (maximum > dailyMicros) throw new AppAILimitError("length");

    return maximum;
  };

  const limited = appLimits({
    connectionString: options.connectionString,
    dailyMicros,
    maxRequests: maxTurns + 1,
    mostItCosts,
    perPerson,
    scope: "app",
    settle: (permit) => settled(permit, rates),
    words: LIMIT_WORDS,
  });
  const run: AppAI["run"] = (person, work, signal) =>
    limited(
      person,
      (limit) =>
        work({ maxTokens, model: model.id, provider: bounded, signal: limit }),
      signal,
    );

  const stream: AppAI["stream"] = async function* (question) {
    const stopped = new AbortController();
    const { readable, writable } = new TransformStream<string, string>();
    const writer = writable.getWriter();
    const signal = question.signal
      ? AbortSignal.any([question.signal, stopped.signal])
      : stopped.signal;
    const finished = run(
      question.person,
      async (given) => {
        const events = streamAIWithTools({
          contextPolicy: false,
          maxTokens: given.maxTokens,
          maxTurns,
          messages: question.messages,
          model: given.model,
          provider: given.provider,
          signal: given.signal,
          systemPrompt: question.systemPrompt,
          tools: question.tools ?? {},
        });
        for await (const event of events)
          if (event.type === "text") await writer.write(event.content);
      },
      signal,
    ).then(
      () => writer.close(),
      (error: unknown) => writer.abort(error),
    );
    finished.catch(() => undefined);
    try {
      for await (const text of readable) yield text;
    } finally {
      stopped.abort();
      await finished.catch(() => undefined);
    }
  };

  return {
    answer: async (question) => {
      let text = "";
      for await (const part of stream(question)) text += part;

      return text;
    },
    run,
    stream,
  };
};

const PICTURE_DEFAULTS = { maxPromptLength: 2_000, perPersonPerDay: 10 };
/* A provider that retries asks again under the same picture. */
const PICTURE_TRIES = 3;

/**
 * Pictures made by AI for an app's own visitors, within the same two limits as
 * `createAppAI`: dollars a day for the app, and pictures a day for each person.
 * They are counted apart from its messages. A picture is counted at the most it
 * can cost; one the provider refused costs nothing.
 */
export const createAppImages = (options: {
  /** The app's PostgreSQL. */
  connectionString: string;
  /** The most the app spends on pictures in a day (UTC). 5 by default. */
  dailyDollars?: number;
  /** The most one picture can cost, in dollars, at the quality you allow. The
   *  daily limit is counted at it, so look it up rather than guess. */
  dollarsPerPicture: number;
  /** The longest description, in characters. 2,000 by default. */
  maxPromptLength?: number;
  model: string;
  /** Pictures each person may make in a day (UTC). 10 by default. */
  perPersonPerDay?: number;
  provider: AIImageProvider;
}): AppImages => {
  if (!options.connectionString?.trim())
    throw new Error(
      "The app's pictures need its PostgreSQL to count what they cost. Set DATABASE_URL.",
    );
  const pictureMicros = Math.ceil(
    positive(options.dollarsPerPicture, "dollarsPerPicture") * MICROS,
  );
  const dailyMicros = Math.ceil(
    positive(options.dailyDollars ?? DEFAULTS.dailyDollars, "dailyDollars") *
      MICROS,
  );
  if (pictureMicros > dailyMicros)
    throw new Error("dailyDollars must cover at least one picture");
  const maxPromptLength = positive(
    options.maxPromptLength ?? PICTURE_DEFAULTS.maxPromptLength,
    "maxPromptLength",
  );
  const limited = appLimits({
    connectionString: options.connectionString,
    dailyMicros,
    maxRequests: PICTURE_TRIES,
    mostItCosts: (action) => {
      if (action.kind !== "image") throw new Error("This only makes pictures");

      return pictureMicros;
    },
    perPerson: Math.floor(
      positive(
        options.perPersonPerDay ?? PICTURE_DEFAULTS.perPersonPerDay,
        "perPersonPerDay",
      ),
    ),
    scope: "app-pictures",
    settle: (permit) =>
      providerReceipt(permit)?.outcome === "rejected"
        ? {
            ...permit,
            actualMicros: 0,
            evidence: "provider-refused",
            outcome: "rejected",
          }
        : null,
    words: PICTURE_WORDS,
  });

  return {
    generate: async ({ person, signal, ...picture }) => {
      if (picture.prompt.length > maxPromptLength)
        throw limitReached("length", PICTURE_WORDS);

      return limited(
        person,
        (limit) =>
          options.provider.generate({
            // Named one by one: a request passed on from a browser must not
            // choose the model, the count or the provider's own options.
            aspectRatio: picture.aspectRatio,
            background: picture.background,
            count: 1,
            images: picture.images,
            model: options.model,
            outputFormat: picture.outputFormat,
            prompt: picture.prompt,
            quality: picture.quality,
            signal: limit,
            size: picture.size,
          }),
        signal,
      );
    },
  };
};
