import { ProviderError } from "./errors/providerError";
import { markAIFeature, recordAIHealth } from "./healthLog";
import type { AIImageProvider } from "./images/types";
import { providerOutcome } from "./resilience";
import type { AIVideoProvider } from "./video/types";

/* Records each image or video generation for `@absolutejs/ai/health`. A
 * refusal (the provider answered without an image, or turned the prompt down)
 * is the prompt's, not the provider's, and is recorded without counting. */
const observe = async <Result>(
  series: string,
  provider: string,
  signal: AbortSignal | undefined,
  run: () => Promise<Result>,
) => {
  try {
    const result = await run();
    recordAIHealth(series, { kind: "success", ok: true });

    return result;
  } catch (error) {
    if (!signal?.aborted) {
      const failure = ProviderError.from(error, provider);
      recordAIHealth(
        series,
        failure.type === "image_not_generated"
          ? { error: failure.message, kind: "refused", ok: true }
          : providerOutcome(failure),
      );
    }
    throw error;
  }
};

export const recordImageProvider = (
  provider: AIImageProvider,
): AIImageProvider => {
  markAIFeature("media");

  return {
    generate: Object.assign((request:Parameters<AIImageProvider["generate"]>[0]) =>
      observe(`image:${provider.name}`, provider.name, request.signal, () =>
        provider.generate(request),
      ),{[Symbol.for("@absolutejs/ai/image-spend/1")]:true}),
    name: provider.name,
  };
};

export const recordVideoProvider = <Provider extends AIVideoProvider>(
  provider: Provider,
): Provider => {
  markAIFeature("media");

  return {
    ...provider,
    generate: (request) =>
      observe(`video:${provider.name}`, provider.name, request.signal, () =>
        provider.generate(request),
      ),
  };
};
