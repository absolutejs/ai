import { geminiImages } from "./gemini";
import { openaiImages } from "./openai";
import { replicateImages } from "./replicate";
import type { AIImageProvider, AIImageProviderConfig } from "./types";

export * from "./types";
export {
  geminiImages,
  geminiImageRequestBody,
  geminiImageUsage,
  parseGeminiImageResponse,
} from "./gemini";
export {
  openaiImages,
  openaiImageUsage,
  parseOpenAIImageResponse,
} from "./openai";
export { replicateImages, replicateImageInput } from "./replicate";
export type {
  ReplicateImageInputBuilder,
  ReplicateImagesConfig,
} from "./replicate";
export { withImageResilience } from "./resilience";
export type { ImageResilienceOptions } from "./resilience";
export {
  AIImageRequestError,
  parseImageRequest,
  remoteImageProvider,
} from "./remote";
export type {
  AIImageWireRequest,
  ParseImageRequestOptions,
  RemoteImageProviderConfig,
} from "./remote";

export type ImageProviderId = "google" | "openai" | "replicate";

/** The image provider for an id, as the control plane resolves one from
 *  its configuration. Google and OpenAI take an API key; Replicate a token. */
export const createImageProvider = (
  id: ImageProviderId,
  config: AIImageProviderConfig,
): AIImageProvider => {
  if (id === "openai") return openaiImages(config);
  if (id === "google") return geminiImages(config);

  return replicateImages({
    apiToken: config.apiKey,
    ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
    ...(config.fetch ? { fetch: config.fetch } : {}),
  });
};
