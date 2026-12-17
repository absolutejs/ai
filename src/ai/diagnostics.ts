import { isDeepStrictEqual } from "node:util";
import type {
  AIChunk,
  AIProviderConfig,
  AIProviderStreamParams,
} from "../../types/ai";
import { inspectAIInput } from "./inputCapacity";
import { strictToolSchema } from "./strictToolSchema";
import {
  isPermanentAIProviderFailure,
  providerFallbackModels,
  streamWithProviderFallback,
  type AIProviderFallback,
} from "./providerFallback";

const envelope = () =>
  ({
    package: "@absolutejs/ai",
    kind: "ai-readiness",
    contract: 1,
    observedAt: Date.now(),
  }) as const;
const validName = (value: unknown): value is string =>
  typeof value === "string" &&
  value.trim().length > 0 &&
  value.trim() === value;
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
function validTools({ tools = [], toolChoice }: AIProviderStreamParams) {
  const names = new Set<string>();
  if (!Array.isArray(tools)) return false;
  for (const tool of tools) {
    if (!validName(tool.name) || names.has(tool.name)) return false;
    names.add(tool.name);
    const schema = tool.input_schema;
    if (
      !object(schema) ||
      schema.type !== "object" ||
      (schema.properties !== undefined && !object(schema.properties))
    )
      return false;
    if (
      schema.required !== undefined &&
      (!Array.isArray(schema.required) ||
        new Set(schema.required).size !== schema.required.length ||
        !schema.required.every(
          (key) =>
            typeof key === "string" &&
            Object.hasOwn(schema.properties ?? {}, key),
        ))
    )
      return false;
    if (tool.strict && !isDeepStrictEqual(strictToolSchema(schema), schema))
      return false;
    JSON.stringify(schema);
  }
  if (
    toolChoice === undefined ||
    toolChoice === "auto" ||
    toolChoice === "none"
  )
    return true;
  return toolChoice === "required"
    ? names.size > 0
    : names.has(toolChoice.name);
}

type Readiness =
  | "invalid"
  | "tools"
  | "unavailable"
  | "unsupported"
  | "capacity"
  | "cancelled"
  | "timeout"
  | "rejected"
  | "partial"
  | "ready";
/** Explicit preflight. Capacity hooks may send inputs to every selected provider. Never generates. */
export async function inspectAIReadiness(
  provider: AIProviderConfig,
  params: AIProviderStreamParams,
  options: { recovery?: AIProviderFallback; timeoutMs?: number } = {},
) {
  const base = envelope();
  let routes = 0,
    checked = 0;
  const report = (outcome: Readiness) =>
    ({ ...base, phase: "preflight", routes, checked, outcome }) as const;
  const timeout = options.timeoutMs ?? 15000;
  if (
    !Number.isInteger(timeout) ||
    timeout < 1 ||
    timeout > 45000 ||
    !validName(params.model) ||
    typeof provider.stream !== "function" ||
    !Array.isArray(params.messages)
  )
    return report("invalid");
  if (params.signal?.aborted) return report("cancelled");
  try {
    if (!validTools(params)) return report("tools");
  } catch {
    return report("tools");
  }
  let models: string[];
  try {
    models = providerFallbackModels(params.model, options.recovery);
    if (models.length > 16 || !models.every(validName))
      return report("invalid");
    routes = models.length;
  } catch {
    return report("invalid");
  }
  const controller = new AbortController();
  const signal = params.signal
    ? AbortSignal.any([params.signal, controller.signal])
    : controller.signal;
  const timer = setTimeout(() => controller.abort(), timeout);
  const interrupted = new Promise<never>((_, reject) =>
    signal.addEventListener("abort", () => reject(new Error("Interrupted")), {
      once: true,
    }),
  );
  try {
    let partial = false;
    for (const model of models) {
      signal.throwIfAborted();
      const capacity = await Promise.race([
        inspectAIInput(provider, { ...params, model, signal }),
        interrupted,
      ]);
      signal.throwIfAborted();
      if (!capacity.fits) return report("capacity");
      if (capacity.inputTokenScope === "caller-input") partial = true;
      checked++;
    }
    return report(partial ? "partial" : "ready");
  } catch (error) {
    if (signal.aborted)
      return report(params.signal?.aborted ? "cancelled" : "timeout");
    if (error instanceof Error && "code" in error) {
      if (error.code === "input_too_large") return report("capacity");
      if (error.code === "unsupported_content") return report("unsupported");
    }
    return report(
      isPermanentAIProviderFailure(error) ? "rejected" : "unavailable",
    );
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

type StreamReport = ReturnType<typeof envelope> & {
  phase: "stream";
  attempts: number;
  durationMs: number;
  outcome: "completed" | "failed" | "rejected" | "cancelled" | "incomplete";
};
/** Observe the ordinary stream without generating a separate probe or changing retry policy. */
export async function* observeAIStream(
  options: Parameters<typeof streamWithProviderFallback>[0],
  record: (report: StreamReport) => void | Promise<void>,
): AsyncIterable<AIChunk> {
  const start = performance.now();
  let attempts = 0,
    done = false;
  let outcome: StreamReport["outcome"] = "incomplete";
  try {
    for await (const chunk of streamWithProviderFallback({
      ...options,
      stream: (model) => {
        attempts++;
        return options.stream(model);
      },
    })) {
      if (chunk.type === "done") done = true;
      yield chunk;
    }
    if (done) outcome = "completed";
  } catch (error) {
    outcome = isPermanentAIProviderFailure(error) ? "rejected" : "failed";
    throw error;
  } finally {
    const report: StreamReport = {
      ...envelope(),
      phase: "stream",
      attempts,
      durationMs: Math.floor(performance.now() - start),
      outcome: options.signal?.aborted ? "cancelled" : outcome,
    };
    try {
      void Promise.resolve(record(report)).catch(() => {});
    } catch {
      /* Telemetry must not affect generation. */
    }
  }
}
