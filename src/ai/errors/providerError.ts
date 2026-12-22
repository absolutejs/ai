// Structured provider error. Replaces the previous `throw new Error("Anthropic
// API error 529: ...")` strings so consumers can classify outages
// programmatically (retryable? which provider? what status?) instead of parsing
// message text. Surfaced both by the retry/circuit-breaker layer and to end
// callers via `instanceof ProviderError`.

// Public status pages (also serve the Atlassian Statuspage JSON API at
// /api/v2/*), keyed by the provider name passed to the factories. Anthropic
// moved theirs to status.claude.com — status.anthropic.com only HTTP-redirects,
// which breaks JSON polling, so we point at the canonical host.
export const PROVIDER_STATUS_PAGES: Record<string, string> = {
  anthropic: "https://status.claude.com",
  gemini: "https://status.cloud.google.com",
  google: "https://status.cloud.google.com",
  openai: "https://status.openai.com",
  openrouter: "https://status.openrouter.ai",
};

// HTTP statuses that mean "the provider is unavailable / overloaded / rate
// limited", i.e. retrying later may succeed — NOT a malformed request. 529 is
// Anthropic's "overloaded". 4xx auth/validation (400/401/403/404/422) are
// deliberately excluded: those are the caller's fault and never self-heal.
const RETRYABLE_STATUSES = new Set([
  408, 409, 425, 429, 500, 502, 503, 504, 529,
]);

// Connection-level failure fingerprints (fetch rejects before any HTTP status).
const CONNECTION_ERROR_PATTERNS = [
  "econnreset",
  "econnrefused",
  "etimedout",
  "enotfound",
  "eai_again",
  "socket hang up",
  "fetch failed",
  "network",
  "terminated",
  "timed out",
  "timeout",
  "and not retryable",
  "no response body",
];

const isAbortError = (err: unknown): boolean =>
  err instanceof Error &&
  (err.name === "AbortError" || /\babort(ed)?\b/i.test(err.message));

/** Public status page for a provider, or null when we don't track one. */
export const providerStatusPage = (provider: string): string | null =>
  PROVIDER_STATUS_PAGES[provider] ?? null;

const BILLING_ERROR_TYPES = new Set([
  "credit_balance_exhausted",
  "insufficient_quota",
  "billing_hard_limit_reached",
  "billing_not_active",
  "insufficient_credits",
]);

export type ProviderErrorInit = {
  provider: string;
  message: string;
  status?: number | null;
  /** Provider-specific error type, e.g. Anthropic's "overloaded_error". */
  type?: string | null;
  retryable: boolean;
  /** No request was sent (for example, a locally blocked provider). */
  notSent?: boolean;
  cause?: unknown;
  /** Provider-native structured details, when the response exposes them. */
  metadata?: Record<string, unknown>;
};

export class LocalProviderValidationError extends Error {}
const codes = new Set([
  ...BILLING_ERROR_TYPES,
  "prediction_failed",
  "rate_limit_exceeded",
  "context_length_exceeded",
  "invalid_request_error",
  "moderation_blocked",
  "provider_unavailable",
  "provider_overloaded",
  "server_error",
  "overloaded_error",
  "authentication_error",
  "invalid_api_key",
  "bad_request",
  "response.failed",
  "response.incomplete",
  "response.error",
  "error",
  "content_filter",
  "insufficient_balance",
  "rate_limit_error",
  "api_error",
  "server",
  "capacity_exhausted",
  "temporarily_unavailable",
]);
function publicMetadata(m: Record<string, unknown>) {
  const safe: Record<string, unknown> = {};
  for (const key of ["code", "type", "error_type"])
    if (typeof m[key] === "string" && codes.has(m[key])) safe[key] = m[key];
  const a = m.availability as Record<string, unknown> | undefined;
  if (a && typeof a.code === "string" && codes.has(a.code))
    safe.availability = { code: a.code, retryable: a.retryable === true };
  return safe;
}
export class ProviderError extends Error {
  readonly provider: string;
  /** HTTP status when the failure carried one; null for connection errors. */
  readonly status: number | null;
  readonly type: string | null;
  /** Whether retrying the same request later could plausibly succeed. */
  readonly retryable: boolean;
  readonly billingUnavailable: boolean;
  readonly notSent: boolean;
  readonly metadata: Record<string, unknown> | undefined;
  /** Provider status page, when known — for surfacing "is it them?" to users. */
  readonly statusPageUrl: string | null;

  constructor(init: ProviderErrorInit) {
    super(
      init.message,
      init.cause === undefined ? undefined : { cause: init.cause },
    );
    this.name = "ProviderError";
    this.provider = init.provider;
    this.status = init.status ?? null;
    this.type =
      init.type ??
      (typeof init.metadata?.code === "string"
        ? init.metadata.code
        : typeof init.metadata?.type === "string"
          ? init.metadata.type
          : null);
    this.billingUnavailable =
      BILLING_ERROR_TYPES.has(this.type ?? "") ||
      init.status === 402 ||
      (init.provider === "anthropic" &&
        init.status === 400 &&
        /credit balance is too low/i.test(
          String(init.metadata?.message ?? init.message),
        ));
    this.notSent = init.notSent === true;
    this.retryable = !this.billingUnavailable && init.retryable;
    if (init.metadata) {
      if (this.type && !codes.has(this.type)) this.type = null;
      this.message =
        "Provider request failed" +
        (this.status ? " (" + this.status + ")" : "");
      this.metadata = publicMetadata(init.metadata);
      const msg = String(init.metadata.message ?? "");
      if (/^prompt is too long: \d+ tokens > \d+ maximum$/u.test(msg))
        this.metadata.message = msg;
      if (/tool_choice[\s\S]*not supported/i.test(msg))
        this.message = "tool_choice not supported";
      if (
        init.provider === "openai" &&
        /multipart|content[- ]type|form-data/i.test(msg)
      )
        this.message = "Unsupported multipart content type";
      if (this.type === "prediction_failed")
        this.message = "Replicate prediction failed: Provider failure";
    }
    this.statusPageUrl = providerStatusPage(init.provider);
  }

  /** Build from a non-2xx HTTP response (status + body text are known). */
  static fromResponse(
    provider: string,
    status: number,
    body: string,
    type?: string | null,
  ): ProviderError {
    let metadata: Record<string, unknown> | undefined;
    try {
      const parsed = JSON.parse(body);
      const details = parsed?.error ?? parsed;
      if (details && typeof details === "object" && !Array.isArray(details))
        metadata = details;
    } catch {
      /* Discard unstructured response bodies. */
    }
    return new ProviderError({
      metadata,
      message: `Provider request failed (${status})`,
      provider,
      retryable: RETRYABLE_STATUSES.has(status),
      status,
      type: type ?? null,
    });
  }

  /**
   * Normalize any thrown value into a ProviderError. Passes existing
   * ProviderErrors through unchanged; classifies connection errors and
   * status-bearing message strings; rethrows aborts to the caller (an aborted
   * request is the caller's intent, never a provider outage).
   */
  static from(err: unknown, provider: string): ProviderError {
    if (err instanceof ProviderError) return err;
    if (isProviderError(err))
      return new ProviderError({
        provider: err.provider,
        message: err.message,
        status: err.status,
        type: err.type,
        retryable: err.retryable,
        notSent: err.notSent,
        metadata: err.metadata,
        cause: err,
      });
    if (isAbortError(err)) throw err;

    const rawMessage = err instanceof Error ? err.message : String(err ?? "");
    const lower = rawMessage.toLowerCase();

    const statusMatch = lower.match(/api error\s+(\d{3})/);
    const status = statusMatch ? Number(statusMatch[1]) : null;

    const retryable =
      (status !== null && RETRYABLE_STATUSES.has(status)) ||
      (status === null &&
        CONNECTION_ERROR_PATTERNS.some((pattern) => lower.includes(pattern)));

    return new ProviderError({
      message:
        err instanceof LocalProviderValidationError
          ? err.message
          : "Provider request failed",
      provider,
      retryable,
      status,
    });
  }
}

const capitalize = (value: string): string =>
  value.charAt(0).toUpperCase() + value.slice(1);

/** Provider entrypoints are independently bundled; preserve their error contract. */
export const isProviderError = (error: unknown): error is ProviderError =>
  error instanceof Error &&
  error.name === "ProviderError" &&
  "provider" in error &&
  typeof error.provider === "string" &&
  "status" in error &&
  (error.status === null || typeof error.status === "number") &&
  "retryable" in error &&
  typeof error.retryable === "boolean" &&
  "billingUnavailable" in error &&
  typeof error.billingUnavailable === "boolean" &&
  "notSent" in error &&
  typeof error.notSent === "boolean";
