import { providerJson } from "./providerBody";
import { capacity } from "./spend";
import { ProviderError, isProviderError } from "./errors/providerError";
import type { AIProviderConfig, AIProviderStreamParams } from "../../types/ai";

/** Provider-reported limits. Some providers have separate input/output windows. */
export type AIModelLimits = {
  maxInputTokens: number;
  maxOutputTokens: number;
  contextWindowTokens?: number;
};
export type AIInputCapacity = {
  limits: AIModelLimits;
  inputTokens: number;
  outputTokens: number;
  availableInputTokens: number;
  /** Caller-input counts exclude hosted tool definitions and future hosted results.
   * Provider admission still validates the complete request. */
  inputTokenScope: "request" | "caller-input";
  /** Whether the counted scope fits; not a full hosted-workload guarantee. */
  fits: boolean;
};
export class AIInputError extends Error {
  constructor(
    public readonly code:
      | "capacity_unavailable"
      | "input_too_large"
      | "unsupported_content",
    message: string,
    public readonly providerStatus?: number,
    public readonly requestId?: string,
    public readonly providerError?: ProviderError,
  ) {
    super(message);
    this.name = "AIInputError";
  }
}
export const positiveTokenLimit = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    throw new AIInputError(
      "capacity_unavailable",
      "The provider did not supply a valid model limit.",
    );
  return value;
};
export const inputTokenCount = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new AIInputError(
      "capacity_unavailable",
      "The provider did not supply a valid token count.",
    );
  return value;
};

/** No character/token conversion guesses. Includes the serialized prompt and tools. */
export const inspectAIInput = async (
  provider: AIProviderConfig,
  params: AIProviderStreamParams,
): Promise<AIInputCapacity> => {
  params.signal?.throwIfAborted();
  if (!provider.inputCapacity)
    throw new AIInputError(
      "capacity_unavailable",
      "This provider does not expose model capacity and token counting.",
    );
  const [limits, tokens] = await Promise.all([
    capacity(provider, params, "getLimits", () =>
      provider.inputCapacity!.getLimits(params),
    ),
    capacity(provider, params, "countTokens", () =>
      provider.inputCapacity!.countTokens(params),
    ),
  ]).catch((error: unknown) => {
    // Provider subpaths may bundle their own AIInputError constructor. Preserve
    // the high-level error contract instead of leaking a different class copy.
    if (
      error instanceof Error &&
      error.name === "AIInputError" &&
      "code" in error &&
      (error.code === "capacity_unavailable" ||
        error.code === "input_too_large" ||
        error.code === "unsupported_content")
    )
      throw new AIInputError(
        error.code,
        error.message,
        "providerStatus" in error && typeof error.providerStatus === "number"
          ? error.providerStatus
          : undefined,
        "requestId" in error && typeof error.requestId === "string"
          ? error.requestId
          : undefined,
        "providerError" in error && isProviderError(error.providerError)
          ? ProviderError.from(
              error.providerError,
              error.providerError.provider,
            )
          : undefined,
      );
    throw error;
  });
  const inputTokens = inputTokenCount(tokens);
  const outputTokens = positiveTokenLimit(
    provider.inputCapacity.outputTokens?.(params) ??
      params.maxTokens ??
      limits.maxOutputTokens,
  );
  const maxInputTokens = positiveTokenLimit(limits.maxInputTokens);
  const maxOutputTokens = positiveTokenLimit(limits.maxOutputTokens);
  const availableInputTokens = Math.max(
    0,
    Math.min(
      maxInputTokens,
      limits.contextWindowTokens === undefined
        ? maxInputTokens
        : positiveTokenLimit(limits.contextWindowTokens) - outputTokens,
    ),
  );
  return {
    limits,
    inputTokens,
    inputTokenScope: provider.inputCapacity.countScope?.(params) ?? "request",
    outputTokens,
    availableInputTokens,
    fits:
      outputTokens <= maxOutputTokens && inputTokens <= availableInputTokens,
  };
};

/** Cache metadata per provider instance; use a zero TTL with rotating auth/headers. never cache failures. */
export const cacheModelLimits = (
  load: (params: AIProviderStreamParams) => Promise<AIModelLimits>,
  ttlMs = 300_000,
) => {
  const cache = new Map<string, { at: number; limits: AIModelLimits }>();
  return async (params: AIProviderStreamParams) => {
    const entry = cache.get(params.model);
    if (entry && Date.now() - entry.at < ttlMs) return entry.limits;
    const limits = await load(params);
    positiveTokenLimit(limits.maxInputTokens);
    positiveTokenLimit(limits.maxOutputTokens);
    if (cache.size >= 100) cache.clear();
    cache.set(params.model, { at: Date.now(), limits });
    return limits;
  };
};

export const capacityJson = async (
  response: Response,
  provider = "unknown",
): Promise<Record<string, unknown>> => {
  if (!response.ok) {
    // Retain the provider's reason (billing/auth/rate limit), not the request
    // payload or headers. Callers need this to distinguish actionable failures.
    const payload: unknown = await providerJson(response).catch(
      () => undefined,
    );
    const record =
      payload && typeof payload === "object" && !Array.isArray(payload)
        ? (payload as Record<string, unknown>)
        : undefined;
    const providerError = record?.error;
    const nested =
      providerError &&
      typeof providerError === "object" &&
      !Array.isArray(providerError)
        ? (providerError as Record<string, unknown>)
        : undefined;
    const message = nested?.message ?? record?.message;
    const detail =
      typeof message === "string" && /credit balance is too low/i.test(message)
        ? "Credit balance is too low"
        : undefined;
    const id =
      response.headers.get("request-id") ??
      response.headers.get("x-request-id") ??
      record?.request_id;
    throw new AIInputError(
      "capacity_unavailable",
      `Model capacity request failed (${response.status}).${detail ? ` ${detail}` : ""}`,
      response.status,
      typeof id === "string" ? id.slice(0, 200) : undefined,
      ProviderError.fromResponse(
        provider,
        response.status,
        JSON.stringify({ error: nested ?? record ?? {} }),
      ),
    );
  }
  const value: unknown = await providerJson(response);
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new AIInputError(
      "capacity_unavailable",
      "Model capacity response was invalid.",
    );
  return value as Record<string, unknown>;
};
