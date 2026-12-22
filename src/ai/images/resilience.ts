import { SpendBlocked, spendCall } from "@absolutejs/billing/spend";
import { ProviderError } from "../errors/providerError";
import type { AIImageProvider, AIImageRequest } from "./types";

export type ImageResilienceOptions = {
  /** Attempts after the first; 2 when omitted. */
  retries?: number;
  /** Backoff before the first retry, doubling after; 1 s when omitted. */
  baseDelayMs?: number;
  /** Longest one attempt may take; 120 s when omitted. Image models are slow. */
  attemptTimeoutMs?: number;
};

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

const attemptSignal = (timeoutMs: number, caller?: AbortSignal) => {
  const timeout = AbortSignal.timeout(timeoutMs);

  return caller ? AbortSignal.any([caller, timeout]) : timeout;
};

/**
 * Retries an image provider's transient failures (rate limits, overload,
 * dropped connections, an attempt that ran out of time) with backoff, and
 * nothing else: a refusal, a bad request or an exhausted account fails at
 * once. The caller's own abort always wins.
 */
export const withImageResilience = (
  provider: AIImageProvider,
  options: ImageResilienceOptions = {},
): AIImageProvider => {
  const retries = Math.max(0, options.retries ?? 2);
  const baseDelayMs = options.baseDelayMs ?? 1_000;
  const timeoutMs = options.attemptTimeoutMs ?? 120_000;
  const attempt = async (
    request: AIImageRequest,
    attemptNo: number,
  ): ReturnType<AIImageProvider["generate"]> => {
    try {
      const call = () =>
        provider.generate({
          ...request,
          signal: attemptSignal(timeoutMs, request.signal),
        });
      return await (Reflect.get(
        provider.generate,
        Symbol.for("@absolutejs/ai/image-spend/1"),
      )
        ? call()
        : spendCall(
            { kind: "image", route: provider.name, input: request },
            call,
          ));
    } catch (error) {
      if (error instanceof SpendBlocked || request.signal?.aborted) throw error;
      const timedOut =
        error instanceof Error &&
        (error.name === "TimeoutError" || error.name === "AbortError");
      const failure = timedOut
        ? new ProviderError({
            cause: error,
            message: `${provider.name} image request timed out after ${timeoutMs} ms`,
            provider: provider.name,
            retryable: true,
          })
        : ProviderError.from(error, provider.name);
      // A composite provider may already have completed and settled an earlier step.
      if (
        Reflect.get(
          provider.generate,
          Symbol.for("@absolutejs/ai/image-spend/1"),
        ) &&
        !(provider.name === "openai" && failure.status === 429)
      )
        throw failure;
      if (!failure.retryable || attemptNo >= retries) throw failure;
      await sleep(baseDelayMs * 2 ** attemptNo, request.signal);

      return attempt(request, attemptNo + 1);
    }
  };

  return { generate: (request) => attempt(request, 0), name: provider.name };
};
