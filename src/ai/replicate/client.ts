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
  /** Transient create/poll failures retried; 3 default. */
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
  if (!isRecord(value) || typeof value.id !== "string")
    throw new ProviderError({
      message: "Replicate returned a prediction without an id",
      provider: PROVIDER,
      retryable: false,
    });
  const status = typeof value.status === "string" ? value.status : "starting";
  const metrics = isRecord(value.metrics) ? value.metrics : {};

  return {
    error:
      typeof value.error === "string"
        ? value.error
        : value.error
          ? JSON.stringify(value.error)
          : null,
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
  if (typeof output === "string")
    return /^(https?:|data:)/.test(output) ? [output] : [];
  if (Array.isArray(output)) return output.flatMap(replicateOutputUrls);
  if (isRecord(output))
    return Object.values(output).flatMap(replicateOutputUrls);

  return [];
};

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
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });

/**
 * Replicate's prediction protocol, once for every model on it: images,
 * video, upscalers, anything. Creates a prediction (an official model by
 * "owner/name", or any version by id), waits for it with polling, retries
 * transient failures, and cancels it when the caller gives up so nothing
 * keeps billing.
 */
export const replicate = (config: ReplicateConfig,kind:"image"|"video"|"inference"="inference") => {
  const baseUrl = (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
  const fetchImpl = config.fetch ?? globalThis.fetch;
  const headers = { authorization: `Bearer ${config.apiToken}` };

  const send = async (
    path: string,
    init: RequestInit,
    retries: number,
    attempt = 0,completion?:ReplicateRunOptions,
  ): Promise<unknown> => {
    let accepted=false;let response: Response;
    try {
      const call = async () => {
        const res = await fetchImpl(`${baseUrl}${path}`, {
          ...init,
          redirect: "error",
          headers: { ...headers, ...init.headers },
        });
        if (!res.ok) throw res;
 if(completion){
 accepted=true
 const result=await wait(parseReplicatePrediction(await res.json()),completion)
 return Response.json({...result,metrics:{predict_time:result.predictSeconds}})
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
      if (accepted||error instanceof SpendBlocked) throw error;
      if (error instanceof Response) response = error;
      else {
        if (init.signal?.aborted || attempt >= retries) {
          if (init.signal?.aborted) throw error;
          throw new ProviderError({
            cause: error,
            message: `Replicate request failed: ${error instanceof Error ? error.message : String(error)}`,
            provider: PROVIDER,
            retryable: true,
          });
        }
        await sleep(1_000 * 2 ** attempt, init.signal ?? undefined);

        return send(path, init, retries, attempt + 1,completion);
      }
    }
    const text = await response.text();
    if (response.ok) return text ? JSON.parse(text) : null;
    const failure = ProviderError.fromResponse(PROVIDER, response.status, text);
    if (!failure.retryable || attempt >= retries) throw failure;
    const retryAfter = Number(response.headers.get("retry-after"));
    await sleep(
      Number.isFinite(retryAfter) && retryAfter > 0
        ? retryAfter * 1_000
        : 1_000 * 2 ** attempt,
      init.signal ?? undefined,
    );

    return send(path, init, retries, attempt + 1,completion);
  };

  const cancel = async (id: string) => {
    await send(
      `/predictions/${encodeURIComponent(id)}/cancel`,
      { method: "POST" },
      1,
    ).catch(() => undefined);
  };

  /** The latest version id of a community model ("owner/name"). */
  const latestVersion = async (model: string, signal?: AbortSignal) => {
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

  const complete=Symbol("wait-for-prediction");
  const postPrediction = (
    path: string,
    body: Record<string, unknown>,
    options: { signal?: AbortSignal; retries?: number;[complete]?:ReplicateRunOptions },
  ) =>
    send(
      path,
      {
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
        method: "POST",
        signal: options.signal,
      },
      options.retries ?? 3,0,options[complete],
    );

  /**
   * Starts a prediction. `model` is "owner/name" (an official model, or a
   * community one, whose latest version is found and remembered),
   * "owner/name:version", or a bare version id.
   */
  const create = async (
    model: string,
    input: Record<string, unknown>,
    options: { signal?: AbortSignal; retries?: number;[complete]?:ReplicateRunOptions } = {},
  ) => {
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

  const get = async (id: string, options: { signal?: AbortSignal } = {}) =>
    parseReplicatePrediction(
      await send(
        `/predictions/${encodeURIComponent(id)}`,
        { method: "GET", signal: options.signal },
        3,
      ),
    );

  /** Waits for a prediction already started, cancelling it on timeout or abort. */
  const wait = async (
    prediction: ReplicatePrediction,
    options: ReplicateRunOptions = {},
  ): Promise<ReplicatePrediction> => {
    const deadline = Date.now() + (options.timeoutMs ?? 600_000);
    let latest = prediction;
    options.onUpdate?.(latest);
    try {
      while (!TERMINAL.has(latest.status)) {
        if (Date.now() >= deadline)
          throw new ProviderError({
            message: `Replicate prediction ${latest.id} did not finish in time`,
            provider: PROVIDER,
            retryable: true,
          });
        await sleep(options.pollIntervalMs ?? 2_000, options.signal);
        latest = await get(latest.id, { signal: options.signal });
        options.onUpdate?.(latest);
      }
    } catch (error) {
      await cancel(latest.id);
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
  ) =>
create(model,input,{signal:options.signal,retries:options.retries,[complete]:options});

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
    if (url.startsWith("data:")) {
      const [head = "", data = ""] = url.split(",", 2);

      return {
        data,
        mediaType: head.slice(5).split(";")[0] || "application/octet-stream",
      };
    }
    const response = await fetchImpl(url, { signal: options.signal });
    if (!response.ok)
      throw ProviderError.fromResponse(
        PROVIDER,
        response.status,
        await response.text(),
      );

    return {
      data: Buffer.from(await response.arrayBuffer()).toString("base64"),
      mediaType:
        response.headers.get("content-type")?.split(";")[0] ??
        "application/octet-stream",
    };
  };

  return { cancel, create:(model:string,input:Record<string,unknown>,options?:{signal?:AbortSignal;retries?:number})=>create(model,input,options), download, fileInput, get, latestVersion, run, wait };
};

export type ReplicateClient = ReturnType<typeof replicate>;
