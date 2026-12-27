import {
  spendCall,
  spendStream,
  requireSpendRun,
} from "@absolutejs/billing/spend";
import { receipted } from "./providerReceipt";
import type { AIProviderConfig, AIProviderStreamParams } from "../../types/ai";

// Provider subpaths are separate bundles. Mark the actual dispatch function,
// so an object spread that replaces stream cannot inherit the exemption.
const delegated = Symbol.for("@absolutejs/ai/guarded-stream/1");
const guardedCapacity = Symbol.for("@absolutejs/ai/guarded-capacity/1");
export function markCapacity(provider: AIProviderConfig) {
  if (provider.inputCapacity)
    for (const fn of [
      provider.inputCapacity.getLimits,
      provider.inputCapacity.countTokens,
    ])
      Object.defineProperty(fn, guardedCapacity, { value: true });
  return provider;
}
export function delegates(provider: AIProviderConfig) {
  Object.defineProperty(provider.stream, delegated, { value: true });
  return provider;
}
/**
 * `source` with its stream wrapped, for a host that measures, logs or rewrites
 * failures on the way through. `stream` must get its answer from `source`
 * alone: the request is then approved once, where `source` sends it. Spreading
 * a provider and replacing `stream` by hand has it approved a second time.
 */
export function relayProvider(
  source: AIProviderConfig,
  stream: AIProviderConfig["stream"],
): AIProviderConfig {
  const wrapper = { ...source, stream };

  return Reflect.get(source.stream, delegated) ? delegates(wrapper) : wrapper;
}
export function dispatch(
  provider: AIProviderConfig,
  params: AIProviderStreamParams,
  route = "custom",
) {
  requireSpendRun();
  if (Reflect.get(provider.stream, delegated)) return provider.stream(params);
  return spendStream(
    { kind: "text", route, input: params },
    () => receipted(provider.stream(params)),
    (item) => item.type === "done",
  );
}
export function capacity<T>(
  provider: AIProviderConfig,
  params: AIProviderStreamParams,
  route: string,
  fn: () => Promise<T>,
) {
  requireSpendRun();
  const method =
    route === "getLimits"
      ? provider.inputCapacity?.getLimits
      : provider.inputCapacity?.countTokens;
  return method && Reflect.get(method, guardedCapacity)
    ? fn()
    : spendCall({ kind: "context", route, input: params }, fn);
}
