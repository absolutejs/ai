import { mediaBody, deadline } from "../mediaBody";
import { spendCall, SpendBlocked } from "@absolutejs/billing/spend";
import { ProviderError } from "../errors/providerError";

const DEFAULT_BASE_URL = "https://api.replicate.com/v1";
const PROVIDER = "replicate";
/* Replicate accepts a data URL for small files; larger ones go through its
 * files API so a request body stays small. */
const DATA_URL_LIMIT_BYTES = 1_000_000;
const TERMINAL = new Set(["succeeded", "failed", "canceled", "aborted"]);

export type ReplicatePredictionStatus =
  | "starting"
  | "processing"
  | "succeeded"
  | "failed"
  | "canceled"
  | "aborted";

export type ReplicatePrediction = {
  id: string;
  status: ReplicatePredictionStatus;
  output: unknown;
  error: string | null;
  /** Seconds the model ran, which per-second models bill by. */
  predictSeconds: number | null;
  model: string | null;
};

export type ReplicateConfig = {
  apiToken: string;
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
};

export type ReplicateRunOptions = {
  /** How long to wait for a result before cancelling it; 10 min default. */
  timeoutMs?: number;
  /** How often to ask while it runs; 2 s default. */
  pollIntervalMs?: number;
  /** Transient poll failures retried; 3 default. */
  retries?: number;
  signal?: AbortSignal;
  /** Called with each status seen, to show progress or record the id. */
  onUpdate?: (prediction: ReplicatePrediction) => void;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const parseReplicatePrediction = (
  value: unknown,
): ReplicatePrediction => {
  if (!isRecord(value) || typeof value.id !== "string" || !validId(value.id))
    throw new ProviderError({
      message: "Replicate returned a prediction without an id",
      provider: PROVIDER,
      retryable: false,
    });
  const status = value.status;
  if (
    typeof status !== "string" ||
    !(TERMINAL.has(status) || status === "processing" || status === "starting")
  )
    throw Error("Invalid prediction status");
  const metrics = isRecord(value.metrics) ? value.metrics : {};

  return {
    error: value.error ? "Provider failure" : null,
    id: value.id,
    model: typeof value.model === "string" ? value.model : null,
    output: value.output ?? null,
    predictSeconds:
      typeof metrics.predict_time === "number" ? metrics.predict_time : null,
    status: (TERMINAL.has(status) || status === "processing"
      ? status
      : "starting") as ReplicatePredictionStatus,
  };
};

/** Every URL in a prediction's output (one string, a list, or an object). */
export const replicateOutputUrls = (output: unknown): string[] => {
  const urls: string[] = [];
  function walk(v: unknown, depth: number) {
    if (depth > 12 || urls.length > 4) throw Error("Too many media outputs");
    if (typeof v === "string" && /^(https?:|data:)/.test(v)) {
      delivery(v);
      urls.push(v);
    } else if (v && typeof v === "object")
      for (const child of Object.values(v)) walk(child, depth + 1);
  }
  walk(output, 0);
  if (urls.length > 4) throw Error("Too many media outputs");
  return urls;
};
function delivery(url: string) {
  if (
    url.startsWith("data:") &&
    url.length <= 16000000 &&
    /^data:(image\/(png|jpeg|webp)|video\/(mp4|webm));base64,[A-Za-z0-9+/]+=*$/.test(
      url,
    )
  )
    return;
  const u = new URL(url);
  if (
    u.protocol !== "https:" ||
    u.username ||
    u.password ||
    u.port ||
    !/^([a-z0-9-]+\.)*replicate\.delivery$/.test(u.hostname)
  )
    throw Error("Unexpected media origin");
}
const validId = (id: string) => /^[A-Za-z0-9_-]{1,256}$/.test(id);
function checkedId(id: string) {
  if (!validId(id)) throw Error("Invalid prediction ID");
  return id;
}

/** A prediction's text output (language models stream it as a list). */
export const replicateOutputText = (output: unknown): string =>
  typeof output === "string"
    ? output
    : Array.isArray(output)
      ? output.filter((item) => typeof item === "string").join("")
      : "";

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);

      return;
    }
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });

/**
 * Replicate's prediction protocol, once for every model on it: images,
 * video, upscalers, anything. Creates a prediction (an official model by
 * "owner/name", or any version by id), waits for it with polling, retries
 * transient failures, and cancels it when the caller gives up so nothing
 * keeps billing.
 */
export const replicate = (
  config: ReplicateConfig,
  kind: "image" | "video" | "inference" = "inference",
) => {
  const baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
  const fetchImpl = config.fetch ?? globalThis.fetch;
  const headers = { authorization: `Bearer ${config.apiToken}` };

  const send = async (
    path: string,
    init: RequestInit,
    retries: number,
    attempt = 0,
    completion?: ReplicateRunOptions,
  ): Promise<unknown> => {
    if (init.method !== "GET") retries = 0;
    init = { ...init, signal: deadline(60000, init.signal ?? undefined) };
    let accepted = false;
    let response: Response;
    try {
      const call = async () => {
        const res = await fetchImpl(`${baseUrl}${path}`, {
          ...init,
          redirect: "error",
          headers: { ...headers, ...init.headers },
        });
        if (!res.ok) throw res;
        if (completion) {
          accepted = true;
          const result = await wait(
            parseReplicatePrediction(
              JSON.parse((await mediaBody(res)).toString()),
            ),
            completion,
            true,
            path.match(/^\/models\/(.+)\/predictions$/)?.[1],
          );
          return Response.json({
            ...result,
            metrics: { predict_time: result.predictSeconds },
          });
        }
        return res;
      };
      response =
        init.method === "POST" && !path.endsWith("/cancel")
          ? await spendCall(
              {
                kind,
                route: "replicate",
                input: { path, body: init.body },
              },
              call,
            )
          : await call();
    } catch (error) {
      if (accepted || error instanceof SpendBlocked) throw error;
      if (error instanceof Response) response = error;
      else {
        if (init.signal?.aborted || attempt >= retries) {
          if (init.signal?.aborted) throw error;
          throw new ProviderError({
            message: "Replicate request failed",
            provider: PROVIDER,
            retryable: true,
          });
        }
        await sleep(1_000 * 2 ** attempt, init.signal ?? undefined);

        return send(path, init, retries, attempt + 1, completion);
      }
    }
    const text = (await mediaBody(response)).toString();
    if (!accepted) init.signal?.throwIfAborted();
    if (response.ok) return text ? JSON.parse(text) : null;
    const failure = ProviderError.fromResponse(PROVIDER, response.status, "");
    if (!failure.retryable || attempt >= retries) throw failure;
    const retryAfter = Number(response.headers.get("retry-after"));
    await sleep(
      Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter * 1_000
        : 1_000 * 2 ** attempt,
      init.signal ?? undefined,
    );

    return send(path, init, retries, attempt + 1, completion);
  };

  const cancel = async (id: string) => {
    await send(`/predictions/${checkedId(id)}/cancel`, { method: "POST" }, 1);
  };

  /** The latest version id of a community model ("owner/name"). */
  const latestVersion = async (model: string, signal?: AbortSignal) => {
    if (!/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(model))
      throw Error("Invalid model");
    const found = await send(`/models/${model}`, { method: "GET", signal }, 3);
    const latest =
      isRecord(found) && isRecord(found.latest_version)
        ? found.latest_version.id
        : null;
    if (typeof latest !== "string")
      throw new ProviderError({
        message: `Replicate model ${model} has no version to run`,
        provider: PROVIDER,
        retryable: false,
      });

    return latest;
  };
  const versions = new Map<string, string>();

  const complete = Symbol("wait-for-prediction");
  const postPrediction = (
    path: string,
    body: Record<string, unknown>,
    options: {
      signal?: AbortSignal;
      retries?: number;
      [complete]?: ReplicateRunOptions;
    },
  ) =>
    send(
      path,
      {
        body: JSON.stringify(body),
        headers: {
          "content-type": "application/json",
          "Cancel-After":
            Math.max(
              5,
              Math.ceil((options[complete]?.timeoutMs ?? 600000) / 1000),
            ) + "s",
        },
        method: "POST",
        signal: options.signal,
      },
      options.retries ?? 3,
      0,
      options[complete],
    );

  /**
   * Starts a prediction. `model` is "owner/name" (an official model, or a
   * community one, whose latest version is found and remembered),
   * "owner/name:version", or a bare version id.
   */
  const create = async (
    model: string,
    input: Record<string, unknown>,
    options: {
      signal?: AbortSignal;
      retries?: number;
      [complete]?: ReplicateRunOptions;
    } = {},
  ) => {
    if (
      !/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_.-]+)?(?::[a-zA-Z0-9_-]+)?$/.test(
        model,
      ) ||
      model.includes("..") ||
      model.endsWith("/.")
    )
      throw Error("Invalid model");
    const [name = model, pinned] = model.split(":");
    if (!name.includes("/") || pinned)
      return parseReplicatePrediction(
        await postPrediction(
          "/predictions",
          { input, version: pinned ?? name },
          options,
        ),
      );
    const known = versions.get(name);
    if (known)
      return parseReplicatePrediction(
        await postPrediction(
          "/predictions",
          { input, version: known },
          options,
        ),
      );
    try {
      return parseReplicatePrediction(
        await postPrediction(`/models/${name}/predictions`, { input }, options),
      );
    } catch (error) {
      /* Only official models run by name; a community model answers 404
       * (or 422 asking for a version) and runs by its latest version. */
      if (
        !(error instanceof ProviderError) ||
        (error.status !== 404 && error.status !== 422)
      )
        throw error;
      const version = await latestVersion(name, options.signal);
      versions.set(name, version);

      return parseReplicatePrediction(
        await postPrediction("/predictions", { input, version }, options),
      );
    }
  };

  const get = async (
    id: string,
    options: { signal?: AbortSignal; retries?: number } = {},
  ) => {
    const value = parseReplicatePrediction(
      await send(
        "/predictions/" + checkedId(id),
        { method: "GET", signal: options.signal },
        options.retries ?? 3,
      ),
    );
    if (value.id !== id) throw Error("Prediction identity mismatch");
    return value;
  };
  const wait = async (
    prediction: ReplicatePrediction,
    options: ReplicateRunOptions = {},
    created = false,
    expectedModel?: string,
  ): Promise<ReplicatePrediction> => {
    const signal = deadline(options.timeoutMs, options.signal);
    const id = checkedId(prediction.id);
    let model = prediction.model;
    let latest = prediction;
    const poll = () => get(id, { signal, retries: options.retries });
    try {
      if (!created) latest = await poll();
      for (;;) {
        signal.throwIfAborted();
        if (expectedModel && latest.model && expectedModel !== latest.model)
          throw Error("Prediction model mismatch");
        if (model && latest.model !== model)
          throw Error("Prediction model mismatch");
        model ??= latest.model;
        if (options.onUpdate)
          await checkpoint(options.onUpdate, latest, signal);
        signal.throwIfAborted();
        if (TERMINAL.has(latest.status)) break;
        await sleep(options.pollIntervalMs ?? 2000, signal);
        latest = await poll();
      }
    } catch (error) {
      if (!TERMINAL.has(latest.status)) await cancel(id);
      throw error;
    }
    if (latest.status !== "succeeded")
      throw new ProviderError({
        message: `Replicate prediction ${latest.id} ${latest.status}${latest.error ? `: ${latest.error}` : ""}`,
        metadata: { predictionId: latest.id, status: latest.status },
        provider: PROVIDER,
        retryable: false,
        type: "prediction_failed",
      });

    return latest;
  };

  /** Runs a model to completion and returns its finished prediction. */
  const run = async (
    model: string,
    input: Record<string, unknown>,
    options: ReplicateRunOptions = {},
  ) => {
    const signal = deadline(options.timeoutMs, options.signal);
    return create(model, input, {
      signal,
      retries: options.retries,
      [complete]: { ...options, signal },
    });
  };

  /**
   * A file input: a data URL when small, otherwise uploaded through the
   * files API (its URL is valid for the prediction that uses it).
   */
  const fileInput = async (
    data: string,
    mediaType: string,
    options: { signal?: AbortSignal } = {},
  ) => {
    const bytes = Buffer.from(data, "base64");
    if (bytes.byteLength <= DATA_URL_LIMIT_BYTES)
      return `data:${mediaType};base64,${data}`;
    const form = new FormData();
    form.append(
      "content",
      new File([bytes], `input.${mediaType.split("/")[1] ?? "bin"}`, {
        type: mediaType,
      }),
    );
    const uploaded = await send(
      "/files",
      { body: form, method: "POST", signal: options.signal },
      2,
    );
    const urls =
      isRecord(uploaded) && isRecord(uploaded.urls) ? uploaded.urls : {};
    if (typeof urls.get !== "string")
      throw new ProviderError({
        message: "Replicate file upload returned no URL",
        provider: PROVIDER,
        retryable: false,
      });

    return urls.get;
  };

  /** Downloads an output URL to base64 with its media type. */
  const download = async (
    url: string,
    options: { signal?: AbortSignal } = {},
  ) => {
    delivery(url);
    if (url.startsWith("data:")) {
      const [head = "", data = ""] = url.split(",", 2);

      return {
        data,
        mediaType: head.slice(5).split(";")[0] || "application/octet-stream",
      };
    }
    const response = await fetchImpl(url, {
      redirect: "error",
      signal: deadline(60000, options.signal),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw Error("Media unavailable");
    }
    const mediaType = response.headers.get("content-type")?.split(";")[0];
    if (
      !mediaType ||
      !/^(image\/(png|jpeg|webp)|video\/(mp4|webm))$/.test(mediaType)
    ) {
      void response.body?.cancel().catch(() => {});
      throw Error("Invalid media type");
    }
    return {
      data: (
        await mediaBody(
          response,
          kind === "video" ? 32 * 1024 * 1024 : 8 * 1024 * 1024,
        )
      ).toString("base64"),
      mediaType,
    };
  };
  return {
    cancel,
    create: (
      model: string,
      input: Record<string, unknown>,
      options?: { signal?: AbortSignal; retries?: number },
    ) => create(model, input, options),
    download,
    fileInput,
    get,
    latestVersion,
    run,
    wait: (p: ReplicatePrediction, o?: ReplicateRunOptions) => wait(p, o),
  };
};

export type ReplicateClient = ReturnType<typeof replicate>;

async function checkpoint(
  update: NonNullable<ReplicateRunOptions["onUpdate"]>,
  prediction: ReplicatePrediction,
  signal: AbortSignal,
) {
  let abort = () => {};
  try {
    await Promise.race([
      new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
      }),
      Promise.resolve(update(structuredClone(prediction))),
    ]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
