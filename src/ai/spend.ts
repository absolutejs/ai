import {
  spendCall,
  spendStream,
  requireSpendRun,
} from "@absolutejs/billing/spend";
import type { AIProviderConfig, AIProviderStreamParams } from "../../types/ai";

// Provider subpaths are separate bundles. Mark the actual dispatch function,
// so an object spread that replaces stream cannot inherit the exemption.
const delegated = Symbol.for("@absolutejs/ai/guarded-stream/1");
export function delegates(provider: AIProviderConfig) {
  Object.defineProperty(provider.stream, delegated, { value: true });
  return provider;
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
  return Reflect.get(provider.stream, delegated)
    ? fn()
    : spendCall({ kind: "context", route, input: params }, fn);
}
