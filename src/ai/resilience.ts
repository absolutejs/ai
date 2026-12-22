import { capacity, markCapacity } from "./spend";
import { SpendBlocked } from "@absolutejs/billing/spend";
import { delegates, dispatch } from "./spend";
import { isProviderError } from "./errors/providerError";
import type {
  AIChunk,
  AIProviderConfig,
  AIProviderStreamParams,
} from "../../types/ai";
import { ProviderError, providerStatusPage } from "./errors/providerError";
import { recordAIHealth } from "./healthLog";

// Resilience layer wrapped around every provider (via instrumentAIProvider).
// Two behaviours, both automatic:
//
//  1. Bounded retry with exponential backoff on TRANSIENT failures that happen
//     before any chunk is emitted (connection drops, 429/5xx/529). Retrying is
//     only safe pre-first-chunk — once text has streamed to the consumer a retry
//     would duplicate output, so mid-stream failures are surfaced, never retried.
//
//  2. A per-provider circuit breaker. After enough consecutive request failures
//     the circuit OPENS and further calls fail fast (no hammering a provider
//     that's down) until a cooldown elapses, then a single half-open probe
//     decides whether to close. State is exposed via getProviderHealth().
//
// NOTE: state is per-process. Across multiple server instances each process
// keeps its own view — this is best-effort local protection, not a distributed
// breaker. Authoritative "is the provider down" should come from their status
// page; this just stops one process from flogging a dead endpoint.

export type ResilienceConfig = {
  /** Max retry attempts AFTER the first try (so total tries = maxRetries + 1). */
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Consecutive failed requests before the circuit opens. */
  failureThreshold: number;
  /** How long the circuit stays open before allowing a half-open probe. */
  openMs: number;
};

const DEFAULT_CONFIG: ResilienceConfig = {
  baseDelayMs: 500,
  failureThreshold: 4,
  maxDelayMs: 8000,
  maxRetries: 2,
  openMs: 30_000,
};

/** Override the global resilience defaults (retry counts, breaker thresholds). */
export const configureProviderResilience = (
  partial: Partial<ResilienceConfig>,
): void => {
  state.config = { ...state.config, ...partial };
};

type CircuitState = "closed" | "open" | "half-open";

// Externally-supplied availability (e.g. from a status-page monitor). When a
// provider's API is reported down, the breaker trips PROACTIVELY — no warmup of
// real user-facing failures needed.
type ExternalStatus = {
  available: boolean;
  /** Statuspage indicator, e.g. "major_outage" | "operational" | "unknown". */
  indicator: string;
  reason: string;
  checkedAt: number;
};

type HealthRecord = {
  state: CircuitState;
  consecutiveFailures: number;
  lastFailureAt: number | null;
  lastSuccessAt: number | null;
  nextProbeAt: number | null;
  lastError: {
    status: number | null;
    type: string | null;
    message: string;
  } | null;
  external: ExternalStatus | null;
};

type ResilienceState = {
  config: ResilienceConfig;
  health: Map<string, HealthRecord>;
};

// One breaker per process, shared by every bundled copy of this module: each
// entry point (`@absolutejs/ai`, `@absolutejs/ai/anthropic`, …) inlines its own
// copy, so a module-level map left a provider imported from a subpath invisible
// to getProviderHealth and setProviderAvailability imported from the root.
const STATE = Symbol.for("@absolutejs/ai/resilience");

const isState = (value: unknown): value is ResilienceState =>
  value instanceof Object &&
  Reflect.get(value, "health") instanceof Map &&
  Reflect.get(value, "config") instanceof Object;

const state = ((): ResilienceState => {
  const existing: unknown = Reflect.get(globalThis, STATE);
  if (isState(existing)) return existing;
  const fresh: ResilienceState = {
    config: { ...DEFAULT_CONFIG },
    health: new Map(),
  };
  Reflect.set(globalThis, STATE, fresh);

  return fresh;
})();
const { health } = state;

const recordFor = (provider: string): HealthRecord => {
  const existing = health.get(provider);
  if (existing) return existing;
  const fresh: HealthRecord = {
    consecutiveFailures: 0,
    external: null,
    lastError: null,
    lastFailureAt: null,
    lastSuccessAt: null,
    nextProbeAt: null,
    state: "closed",
  };
  health.set(provider, fresh);

  return fresh;
};

/**
 * Feed externally-observed provider availability (typically from a status-page
 * monitor) into the breaker. A report of `available: false` makes the provider
 * fail fast immediately; `available: true` clears the external block (the
 * reactive breaker still governs real failures).
 */
export const setProviderAvailability = (
  provider: string,
  status: { available: boolean; indicator?: string; reason?: string },
): void => {
  const record = recordFor(provider);
  record.external = {
    available: status.available,
    checkedAt: Date.now(),
    indicator:
      status.indicator ?? (status.available ? "operational" : "unknown"),
    reason: status.reason ?? "",
  };
};

/** Forgets every provider's breaker state: for tests, and for a process
 *  that hosts several apps and wants each to start clean. */
export const resetProviderHealth = (): void => {
  health.clear();
};

const noteSuccess = (provider: string): void => {
  const record = recordFor(provider);
  record.state = "closed";
  record.consecutiveFailures = 0;
  record.nextProbeAt = null;
  record.lastError = null;
  record.lastSuccessAt = Date.now();
};

const noteFailure = (provider: string, error: ProviderError): void => {
  const record = recordFor(provider);
  record.consecutiveFailures += 1;
  record.lastFailureAt = Date.now();
  record.lastError = {
    message: error.message,
    status: error.status,
    type: error.type,
  };
  if (record.consecutiveFailures >= state.config.failureThreshold) {
    record.state = "open";
    record.nextProbeAt = Date.now() + state.config.openMs;
  }
};

export type ProviderHealth = {
  provider: string;
  /**
   * True when the provider is usable: circuit closed AND not reported down by
   * an external status monitor.
   */
  healthy: boolean;
  state: CircuitState;
  consecutiveFailures: number;
  lastFailureAt: number | null;
  lastSuccessAt: number | null;
  /** When the breaker will next allow a probe (epoch ms), if open. */
  nextRetryAt: number | null;
  lastError: {
    status: number | null;
    type: string | null;
    message: string;
  } | null;
  statusPageUrl: string | null;
  /** Latest externally-observed status (e.g. status page), if any. */
  external: ExternalStatus | null;
};

const snapshot = (provider: string, record: HealthRecord): ProviderHealth => ({
  consecutiveFailures: record.consecutiveFailures,
  external: record.external,
  healthy: record.state === "closed" && record.external?.available !== false,
  lastError: record.lastError,
  lastFailureAt: record.lastFailureAt,
  lastSuccessAt: record.lastSuccessAt,
  nextRetryAt: record.nextProbeAt,
  provider,
  state: record.state,
  statusPageUrl: providerStatusPage(provider),
});

/**
 * Inspect provider health as tracked by the circuit breaker. Pass a provider
 * name for one snapshot, or omit to get every provider seen this process.
 */
export function getProviderHealth(provider: string): ProviderHealth;
export function getProviderHealth(): ProviderHealth[];
export function getProviderHealth(
  provider?: string,
): ProviderHealth | ProviderHealth[] {
  if (provider !== undefined) return snapshot(provider, recordFor(provider));

  return [...health.entries()].map(([name, record]) => snapshot(name, record));
}

const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;

/* What a failed request says about the provider. A bad key, a missing
 * permission, an unknown model and an exhausted account fail every request
 * until someone fixes them; an outage is the provider's and passes; anything
 * else (a malformed or oversized request) is the app's own request and says
 * nothing about the provider, so it is recorded but not counted. */
export const providerOutcome = (error: ProviderError) => {
  const base = { error: error.message };
  if (error.billingUnavailable) return { ...base, kind: "billing", ok: false };
  if (error.status === HTTP_UNAUTHORIZED)
    return { ...base, kind: "authentication", ok: false };
  if (error.status === HTTP_FORBIDDEN)
    return { ...base, kind: "permission", ok: false };
  if (error.status === HTTP_NOT_FOUND)
    return { ...base, kind: "model", ok: false };
  if (error.retryable) return { ...base, kind: "outage", ok: false };

  return { ...base, kind: "request", ok: true };
};

const backoffDelay = (attempt: number): number => {
  const exponential = state.config.baseDelayMs * 2 ** attempt;
  const capped = Math.min(exponential, state.config.maxDelayMs);
  // Full jitter: spread retries so concurrent callers don't reconnect in lockstep.
  return Math.round(capped / 2 + (Math.random() * capped) / 2);
};

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("aborted"));

      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

const circuitOpen = (provider: string): ProviderError | null => {
  const record = recordFor(provider);

  // Proactive trip: an external monitor (status page) reported the API down, so
  // fail fast without waiting to accumulate real user-facing failures.
  if (record.external && !record.external.available) {
    return new ProviderError({
      message: `${provider} API is reported down${record.external.reason ? `: ${record.external.reason}` : ""}`,
      provider,
      retryable: true,
      notSent: true,
      status: null,
      type: record.external.indicator,
    });
  }

  if (record.state !== "open") return null;
  if (record.nextProbeAt !== null && Date.now() >= record.nextProbeAt) {
    // Cooldown elapsed: allow a single probe through.
    record.state = "half-open";

    return null;
  }
  const detail = record.lastError?.message ?? "recent failures";

  return new ProviderError({
    message: `${provider} is temporarily unavailable (circuit open after ${record.consecutiveFailures} failures): ${detail}`,
    provider,
    retryable: true,
    notSent: true,
    status: record.lastError?.status ?? null,
    type: record.lastError?.type ?? null,
  });
};

/**
 * Wrap a provider with retry + circuit-breaker behaviour. The returned config
 * has the same `stream(params) => AsyncIterable<AIChunk>` shape.
 */
export const withResilience = (
  provider: AIProviderConfig,
  providerName = "unknown",
): AIProviderConfig => {
  // Billing availability belongs to this configured provider/credential, not
  // every account using the same vendor. Permit one probe after cooldown.
  let billingFailure: ProviderError | null = null;
  let billingRetryAt = 0;
  let billingProbe = false;
  const inspectAvailable = async <T>(inspect: () => Promise<T>): Promise<T> => {
    if (billingFailure && Date.now() < billingRetryAt) {
      throw new ProviderError({
        provider: providerName,
        message: "Provider billing is unavailable",
        type: billingFailure.type,
        status: billingFailure.status,
        metadata: billingFailure.metadata,
        retryable: false,
        notSent: true,
      });
    }
    try {
      return await inspect();
    } catch (error) {
      const nested =
        error instanceof Error && "providerError" in error
          ? error.providerError
          : error;
      if (isProviderError(nested) && nested.billingUnavailable) {
        billingFailure = ProviderError.from(nested, providerName);
        billingRetryAt = Date.now() + billingCooldownMs;
      }
      throw error;
    }
  };
  const billingCooldownMs = 5 * 60_000;
  const attempt = async function* (
    params: AIProviderStreamParams,
    attemptNo: number,
  ): AsyncIterable<AIChunk> {
    let yielded = false;
    try {
      for await (const chunk of dispatch(provider, params, providerName)) {
        yielded = true;
        yield chunk;
      }
      billingFailure = null;
      billingProbe = false;
      noteSuccess(providerName);
      recordAIHealth(`provider:${providerName}`, { kind: "success", ok: true });
    } catch (err) {
      if (err instanceof SpendBlocked) throw err;
      // Aborts are the caller's intent — propagate without touching health.
      const providerError = ProviderError.from(err, providerName);
      if (providerError.billingUnavailable) {
        billingFailure = providerError;
        billingRetryAt = Date.now() + billingCooldownMs;
      }
      billingProbe = false;
      const canRetry =
        !yielded &&
        providerError.retryable &&
        attemptNo <
          (params.maxRetries === undefined
            ? state.config.maxRetries
            : Math.max(
                0,
                Math.min(state.config.maxRetries, params.maxRetries),
              )) &&
        !params.signal?.aborted;

      if (canRetry) {
        recordAIHealth(`retry:${providerName}`, {
          error: providerError.message,
          kind: "retry",
          ok: true,
        });
        await sleep(backoffDelay(attemptNo), params.signal);
        yield* attempt(params, attemptNo + 1);

        return;
      }

      // A circuit breaker represents provider availability. Local validation,
      // authentication, and other non-retryable request errors do not indicate
      // an outage and must not poison health shared by later requests.
      if (providerError.retryable) noteFailure(providerName, providerError);
      if (!params.signal?.aborted)
        recordAIHealth(
          `provider:${providerName}`,
          providerOutcome(providerError),
        );
      throw providerError;
    } finally {
      billingProbe = false;
    }
  };

  return markCapacity(
    delegates({
      ...provider,
      ...(provider.inputCapacity
        ? {
            inputCapacity: {
              ...provider.inputCapacity,
              getLimits: (params) =>
                inspectAvailable(() =>
                  capacity(provider, params, "getLimits", () =>
                    provider.inputCapacity!.getLimits(params),
                  ),
                ),
              countTokens: (params) =>
                inspectAvailable(() =>
                  capacity(provider, params, "countTokens", () =>
                    provider.inputCapacity!.countTokens(params),
                  ),
                ),
            },
          }
        : {}),
      stream: async function* (params: AIProviderStreamParams) {
        // Fail fast while the breaker is open — don't count this as a new failure
        // (no request was made); nextProbeAt already governs the cooldown.
        if (billingFailure && (Date.now() < billingRetryAt || billingProbe)) {
          const failure = billingFailure;
          throw new ProviderError({
            provider: providerName,
            message: "Provider billing is unavailable",
            type: failure.type,
            status: failure.status,
            metadata: failure.metadata,
            retryable: false,
            notSent: true,
          });
        }
        const tripped = circuitOpen(providerName);
        if (tripped) {
          throw tripped;
        }

        if (billingFailure) billingProbe = true;
        yield* attempt(params, 0);
      },
    }),
  );
};
