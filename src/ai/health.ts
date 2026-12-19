/**
 * `@absolutejs/ai/health` — the AI package's own health checks, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it: what it is called, what a failure means for the people using the app,
 * and whether the public sees it.
 *
 *   const checker = createHealthChecker({ checks: createAIHealthChecks() });
 *
 * Nothing to wire: every provider, fallback, status-page read, streamed turn,
 * chat-store call and image or video generation is recorded as it happens,
 * whichever entry point it was imported from. Quiet is never broken: a process
 * that has not called a provider yet has no evidence against it and passes.
 * A check fails on what happened: a provider refusing the app's key, an
 * account out of credit, an outage, a store that keeps failing.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  aiFeatureUsed,
  aiHealthEvents,
  aiHealthSeries,
  statusMonitorState,
  type AIHealthEvent,
} from "./healthLog";
import { getProviderHealth } from "./resilience";

export { clearAIHealthLog, type AIHealthEvent } from "./healthLog";

export type AIHealthCheckName =
  | "ai_providers"
  | "ai_status_pages"
  | "ai_turns"
  | "ai_conversation_store"
  | "ai_media";

export type AIHealthOptions = {
  /** Public name of the AI features. Default `'AI responses'`. */
  title?: string;
  /** Suggested status page heading for the public checks. */
  group?: string;
  /** The window failures are counted over. Default 5 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3. */
  failAfter?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Providers kept as backups: their failure warns, it does not fail. */
  backupProviders?: readonly string[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<Record<AIHealthCheckName, Partial<HealthDescription>>>;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/ai";
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 5 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
/* A status poll is due once per interval; this many missed means it stopped. */
const MISSED_POLLS = 3;

/* Failures that last until someone changes the configuration. */
const BLOCKING: Record<string, string> = {
  authentication: "refuses the API key",
  billing: "account is out of credit",
  model: "does not have the requested model",
  permission: "key lacks permission",
};

const pass = (
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status: "pass", ...(observed && { observed }) });

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

/** Counted failures since the last success, newest last. */
const failuresInRow = (events: readonly AIHealthEvent[]) => {
  let count = 0;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event?.kind === "success") break;
    if (event && !event.ok) count += 1;
  }

  return count;
};

/** The configuration failure still in force: the newest counted failure is
 *  one of BLOCKING's kinds and nothing has succeeded since. */
const blockedBy = (events: readonly AIHealthEvent[]) => {
  const last = events.findLast(
    (event) => event.kind === "success" || !event.ok,
  );

  return last && !last.ok && last.kind in BLOCKING ? last : undefined;
};

const plural = (count: number, word: string) =>
  `${count} ${word}${count === 1 ? "" : "s"}`;

export const createAIHealthChecks = (options: AIHealthOptions = {}) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const backups = new Set(options.backupProviders ?? []);
  const minutes = `${windowMs / MINUTE} min`;
  const inWindow = (events: readonly AIHealthEvent[]) =>
    events.filter((event) => event.at >= now() - windowMs);

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: AIHealthCheckName,
    description: HealthDescription,
    check: () => CheckResult,
  ) =>
    checks.push({
      check: async () => check(),
      describe: {
        source: SOURCE,
        ...(options.group &&
          description.audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
      },
      kind: "readiness",
      name,
    });

  add(
    "ai_providers",
    {
      audience: "public",
      impact: "partial_outage",
      summary:
        "Answers from the AI model fail: its provider is down, refuses the app's key, or the account is out of credit.",
      title: options.title ?? "AI responses",
    },
    () => {
      const breakers = new Map(
        getProviderHealth().map((health) => [health.provider, health]),
      );
      /* Only providers the app has called: the status watch reads providers
       * the app may never use, and their outages are not the app's. */
      const names = new Set([
        ...[...breakers.values()]
          .filter(
            (health) =>
              health.lastSuccessAt !== null || health.lastFailureAt !== null,
          )
          .map((health) => health.provider),
        ...aiHealthSeries("provider:").map((series) =>
          series.slice("provider:".length),
        ),
      ]);
      const fallbacks = inWindow(aiHealthEvents("fallback"));
      const providers = [...names].sort().map((name) => {
        const events = aiHealthEvents(`provider:${name}`);
        const recent = inWindow(events);
        const breaker = breakers.get(name);
        const blocked = blockedBy(events);
        const row = failuresInRow(events);
        const reportedDown = breaker?.external?.available === false;
        let problem: string | undefined;
        if (blocked)
          problem = `${name} ${BLOCKING[blocked.kind] ?? blocked.kind} (${blocked.error ?? ""})`;
        else if (reportedDown)
          problem = `${name} is reported down by its status page${breaker?.external?.reason ? `: ${breaker.external.reason}` : ""}`;
        else if (breaker && breaker.state !== "closed")
          problem = `${name} is failing: the last ${plural(breaker.consecutiveFailures, "request")} failed (${breaker.lastError?.message ?? ""})`;
        else if (row >= failAfter)
          problem = `${name} is failing: the last ${plural(row, "request")} failed (${events.findLast((event) => !event.ok)?.error ?? ""})`;
        const failed = recent.filter((event) => !event.ok);

        return {
          backup: backups.has(name),
          circuit: breaker?.state ?? "closed",
          failed: failed.length,
          fallbacksAway: fallbacks.filter(
            (event) => event.detail?.provider === name,
          ).length,
          lastError: failed.at(-1)?.error,
          name,
          problem,
          retries: inWindow(aiHealthEvents(`retry:${name}`)).length,
          statusPage: breaker?.external?.indicator,
          succeeded: recent.filter((event) => event.kind === "success").length,
        };
      });
      const observed: Record<string, unknown> = {
        fallbacks: fallbacks.length,
        providers,
      };
      const broken = providers.filter((provider) => provider.problem);
      /* A broken backup, or a provider the app already falls back from, still
       * leaves people answered: the team should know, the page need not fail. */
      const failing = broken.filter(
        (provider) => !provider.backup && provider.fallbacksAway === 0,
      );
      if (failing.length > 0)
        return verdict(
          "fail",
          failing.map((provider) => provider.problem).join("; "),
          observed,
        );
      if (broken.length > 0)
        return verdict(
          "warn",
          broken
            .map((provider) =>
              provider.fallbacksAway > 0
                ? `${provider.problem}; answering through fallback`
                : `${provider.problem} (backup)`,
            )
            .join("; "),
          observed,
        );
      const flaky = providers.filter((provider) => provider.failed > 0);
      if (flaky.length > 0)
        return verdict(
          "warn",
          flaky
            .map(
              (provider) =>
                `${provider.name}: ${plural(provider.failed, "failed request")} in ${minutes}, recovering (${provider.lastError ?? ""})`,
            )
            .join("; "),
          observed,
        );
      if (fallbacks.length > 0)
        return verdict(
          "warn",
          `${plural(fallbacks.length, "request")} fell back to another model in ${minutes}`,
          observed,
        );

      return pass(
        providers.length === 0 ? "no requests yet" : "providers answering",
        observed,
      );
    },
  );

  if (statusMonitorState())
    add(
      "ai_status_pages",
      {
        impact: "degraded",
        summary:
          "Provider status pages are not being read, so an outage is found by failing real requests instead of ahead of them.",
        title: "Provider status watch",
      },
      () => {
        const monitor = statusMonitorState();
        if (!monitor)
          return pass("status watch stopped by the app", { running: false });
        const providers = getProviderHealth().filter(
          (health) => health.external,
        );
        const lastRead = Math.max(
          monitor.startedAt,
          ...providers.map((health) => health.external?.checkedAt ?? 0),
        );
        const unreadable = aiHealthSeries("status-page:").flatMap((series) => {
          const last = aiHealthEvents(series).at(-1);

          return last && !last.ok
            ? [
                {
                  error: last.error,
                  provider: series.slice("status-page:".length),
                },
              ]
            : [];
        });
        const observed: Record<string, unknown> = {
          intervalMs: monitor.intervalMs,
          lastReadAt: new Date(lastRead).toISOString(),
          unreadable,
        };
        if (now() - lastRead > monitor.intervalMs * MISSED_POLLS + graceMs)
          return verdict(
            "fail",
            `no status page read in ${Math.round((now() - lastRead) / MINUTE)} min; one is due every ${Math.round(monitor.intervalMs / 1000)} s`,
            observed,
          );
        if (unreadable.length > 0)
          return verdict(
            "warn",
            unreadable
              .map(
                (entry) =>
                  `${entry.provider}: status page cannot be read (${entry.error ?? ""})`,
              )
              .join("; "),
            observed,
          );

        return pass("reading status pages", observed);
      },
    );

  add(
    "ai_turns",
    {
      impact: "partial_outage",
      summary:
        "Conversations fail for reasons other than the provider: a tool or hook that throws, a store that fails mid-answer.",
      title: "AI conversations",
    },
    () => {
      const events = aiHealthEvents("turn");
      const recent = inWindow(events);
      const failed = recent.filter((event) => !event.ok);
      const callbacks = inWindow(aiHealthEvents("callback"));
      const row = failuresInRow(events);
      const observed: Record<string, unknown> = {
        callbackFailures: callbacks.length,
        failed: failed.length,
        providerFailures: recent.filter((event) => event.kind === "provider")
          .length,
        succeeded: recent.filter((event) => event.kind === "success").length,
        ...(failed.at(-1)?.error && { lastError: failed.at(-1)?.error }),
      };
      if (row >= failAfter)
        return verdict(
          "fail",
          `the last ${plural(row, "turn")} failed (${failed.at(-1)?.error ?? ""})`,
          observed,
        );
      if (failed.length > 0)
        return verdict(
          "warn",
          `${plural(failed.length, "turn")} failed in ${minutes} (${failed.at(-1)?.error ?? ""})`,
          observed,
        );
      if (callbacks.length > 0)
        return verdict(
          "warn",
          `onFinish threw ${plural(callbacks.length, "time")} in ${minutes} (${callbacks.at(-1)?.error ?? ""})`,
          observed,
        );

      return pass(
        recent.length === 0 ? "no turns in the window" : "answering",
        observed,
      );
    },
  );

  if (aiFeatureUsed("chat"))
    add(
      "ai_conversation_store",
      {
        audience: "public",
        impact: "partial_outage",
        summary:
          "Chat cannot load or save conversations, so new messages fail.",
        title: "AI chat",
      },
      () => {
        const events = aiHealthEvents("store:conversations");
        const recent = inWindow(events);
        const failed = recent.filter((event) => !event.ok);
        const row = failuresInRow(events);
        const observed: Record<string, unknown> = {
          failed: failed.length,
          failuresInRow: row,
          succeeded: recent.length - failed.length,
          ...(failed.at(-1)?.error && { lastError: failed.at(-1)?.error }),
        };
        if (row >= failAfter)
          return verdict(
            "fail",
            `the last ${plural(row, "store call")} failed (${failed.at(-1)?.error ?? ""})`,
            observed,
          );
        if (failed.length > 0)
          return verdict(
            "warn",
            `${plural(failed.length, "store call")} failed in ${minutes}, recovering`,
            observed,
          );

        return pass("conversation store working", observed);
      },
    );

  if (aiFeatureUsed("media"))
    add(
      "ai_media",
      {
        audience: "public",
        impact: "partial_outage",
        summary:
          "Images or videos cannot be generated: the provider is down, refuses the key, or the account is out of credit. Prompts the provider refuses do not count.",
        title: "Image and video generation",
      },
      () => {
        const providers = [
          ...aiHealthSeries("image:"),
          ...aiHealthSeries("video:"),
        ].map((series) => {
          const events = aiHealthEvents(series);
          const recent = inWindow(events);
          const blocked = blockedBy(events);
          const row = failuresInRow(events);
          const failed = recent.filter((event) => !event.ok);
          let problem: string | undefined;
          if (blocked)
            problem = `${series} ${BLOCKING[blocked.kind] ?? blocked.kind} (${blocked.error ?? ""})`;
          else if (row >= failAfter)
            problem = `${series}: the last ${plural(row, "generation")} failed (${failed.at(-1)?.error ?? ""})`;

          return {
            failed: failed.length,
            lastError: failed.at(-1)?.error,
            name: series,
            problem,
            refused: recent.filter((event) => event.kind === "refused").length,
            succeeded: recent.filter((event) => event.kind === "success")
              .length,
          };
        });
        const observed: Record<string, unknown> = { providers };
        const broken = providers.filter((provider) => provider.problem);
        if (broken.length > 0)
          return verdict(
            "fail",
            broken.map((provider) => provider.problem).join("; "),
            observed,
          );
        const flaky = providers.filter((provider) => provider.failed > 0);
        if (flaky.length > 0)
          return verdict(
            "warn",
            flaky
              .map(
                (provider) =>
                  `${provider.name}: ${plural(provider.failed, "failed generation")} in ${minutes}`,
              )
              .join("; "),
            observed,
          );

        return pass(
          providers.length === 0 ? "no generations yet" : "generating",
          observed,
        );
      },
    );

  /* Startup grace: in the first minutes a provider still warming up is not
   * an outage. */
  return checks.map(
    (definition): HealthCheckDefinition => ({
      ...definition,
      check: async () => {
        const result = await definition.check();
        if (result.status === "pass" || now() - createdAt >= graceMs)
          return result;

        return {
          message: `starting: ${result.message ?? result.status}`,
          observed: { ...result.observed, wouldBe: result.status },
          status: "pass",
        };
      },
    }),
  );
};
