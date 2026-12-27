import {
  spendCall,
  spendStream,
  requireSpendRun,
} from "@absolutejs/billing/spend";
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
/** A wrapper that only relays `source` spends exactly when `source` does: one
 *  request must never be admitted twice. */
export function delegateLike(
  source: AIProviderConfig,
  wrapper: AIProviderConfig,
) {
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
    () => provider.stream(params),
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
