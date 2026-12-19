// What the package saw while it ran, for the checks in `@absolutejs/ai/health`:
// each provider request's outcome, retries, fallbacks, status-page reads, chat
// turns and conversation-store calls, image and video generations.
//
// The log is per process and lives on `globalThis` under a registered symbol.
// The build bundles each entry point (`@absolutejs/ai`, `@absolutejs/ai/openai`,
// …) with its own copy of this module; a module-level variable would give each
// entry a separate log, and a check imported from one entry would never see a
// provider imported from another.

export type AIHealthEvent = {
  at: number;
  /** False only for a failure that counts against the series' health. */
  ok: boolean;
  /** What happened, e.g. "success", "outage", "billing", "authentication". */
  kind: string;
  error?: string;
  /** Extra facts the check shows, e.g. a fallback's from and to models. */
  detail?: Record<string, string>;
};

type AIHealthLog = {
  series: Map<string, AIHealthEvent[]>;
  flags: Set<string>;
  statusMonitor: { intervalMs: number; startedAt: number } | null;
};

const RETENTION_MS = 60 * 60_000;
const MAX_EVENTS = 500;
const MAX_ERROR_LENGTH = 300;
const STATE = Symbol.for("@absolutejs/ai/health-log");

const isLog = (value: unknown): value is AIHealthLog =>
  value instanceof Object &&
  Reflect.get(value, "series") instanceof Map &&
  Reflect.get(value, "flags") instanceof Set;

const log = ((): AIHealthLog => {
  const existing: unknown = Reflect.get(globalThis, STATE);
  if (isLog(existing)) return existing;
  const fresh: AIHealthLog = {
    flags: new Set(),
    series: new Map(),
    statusMonitor: null,
  };
  Reflect.set(globalThis, STATE, fresh);

  return fresh;
})();

/** The error's message, short enough to show on a dashboard. */
export const describeAIError = (error: unknown) => {
  let message = "unknown error";
  if (error instanceof Error) ({ message } = error);
  else if (typeof error === "string") message = error;

  return message.length > MAX_ERROR_LENGTH
    ? `${message.slice(0, MAX_ERROR_LENGTH - 3)}...`
    : message;
};

export const recordAIHealth = (
  series: string,
  event: Omit<AIHealthEvent, "at">,
  now = Date.now(),
) => {
  const events = log.series.get(series) ?? [];
  events.push({ ...event, at: now });
  const cutoff = now - RETENTION_MS;
  const firstKept = events.findIndex((entry) => entry.at >= cutoff);
  if (firstKept > 0) events.splice(0, firstKept);
  if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
  log.series.set(series, events);
};

/** Every event of a series, oldest first. */
export const aiHealthEvents = (series: string): readonly AIHealthEvent[] =>
  log.series.get(series) ?? [];

/** Series whose name starts with `prefix`. */
export const aiHealthSeries = (prefix: string) =>
  [...log.series.keys()].filter((name) => name.startsWith(prefix));

/** Marks a part of the package in use (the chat plugin, say), so its check
 *  exists before anything has happened in it. */
export const markAIFeature = (feature: string) => {
  log.flags.add(feature);
};

export const aiFeatureUsed = (feature: string) => log.flags.has(feature);

export const noteStatusMonitor = (intervalMs: number) => {
  log.statusMonitor = { intervalMs, startedAt: Date.now() };
};

export const stopStatusMonitorNote = () => {
  log.statusMonitor = null;
};

export const statusMonitorState = () => log.statusMonitor;

/** Forgets everything recorded: for tests, and for a process that hosts
 *  several apps and wants each check to start clean. */
export const clearAIHealthLog = () => {
  log.series.clear();
  log.flags.clear();
  log.statusMonitor = null;
};

const wrapsProviderError = (error: unknown) =>
  error instanceof Error &&
  (error.name === "ProviderError" ||
    ("providerError" in error && error.providerError instanceof Error));

/** A streamed turn's outcome. A provider's failure is counted by the provider
 *  check and recorded here without counting; anything else (a tool or hook
 *  that threw, a store that failed mid-turn) counts against turns. */
export const recordAITurn = (error?: unknown) => {
  if (error === undefined) {
    recordAIHealth("turn", { kind: "success", ok: true });

    return;
  }
  const provider = wrapsProviderError(error);
  recordAIHealth("turn", {
    error: describeAIError(error),
    kind: provider ? "provider" : "error",
    ok: provider,
  });
};
