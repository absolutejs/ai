import { spendCall, SpendBlocked } from "@absolutejs/billing/spend";
import { ProviderError, isProviderError } from "./errors/providerError";
import { AIInputError, capacityJson } from "./inputCapacity";

const transientCodes = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
]);
const diagnosticCodes = new Set([
  ...transientCodes,
  "ENOTFOUND",
  "ABORT_ERR",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_HAS_EXPIRED",
]);
const transportCode = (error: unknown): string | undefined => {
  for (
    let depth = 0;
    depth < 8 && error instanceof Error;
    depth++, error = error.cause
  ) {
    if (
      "code" in error &&
      typeof error.code === "string" &&
      diagnosticCodes.has(error.code)
    )
      return error.code;
  }
  return undefined;
};
const safeProviderTypes = new Set([
  "invalid_request_error",
  "authentication_error",
  "permission_error",
  "not_found_error",
  "rate_limit_error",
  "overloaded_error",
  "api_error",
  "credit_balance_exhausted",
  "insufficient_quota",
  "billing_hard_limit_reached",
  "billing_not_active",
  "insufficient_credits",
]);
export type AIInputPreflightOperation = "count_tokens" | "model_limits";
/** A failed capacity lookup, before generation. Never evidence of a billable response. */
export class AIInputPreflightError extends AIInputError {
  readonly generationStarted = false;
  constructor(
    readonly provider: string,
    readonly model: string,
    readonly operation: AIInputPreflightOperation,
    readonly attempts: number,
    readonly transportCode: string | undefined,
    readonly status: number | undefined,
    readonly retryable: boolean,
    readonly billingUnavailable: boolean,
    requestId?: string,
    readonly providerErrorType?: string,
    readonly preflightReason?:
      | "unsupported_tool_choice"
      | "provider_rejected_request",
  ) {
    const message = `${provider} ${operation} preflight failed before generation${preflightReason ? ` (${preflightReason})` : ""}`;
    super(
      "capacity_unavailable",
      message,
      status,
      requestId,
      new ProviderError({
        provider,
        message,
        status,
        retryable,
        type: billingUnavailable
          ? "credit_balance_exhausted"
          : providerErrorType,
      }),
    );
    this.name = "AIInputPreflightError";
  }
}
/** Works across independently bundled provider entrypoints. */
export const isAIInputPreflightError = (
  error: unknown,
): error is AIInputPreflightError =>
  error instanceof Error &&
  error.name === "AIInputPreflightError" &&
  "generationStarted" in error &&
  error.generationStarted === false &&
  "operation" in error &&
  (error.operation === "count_tokens" || error.operation === "model_limits") &&
  "provider" in error &&
  typeof error.provider === "string" &&
  "model" in error &&
  typeof error.model === "string" &&
  "attempts" in error &&
  Number.isInteger(error.attempts);

/** Retry only idempotent capacity requests, under one shared deadline. */
export const requestInputPreflight = async (options: {
  provider: string;
  model: string;
  operation: AIInputPreflightOperation;
  payload?: unknown;
  signal?: AbortSignal;
  request: (signal: AbortSignal) => Promise<Response>;
}) => {
  const deadline = AbortSignal.timeout(15_000);
  const signal = options.signal
    ? AbortSignal.any([options.signal, deadline])
    : deadline;
  for (let attempt = 1; ; attempt++) {
    options.signal?.throwIfAborted();
    try {
      signal.throwIfAborted();
      return await spendCall(
        {
          kind: "context",
          route: options.provider,
          input: {
            model: options.model,
            operation: options.operation,
            payload: options.payload,
          },
        },
        async () =>
          capacityJson(await options.request(signal), options.provider),
      );
    } catch (error) {
      options.signal?.throwIfAborted();
      if (error instanceof SpendBlocked) throw error;
      const code = transportCode(error);
      const capacityError = error instanceof AIInputError ? error : undefined;
      const providerError = isProviderError(error)
        ? error
        : capacityError?.providerError;
      const retryable = code
        ? transientCodes.has(code)
        : providerError?.retryable === true;
      if (!retryable || signal.aborted || attempt >= 3)
        throw new AIInputPreflightError(
          options.provider,
          options.model,
          options.operation,
          attempt,
          deadline.aborted ? "ETIMEDOUT" : code,
          providerError?.status ?? undefined,
          retryable,
          providerError?.billingUnavailable === true,
          capacityError?.requestId,
          providerError?.type && safeProviderTypes.has(providerError.type)
            ? providerError.type
            : undefined,
          providerError?.status === 400 &&
            /tool_choice[\s\S]*not supported/i.test(providerError.message)
            ? "unsupported_tool_choice"
            : providerError?.status !== null &&
                providerError?.status !== undefined &&
                providerError.status >= 400 &&
                providerError.status < 500 &&
                !retryable &&
                !providerError.billingUnavailable
              ? "provider_rejected_request"
              : undefined,
        );
      // Backoff remains inside the same total timeout and respects cancellation.
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", finish);
          resolve();
        };
        const timer = setTimeout(finish, attempt * 100);
        signal.addEventListener("abort", finish, { once: true });
        if (signal.aborted) finish();
      });
    }
  }
};
